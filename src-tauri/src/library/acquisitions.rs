use super::{
    Capture, CaptureResult, CaptureSource, EntityKind, Error, Fingerprint, Library, LibraryId,
    ReaderBinding, Result,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::Cursor;

const MAX_ACQUISITION_MANIFEST_BYTES: u64 = 16 * 1024 * 1024;
pub(crate) const ORIGINAL_IMAGE_ROUTE: &str = "original-image";

pub(super) fn work_is_on_shelf(conn: &Connection, work: LibraryId) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM library_items WHERE work_id=?1)",
        [work.as_bytes().as_slice()],
        |r| r.get(0),
    )?)
}

/// 取得前の状態。ID はアクセス権ではなく、書き手の処理を結び付ける識別子。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct AcquisitionTicket {
    pub id: LibraryId,
    pub entity: LibraryId,
    pub provider: String,
    pub kind: EntityKind,
    pub external_key: String,
    pub route: String,
    pub epoch: i64,
    pub base_snapshot: Option<LibraryId>,
    pub base_generation: i64,
    pub started_at: i64,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AcquisitionState {
    Pending,
    Complete,
    Superseded,
    Cancelled,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct AcquisitionInfo {
    pub ticket: AcquisitionTicket,
    pub state: AcquisitionState,
    pub input_manifest: Option<Fingerprint>,
    pub result: Option<CaptureResult>,
    /// 再起動後も解釈前の応答へ戻れるよう、受信済みの原本を列挙する。
    pub payloads: Vec<AcquisitionPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reader: Option<AcquisitionReaderOutput>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct AcquisitionReaderOutput {
    pub entity: LibraryId,
    pub snapshot: LibraryId,
    pub recipe: i64,
    pub bindings_hash: Fingerprint,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct AcquisitionPayload {
    pub slot: String,
    pub file: Fingerprint,
}

pub(super) type RawPart = AcquisitionPayload;

pub(super) struct CompletionContext {
    pub ticket: AcquisitionTicket,
    pub parts: Vec<RawPart>,
    pub reader_bindings: Option<Vec<ReaderBinding>>,
    pub profile_checked_at: Option<i64>,
    pub asset_repair: Option<super::asset_repairs::AssetRepairObservation>,
    pub pixiv_interpretation: Option<i64>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct AcquisitionManifest {
    pub format: String,
    pub ticket: AcquisitionTicket,
    pub parts: Vec<RawPart>,
    pub capture: Box<serde_json::value::RawValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reader_bindings: Option<Vec<ReaderBinding>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_checked_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset_repair: Option<super::asset_repairs::AssetRepairObservation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pixiv_interpretation: Option<i64>,
}

fn sql_id(row: &rusqlite::Row<'_>, column: usize) -> rusqlite::Result<LibraryId> {
    let bytes: Vec<u8> = row.get(column)?;
    LibraryId::from_slice(&bytes).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(column, rusqlite::types::Type::Blob, Box::new(e))
    })
}
fn optional_id(row: &rusqlite::Row<'_>, column: usize) -> rusqlite::Result<Option<LibraryId>> {
    row.get::<_, Option<Vec<u8>>>(column)?
        .map(|b| {
            LibraryId::from_slice(&b).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    column,
                    rusqlite::types::Type::Blob,
                    Box::new(e),
                )
            })
        })
        .transpose()
}
fn fingerprint(bytes: Vec<u8>) -> Result<Fingerprint> {
    Ok(Fingerprint(bytes.try_into().map_err(|_| {
        Error::Integrity("受信記録のファイル識別子が不正です".into())
    })?))
}

fn reader_output(conn: &Connection, id: LibraryId) -> Result<Option<AcquisitionReaderOutput>> {
    conn.prepare_cached("SELECT entity_id,snapshot_id,recipe,bindings_hash FROM acquisition_reader_outputs WHERE attempt_id=?1")?.query_row([id.as_bytes().as_slice()],|r|Ok((sql_id(r,0)?,sql_id(r,1)?,r.get::<_,i64>(2)?,r.get::<_,Vec<u8>>(3)?))).optional()?
        .map(|(entity,snapshot,recipe,hash)|Ok(AcquisitionReaderOutput {entity,snapshot,recipe,bindings_hash:fingerprint(hash)?})).transpose()
}

pub(super) fn load_info(conn: &Connection, id: LibraryId) -> Result<AcquisitionInfo> {
    find_info(conn, id)?.ok_or_else(|| Error::Integrity("取得開始の記録がありません".into()))
}

fn find_info(conn: &Connection, id: LibraryId) -> Result<Option<AcquisitionInfo>> {
    let mut statement=conn.prepare_cached("SELECT a.id,a.entity_id,a.provider,a.kind,a.external_key,a.route,a.epoch,a.base_snapshot_id,a.base_generation,a.started_at,a.state,a.input_manifest_file_id,a.result_snapshot_id,o.created_revision FROM acquisition_attempts a LEFT JOIN acquisition_observations o ON o.id=a.observation_id WHERE a.id=?1")?;
    let mut rows = statement.query([id.as_bytes().as_slice()])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    let kind = match row.get::<_, String>(3)?.as_str() {
        "work" => EntityKind::Work,
        "person" => EntityKind::Person,
        "series" => EntityKind::Series,
        _ => return Err(Error::Integrity("取得対象の種類が不正です".into())),
    };
    let state = match row.get::<_, String>(10)?.as_str() {
        "pending" => AcquisitionState::Pending,
        "complete" => AcquisitionState::Complete,
        "superseded" => AcquisitionState::Superseded,
        "cancelled" => AcquisitionState::Cancelled,
        _ => return Err(Error::Integrity("取得処理の状態が不正です".into())),
    };
    let entity = sql_id(row, 1)?;
    Ok(Some(AcquisitionInfo {
        ticket: AcquisitionTicket {
            id: sql_id(row, 0)?,
            entity,
            provider: row.get(2)?,
            kind,
            external_key: row.get(4)?,
            route: row.get(5)?,
            epoch: row.get(6)?,
            base_snapshot: optional_id(row, 7)?,
            base_generation: row.get(8)?,
            started_at: row.get(9)?,
        },
        state,
        input_manifest: row
            .get::<_, Option<Vec<u8>>>(11)?
            .map(fingerprint)
            .transpose()?,
        result: optional_id(row, 12)?
            .map(|snapshot_id| {
                Ok::<_, Error>(CaptureResult {
                    entity_id: entity,
                    snapshot_id,
                    created_revision: row
                        .get::<_, Option<bool>>(13)?
                        .ok_or_else(|| Error::Integrity("完了した取得の観測がありません".into()))?,
                })
            })
            .transpose()?,
        payloads: raw_parts(conn, id)?,
        reader: reader_output(conn, id)?,
    }))
}

pub(super) fn raw_parts(conn: &Connection, id: LibraryId) -> Result<Vec<RawPart>> {
    let mut stmt=conn.prepare_cached("SELECT slot,file_id FROM acquisition_inputs WHERE attempt_id=?1 AND role='raw_part' ORDER BY slot")?;
    let records = stmt
        .query_map([id.as_bytes().as_slice()], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
        })?
        .map(|r| {
            let (slot, file) = r?;
            Ok(RawPart {
                slot,
                file: fingerprint(file)?,
            })
        })
        .collect();
    records
}

enum AcquisitionBase {
    Current,
    EmptyProfile,
    SavedWork(LibraryId),
    Reimport(Option<ReimportBase>),
}

#[derive(Clone, Copy)]
pub struct ReimportBase {
    pub snapshot: LibraryId,
    pub acquisition: LibraryId,
}

impl Library {
    /// 上流へ接続する前に呼ぶ。同じ entity の後から始まった取得が古い結果に負けない。
    pub fn begin_acquisition(
        &self,
        id: LibraryId,
        provider: &str,
        kind: EntityKind,
        key: &str,
        route: &str,
    ) -> Result<AcquisitionInfo> {
        self.begin_acquisition_inner(id, provider, kind, key, route, AcquisitionBase::Current)
    }

    /// 原寸は、棚にある作品の保存版を基準に取り直す。
    pub(crate) fn begin_original_image_acquisition(
        &self,
        id: LibraryId,
        provider: &str,
        key: &str,
        snapshot: LibraryId,
    ) -> Result<AcquisitionInfo> {
        self.begin_acquisition_inner(
            id,
            provider,
            EntityKind::Work,
            key,
            ORIGINAL_IMAGE_ROUTE,
            AcquisitionBase::SavedWork(snapshot),
        )
    }

    pub fn begin_folder_reimport(
        &self,
        id: LibraryId,
        provider: &str,
        key: &str,
        base: Option<ReimportBase>,
    ) -> Result<()> {
        self.begin_acquisition_inner(
            id,
            provider,
            EntityKind::Work,
            key,
            "reimport",
            AcquisitionBase::Reimport(base),
        )?;
        Ok(())
    }

    /// 作品に付いてくる控えは、既存の版や進行中の詳細取得を押し退けない。
    pub(super) fn begin_initial_profile_acquisition(
        &self,
        id: LibraryId,
        provider: &str,
        kind: EntityKind,
        key: &str,
        route: &str,
    ) -> Result<AcquisitionInfo> {
        if !matches!(kind, EntityKind::Person | EntityKind::Series) {
            return Err(Error::Integrity("プロフィールの対象が不正です".into()));
        }
        self.begin_acquisition_inner(
            id,
            provider,
            kind,
            key,
            route,
            AcquisitionBase::EmptyProfile,
        )
    }

    fn begin_acquisition_inner(
        &self,
        id: LibraryId,
        provider: &str,
        kind: EntityKind,
        key: &str,
        route: &str,
        required_base: AcquisitionBase,
    ) -> Result<AcquisitionInfo> {
        if provider.is_empty()
            || provider.len() > 128
            || key.is_empty()
            || key.len() > 4096
            || route.is_empty()
            || route.len() > 512
            || kind == EntityKind::Collection
        {
            return Err(Error::Integrity("取得開始の対象が不正です".into()));
        }
        let mut conn = self.conn.lock().map_err(|_| Error::Busy)?;
        let tx = conn.transaction()?;
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM acquisition_attempts WHERE id=?1)",
            [id.as_bytes().as_slice()],
            |r| r.get(0),
        )?;
        if exists {
            let info = load_info(&tx, id)?;
            if info.ticket.provider != provider
                || info.ticket.kind != kind
                || info.ticket.external_key != key
                || info.ticket.route != route
                || matches!(required_base, AcquisitionBase::SavedWork(snapshot)
                    if info.ticket.base_snapshot != Some(snapshot))
                || matches!(required_base, AcquisitionBase::Reimport(expected)
                    if info.ticket.base_snapshot != expected.map(|base| base.snapshot))
            {
                return Err(Error::Integrity(
                    "同じ要求 ID が異なる取得に使われました".into(),
                ));
            }
            return Ok(info);
        }
        let used: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM acquisition_observations WHERE request_id=?1)",
            [id.as_bytes().as_slice()],
            |r| r.get(0),
        )?;
        if used {
            return Err(Error::Integrity(
                "この要求 ID は既に別の取得に使われています".into(),
            ));
        }
        let now = chrono::Utc::now().timestamp_millis();
        let entity = Self::relation_entity(&tx, provider, kind, key, now)?;
        let current: Option<(Vec<u8>, i64)> = tx
            .query_row(
                "SELECT snapshot_id,generation FROM entity_current WHERE entity_id=?1",
                [entity.as_bytes().as_slice()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let (base, generation) = current.map(|(s, g)| (Some(s), g)).unwrap_or((None, 0));
        match required_base {
            AcquisitionBase::SavedWork(snapshot)
                if base.as_deref() != Some(snapshot.as_bytes().as_slice())
                    || !work_is_on_shelf(&tx, entity)? =>
            {
                return Err(Error::Superseded);
            }
            AcquisitionBase::EmptyProfile => {
                // 同じ控えの未完了分は再起動後にやり直せる。別の経路の詳細取得は守る。
                let pending: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM acquisition_attempts a JOIN acquisition_heads h ON h.entity_id=a.entity_id AND h.epoch=a.epoch WHERE a.entity_id=?1 AND a.state='pending' AND a.route<>?2)",params![entity.as_bytes().as_slice(),route],|r|r.get(0))?;
                if base.is_some() || pending {
                    return Err(Error::Superseded);
                }
            }
            AcquisitionBase::Reimport(expected) => {
                if base.as_deref() != expected.as_ref().map(|b| b.snapshot.as_bytes().as_slice()) {
                    return Err(Error::Superseded);
                }
                let work = entity.as_bytes().as_slice();
                let pending: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM acquisition_attempts a
                     JOIN acquisition_heads h ON h.entity_id=a.entity_id AND h.epoch=a.epoch
                     WHERE a.entity_id=?1 AND a.state='pending' AND a.route<>'reimport')",
                    [work],
                    |r| r.get(0),
                )?;
                if pending {
                    return Err(Error::Superseded);
                }
                if let Some(expected) = expected {
                    let last: Option<Vec<u8>> = tx
                        .query_row(
                            "SELECT a.id FROM acquisition_attempts a
                         JOIN library_items l ON l.work_id=a.entity_id
                         WHERE a.entity_id=?1 AND a.state='complete'
                         ORDER BY a.epoch DESC LIMIT 1",
                            [work],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if last.as_deref() != Some(expected.acquisition.as_bytes().as_slice()) {
                        return Err(Error::Superseded);
                    }
                }
            }
            _ => {}
        }
        let old: i64 = tx
            .query_row(
                "SELECT epoch FROM acquisition_heads WHERE entity_id=?1",
                [entity.as_bytes().as_slice()],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(0);
        let epoch = old
            .checked_add(1)
            .ok_or_else(|| Error::Integrity("取得の世代が上限を超えました".into()))?;
        tx.execute("INSERT INTO acquisition_heads VALUES(?1,?2) ON CONFLICT(entity_id) DO UPDATE SET epoch=excluded.epoch",params![entity.as_bytes().as_slice(),epoch])?;
        tx.execute("INSERT INTO acquisition_attempts(id,entity_id,provider,kind,external_key,route,epoch,base_snapshot_id,base_generation,started_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",params![id.as_bytes().as_slice(),entity.as_bytes().as_slice(),provider,kind.name(),key,route,epoch,base,generation,now])?;
        tx.execute(
            "UPDATE library_meta SET generation=generation+1 WHERE singleton=1",
            [],
        )?;
        let info = load_info(&tx, id)?;
        tx.commit()?;
        Ok(info)
    }

    pub fn acquisition_status(&self, id: LibraryId) -> Result<AcquisitionInfo> {
        let conn = self.reader()?;
        load_info(&conn, id)
    }

    /// 実行項目に要求 ID を記録したあと、取得の開始前に止まることがある。
    pub fn find_acquisition(&self, id: LibraryId) -> Result<Option<AcquisitionInfo>> {
        let conn = self.reader()?;
        find_info(&conn, id)
    }

    /// 受信した原本を解釈より前に保管する。閉じた処理へ新しい原本を追加しない。
    pub fn record_acquisition_payload(
        &self,
        id: LibraryId,
        slot: &str,
        source: &CaptureSource,
    ) -> Result<Fingerprint> {
        if slot.is_empty() || slot.len() > 1024 {
            return Err(Error::Integrity("受信記録の識別が不正です".into()));
        }
        {
            let conn = self.conn.lock().map_err(|_| Error::Busy)?;
            let info = load_info(&conn, id)?;
            let existing:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM acquisition_inputs WHERE attempt_id=?1 AND role='raw_part' AND slot=?2)",params![id.as_bytes().as_slice(),slot],|r|r.get(0))?;
            if info.state != AcquisitionState::Pending && !existing {
                return Err(Error::Integrity(
                    "終了した取得には受信記録を追加できません".into(),
                ));
            }
        }
        let _writing = self.object_writes.read();
        let prepared = source.store(&self.objects)?;
        let file = prepared.file.clone();
        let mut conn = self.conn.lock().map_err(|_| Error::Busy)?;
        let tx = conn.transaction()?;
        let previous:Option<Vec<u8>>=tx.query_row("SELECT file_id FROM acquisition_inputs WHERE attempt_id=?1 AND role='raw_part' AND slot=?2",params![id.as_bytes().as_slice(),slot],|r|r.get(0)).optional()?;
        if let Some(previous) = previous {
            if previous != file.id.0 {
                return Err(Error::Integrity(
                    "同じ受信記録に異なるデータが送られました".into(),
                ));
            }
            return Ok(file.id);
        }
        if load_info(&tx, id)?.state != AcquisitionState::Pending {
            return Err(Error::Canceled);
        }
        Self::register_file(&tx, &prepared)?;
        tx.execute(
            "INSERT INTO acquisition_inputs VALUES(?1,'raw_part',?2,?3)",
            params![id.as_bytes().as_slice(), slot, file.id.0.as_slice()],
        )?;
        tx.execute(
            "UPDATE library_meta SET generation=generation+1 WHERE singleton=1",
            [],
        )?;
        tx.commit()?;
        Ok(file.id)
    }

    pub fn complete_acquisition(&self, id: LibraryId, capture: Capture) -> Result<CaptureResult> {
        self.complete_with_reader(id, capture, None, None, None, None)
    }

    #[cfg(test)]
    pub(crate) fn complete_acquisition_with_asset_repair(
        &self,
        id: LibraryId,
        capture: Capture,
        mut observation: super::asset_repairs::AssetRepairObservation,
    ) -> Result<CaptureResult> {
        if capture.kind != EntityKind::Work || capture.provider != "fanbox" {
            return Err(Error::Integrity("添付の再取得の対象が不正です".into()));
        }
        observation.normalize();
        self.complete_with_reader(id, capture, None, None, Some(observation), None)
    }

    /// プロフィールの保存と、その応答を確認・取得した時刻を一緒に確定する。
    pub fn complete_profile_acquisition(
        &self,
        id: LibraryId,
        capture: Capture,
        checked_at: i64,
    ) -> Result<CaptureResult> {
        if !matches!(capture.kind, EntityKind::Person | EntityKind::Series)
            || chrono::DateTime::from_timestamp_millis(checked_at).is_none()
        {
            return Err(Error::Integrity(
                "プロフィールの確認日時・対象が不正です".into(),
            ));
        }
        self.complete_with_reader(id, capture, None, Some(checked_at), None, None)
    }

    /// 保存版・現在版・読書用の対応・取得の完了をまとめて確定する。
    pub fn complete_acquisition_with_reader(
        &self,
        id: LibraryId,
        capture: Capture,
        mut bindings: Vec<ReaderBinding>,
    ) -> Result<CaptureResult> {
        if capture.kind != EntityKind::Work {
            return Err(Error::Integrity(
                "読書用の保存は作品に対してだけ行えます".into(),
            ));
        }
        super::reader::normalize_input_bindings(&mut bindings)?;
        self.complete_with_reader(id, capture, Some(bindings), None, None, None)
    }

    pub(crate) fn complete_acquisition_with_reader_and_asset_repair(
        &self,
        id: LibraryId,
        capture: Capture,
        mut bindings: Vec<ReaderBinding>,
        mut observation: super::asset_repairs::AssetRepairObservation,
    ) -> Result<CaptureResult> {
        if capture.kind != EntityKind::Work || capture.provider != "fanbox" {
            return Err(Error::Integrity("添付の再取得の対象が不正です".into()));
        }
        super::reader::normalize_input_bindings(&mut bindings)?;
        observation.normalize();
        self.complete_with_reader(id, capture, Some(bindings), None, Some(observation), None)
    }

    /// 新規の pixiv 保存だけに適用する取得解釈。旧形式の再送の結果は変えない。
    pub(crate) fn complete_pixiv_work_acquisition(
        &self,
        id: LibraryId,
        capture: Capture,
        mut bindings: Vec<ReaderBinding>,
    ) -> Result<CaptureResult> {
        if capture.kind != EntityKind::Work || capture.provider != "pixiv" {
            return Err(Error::Integrity("pixiv の作品保存の対象が不正です".into()));
        }
        super::reader::normalize_input_bindings(&mut bindings)?;
        self.complete_with_reader(id, capture, Some(bindings), None, None, Some(1))
    }

    fn complete_with_reader(
        &self,
        id: LibraryId,
        capture: Capture,
        reader_bindings: Option<Vec<ReaderBinding>>,
        profile_checked_at: Option<i64>,
        asset_repair: Option<super::asset_repairs::AssetRepairObservation>,
        pixiv_interpretation: Option<i64>,
    ) -> Result<CaptureResult> {
        let context = {
            let conn = self.conn.lock().map_err(|_| Error::Busy)?;
            let info = load_info(&conn, id)?;
            if info.state == AcquisitionState::Cancelled {
                return Err(Error::Canceled);
            }
            if capture.request_id != id
                || capture.provider != info.ticket.provider
                || capture.external_key != info.ticket.external_key
                || capture.kind != info.ticket.kind
                || capture.route != info.ticket.route
            {
                return Err(Error::Integrity(
                    "取得開始の対象と保存対象が一致しません".into(),
                ));
            }
            CompletionContext {
                ticket: info.ticket,
                parts: info.payloads,
                reader_bindings,
                profile_checked_at,
                asset_repair,
                pixiv_interpretation,
            }
        };
        self.capture_prepared(capture, Some(context))
    }

    pub fn cancel_acquisition(&self, id: LibraryId) -> Result<AcquisitionInfo> {
        let mut conn = self.conn.lock().map_err(|_| Error::Busy)?;
        let tx = conn.transaction()?;
        let info = load_info(&tx, id)?;
        if info.state != AcquisitionState::Pending {
            return Ok(info);
        }
        tx.execute(
            "UPDATE acquisition_attempts SET state='cancelled',finished_at=?2 WHERE id=?1",
            params![
                id.as_bytes().as_slice(),
                chrono::Utc::now().timestamp_millis()
            ],
        )?;
        tx.execute(
            "UPDATE library_meta SET generation=generation+1 WHERE singleton=1",
            [],
        )?;
        let info = load_info(&tx, id)?;
        tx.commit()?;
        Ok(info)
    }
}

pub(super) fn encode_manifest(context: &CompletionContext, request: Vec<u8>) -> Result<Vec<u8>> {
    let capture = serde_json::value::RawValue::from_string(
        String::from_utf8(request)
            .map_err(|_| Error::Integrity("取得入力が UTF-8 ではありません".into()))?,
    )?;
    let bytes = serde_json::to_vec(&AcquisitionManifest {
        format: if context.pixiv_interpretation.is_some() {
            "capture-request-v7"
        } else if context.asset_repair.is_some() && context.reader_bindings.is_some() {
            "capture-request-v6"
        } else if context.asset_repair.is_some() {
            "capture-request-v5"
        } else if context.profile_checked_at.is_some() {
            "capture-request-v4"
        } else if context.reader_bindings.is_some() {
            "capture-request-v3"
        } else {
            "capture-request-v2"
        }
        .into(),
        ticket: context.ticket.clone(),
        parts: context.parts.clone(),
        capture,
        reader_bindings: context.reader_bindings.clone(),
        profile_checked_at: context.profile_checked_at,
        asset_repair: context.asset_repair.clone(),
        pixiv_interpretation: context.pixiv_interpretation,
    })?;
    if bytes.len() as u64 > MAX_ACQUISITION_MANIFEST_BYTES {
        return Err(Error::Unsupported(
            "取得入力が記録の読み込み上限を超えています".into(),
        ));
    }
    Ok(bytes)
}

pub(super) fn read_manifest(
    library: &Library,
    conn: &Connection,
    file: Fingerprint,
) -> Result<AcquisitionManifest> {
    let file = Library::file_from_conn(conn, file)?;
    if file.length > MAX_ACQUISITION_MANIFEST_BYTES {
        return Err(Error::Unsupported(
            "取得入力が記録の読み込み上限を超えています".into(),
        ));
    }
    let mut bytes = Vec::new();
    library.objects.export(&file, &mut bytes)?;
    Ok(serde_json::from_reader(Cursor::new(bytes))?)
}

type InputFiles = std::collections::BTreeMap<(String, String), Fingerprint>;

struct ObservationLink {
    entity: Vec<u8>,
    request: Vec<u8>,
    snapshot: Vec<u8>,
    route: String,
    raw: Option<Vec<u8>>,
    body: Option<Vec<u8>>,
}

fn inputs(conn: &Connection, id: LibraryId) -> Result<InputFiles> {
    let mut stmt = conn.prepare_cached(
        "SELECT role,slot,file_id FROM acquisition_inputs WHERE attempt_id=?1 ORDER BY role,slot",
    )?;
    let rows = stmt.query_map([id.as_bytes().as_slice()], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, Vec<u8>>(2)?,
        ))
    })?;
    rows.map(|row| {
        let (role, slot, file) = row?;
        Ok(((role, slot), fingerprint(file)?))
    })
    .collect()
}

/// 取得元を最後に確かめた時刻と、最後に取得した時刻。
type CheckedAt = Option<(Option<i64>, Option<i64>)>;

/// 一つの取得について、入力の一覧と突き合わせる台帳の行。
fn acquisition_record(
    conn: &Connection,
    id: LibraryId,
) -> Result<(AcquisitionInfo, InputFiles, CheckedAt)> {
    let info = load_info(conn, id)?;
    let checked = conn
        .prepare_cached(
            "SELECT last_checked_at,last_fetched_at FROM source_entity_state WHERE entity_id=?1",
        )?
        .query_row([info.ticket.entity.as_bytes().as_slice()], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?;
    Ok((info, inputs(conn, id)?, checked))
}

fn invalid_manifest() -> Error {
    Error::Integrity("取得の入力記録と保存された参照が一致しません".into())
}

fn manifest_files(
    conn: &Connection,
    manifest: &AcquisitionManifest,
    request: Fingerprint,
) -> Result<InputFiles> {
    // 原本の JSON を再直列化せず、ファイル参照だけを型付きで読む。
    let capture: serde_json::Value = serde_json::from_str(manifest.capture.get())?;
    let fields = capture
        .as_array()
        .filter(|v| v.len() == 13)
        .ok_or_else(invalid_manifest)?;
    let ticket = &manifest.ticket;
    if manifest.pixiv_interpretation.is_some() && manifest.format != "capture-request-v7" {
        return Err(invalid_manifest());
    }
    if manifest.asset_repair.is_some()
        && !matches!(
            manifest.format.as_str(),
            "capture-request-v5" | "capture-request-v6"
        )
    {
        return Err(invalid_manifest());
    }
    let reader_format = match (manifest.format.as_str(), &manifest.reader_bindings) {
        ("capture-request-v7", Some(bindings))
            if ticket.kind == EntityKind::Work
                && ticket.provider == "pixiv"
                && manifest.profile_checked_at.is_none()
                && manifest.asset_repair.is_none()
                && manifest.pixiv_interpretation == Some(1) =>
        {
            let mut normalized = bindings.clone();
            super::reader::normalize_input_bindings(&mut normalized)?;
            &normalized == bindings
        }
        ("capture-request-v2", None) if manifest.profile_checked_at.is_none() => true,
        ("capture-request-v3", Some(bindings))
            if ticket.kind == EntityKind::Work && manifest.profile_checked_at.is_none() =>
        {
            let mut normalized = bindings.clone();
            super::reader::normalize_input_bindings(&mut normalized)?;
            &normalized == bindings
        }
        ("capture-request-v4", None)
            if matches!(ticket.kind, EntityKind::Person | EntityKind::Series) =>
        {
            manifest
                .profile_checked_at
                .is_some_and(|v| chrono::DateTime::from_timestamp_millis(v).is_some())
        }
        ("capture-request-v5", None)
            if ticket.kind == EntityKind::Work
                && ticket.provider == "fanbox"
                && manifest.profile_checked_at.is_none() =>
        {
            manifest.asset_repair.as_ref().is_some_and(|observation| {
                let mut canonical = observation.clone();
                canonical.normalize();
                &canonical == observation
            })
        }
        ("capture-request-v6", Some(bindings))
            if ticket.kind == EntityKind::Work
                && ticket.provider == "fanbox"
                && manifest.profile_checked_at.is_none() =>
        {
            let mut normalized = bindings.clone();
            super::reader::normalize_input_bindings(&mut normalized)?;
            &normalized == bindings
                && manifest.asset_repair.as_ref().is_some_and(|observation| {
                    let mut canonical = observation.clone();
                    canonical.normalize();
                    &canonical == observation
                })
        }
        _ => false,
    };
    if !reader_format
        || fields[0] != "capture-request-v1"
        || fields[1] != ticket.provider
        || fields[2] != ticket.external_key
        || fields[3] != ticket.kind.name()
        || fields[4] != ticket.route
        || !fields[12].is_null()
    {
        return Err(invalid_manifest());
    }
    let mut result = InputFiles::new();
    let mut add = |role: &str, slot: &str, file: Fingerprint| -> Result<()> {
        if result.insert((role.into(), slot.into()), file).is_some() {
            return Err(invalid_manifest());
        }
        Ok(())
    };
    for part in &manifest.parts {
        add("raw_part", &part.slot, part.file)?;
    }
    add("raw", "", serde_json::from_value(fields[6].clone())?)?;
    add("request", "", request)?;
    let content_file = |value: &serde_json::Value| -> Result<Fingerprint> {
        let file: super::ContentFile = serde_json::from_value(value.clone())?;
        if Library::file_from_conn(conn, file.id)? != file {
            return Err(invalid_manifest());
        }
        Ok(file.id)
    };
    if !fields[9].is_null() {
        let body = fields[9]
            .as_array()
            .filter(|v| v.len() == 3)
            .ok_or_else(invalid_manifest)?;
        add("body", "", content_file(&body[0])?)?;
    }
    for media in fields[10].as_array().ok_or_else(invalid_manifest)? {
        let slot = media
            .get("slot")
            .and_then(|v| v.as_str())
            .ok_or_else(invalid_manifest)?;
        let file = media.get("file").ok_or_else(invalid_manifest)?;
        if !file.is_null() {
            add("media", slot, content_file(file)?)?;
        }
    }
    for attachment in fields[11].as_array().ok_or_else(invalid_manifest)? {
        let fields = attachment
            .as_array()
            .filter(|v| v.len() == 4)
            .ok_or_else(invalid_manifest)?;
        let slot = fields[0].as_str().ok_or_else(invalid_manifest)?;
        add("attachment", slot, content_file(&fields[3])?)?;
    }
    Ok(result)
}

impl Library {
    /// 取得の記録が、入力の一覧と保存した参照に合うか。`previous` は検査を通した前の写しと、
    /// そこから変わっていないファイル。
    pub(super) fn verify_acquisitions(
        &self,
        previous: Option<(&Library, &HashSet<Fingerprint>)>,
    ) -> Result<()> {
        let ids = {
            let conn = self.reader()?;
            let invalid_heads: bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM acquisition_heads h WHERE h.epoch IS NOT (SELECT max(a.epoch) FROM acquisition_attempts a WHERE a.entity_id=h.entity_id)) OR EXISTS(SELECT 1 FROM acquisition_attempts a LEFT JOIN acquisition_heads h ON h.entity_id=a.entity_id WHERE h.entity_id IS NULL) OR EXISTS(SELECT 1 FROM acquisition_attempts a WHERE NOT EXISTS(SELECT 1 FROM external_identities e WHERE e.entity_id=a.entity_id AND e.provider=a.provider AND e.kind=a.kind AND e.external_key=a.external_key))",[],|r|r.get(0))?;
            if invalid_heads {
                return Err(Error::Integrity(
                    "取得の世代または対象が一致しません".into(),
                ));
            }
            let mut stmt = conn.prepare("SELECT id FROM acquisition_attempts ORDER BY id")?;
            let rows = stmt.query_map([], |r| sql_id(r, 0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        // 一つの取得の入力と出力を同じ時点で読み、取得ごとに読み取りを手放す。
        // 全取得の実体を展開する間、書き手の WAL を書き戻せない状態にしない。
        piep_storage::in_shares(&ids, |ids| {
            ids.iter()
                .try_for_each(|id| self.verify_acquisition(*id, previous))
        })?;
        Ok(())
    }

    fn verify_acquisition(
        &self,
        id: LibraryId,
        previous: Option<(&Library, &HashSet<Fingerprint>)>,
    ) -> Result<()> {
        let loan = self.reader()?;
        let conn = &*loan;
        let (info, stored, checked) = acquisition_record(conn, id)?;
        // 入力の一覧も台帳の行も前の写しと同じなら、一覧を開いて突き合わせる分は済んでいる。
        let unchanged = previous.is_some_and(|(before, same)| {
            info.input_manifest.is_some_and(|file| same.contains(&file))
                && before
                    .reader()
                    .and_then(|before| acquisition_record(&before, id))
                    .is_ok_and(|old| old.0 == info && old.1 == stored && old.2 == checked)
        });
        let plan_hash = |reader: &AcquisitionReaderOutput| -> Result<_> {
            let plan = Self::reader_bindings_from_conn(conn, reader.entity, reader.snapshot)?;
            if plan.bindings_hash != reader.bindings_hash {
                return Err(invalid_manifest());
            }
            Ok(plan)
        };
        let mut reader_bindings = None;
        match info.state {
            _ if unchanged => {
                if let Some(reader) = &info.reader {
                    plan_hash(reader)?;
                }
            }
            AcquisitionState::Pending | AcquisitionState::Cancelled => {
                if stored.keys().any(|(role, _)| role != "raw_part") {
                    return Err(invalid_manifest());
                }
            }
            AcquisitionState::Complete | AcquisitionState::Superseded => {
                let request = info.input_manifest.ok_or_else(invalid_manifest)?;
                let manifest = read_manifest(self, conn, request)?;
                if manifest.ticket != info.ticket
                    || manifest.parts != raw_parts(conn, id)?
                    || manifest_files(conn, &manifest, request)? != stored
                {
                    return Err(invalid_manifest());
                }
                if info.state == AcquisitionState::Complete {
                    if let Some(checked_at) = manifest.profile_checked_at {
                        if !checked.is_some_and(|(checked, fetched)| {
                            checked.is_some_and(|v| v >= checked_at)
                                && fetched.is_some_and(|v| v >= checked_at)
                        }) {
                            return Err(invalid_manifest());
                        }
                    }
                }
                reader_bindings = manifest.reader_bindings;
            }
        }
        match (&reader_bindings, &info.reader, info.state) {
            _ if unchanged => {}
            (Some(bindings), Some(reader), AcquisitionState::Complete) => {
                if reader.entity != info.ticket.entity
                    || Some(reader.snapshot) != info.result.as_ref().map(|r| r.snapshot_id)
                    || reader.recipe != 1
                    || &plan_hash(reader)?.bindings != bindings
                {
                    return Err(invalid_manifest());
                }
            }
            (_, None, state)
                if state != AcquisitionState::Complete || reader_bindings.is_none() => {}
            _ => return Err(invalid_manifest()),
        }
        {
            // 完了以外は、観測や現在版を作らない。完了は同じ要求・原本を指す。
            let observation=conn.prepare_cached("SELECT entity_id,request_hash,result_snapshot_id,route,raw_file_id,body_file_id FROM acquisition_observations WHERE request_id=?1")?.query_row([id.as_bytes().as_slice()],|r|Ok(ObservationLink {entity:r.get(0)?,request:r.get(1)?,snapshot:r.get(2)?,route:r.get(3)?,raw:r.get(4)?,body:r.get(5)?})).optional()?;
            match (info.result, observation) {
                (None, None) => {}
                (Some(result), Some(observation)) if info.state == AcquisitionState::Complete => {
                    let expected = |role: &str| {
                        stored
                            .get(&(role.into(), String::new()))
                            .map(|fp| fp.0.to_vec())
                    };
                    let linked:bool=conn.prepare_cached("SELECT EXISTS(SELECT 1 FROM acquisition_attempts a JOIN acquisition_observations o ON o.id=a.observation_id WHERE a.id=?1 AND o.request_id=a.id)")?.query_row([id.as_bytes().as_slice()],|r|r.get(0))?;
                    if !linked
                        || observation.entity != info.ticket.entity.as_bytes()
                        || observation.snapshot != result.snapshot_id.as_bytes()
                        || Some(fingerprint(observation.request)?) != info.input_manifest
                        || observation.route != info.ticket.route
                        || observation.raw != expected("raw")
                        || observation.body != expected("body")
                    {
                        return Err(invalid_manifest());
                    }
                }
                _ => return Err(invalid_manifest()),
            }
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "acquisitions_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "acquisition_readers_tests.rs"]
mod reader_tests;
