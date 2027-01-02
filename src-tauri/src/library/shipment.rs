//! 棚の写しを別の機械（単独サーバー）へ送る。
//!
//! 送り手は台帳（DB）の写しを一つ作り、その台帳が指す実体（部分実体）の一覧を出す。受け手は
//! まだ持っていない実体だけを受け取り、台帳の写しと、受け取った実体・いま配っている棚の実体から、
//! 検証済みの棚を別の場所に組む。実体は不変なので、いま配っている棚の実体はハードリンクで共有し、
//! 送るたびに棚全体を写し直さない。組んだ棚は全体を検査してから公開する。
//!
//! 写しを入れ替える前に、配っていた棚で保存した作品と、携帯が書いた読書位置・お気に入りを、
//! 組んだ棚へ写す（`adopt_from_previous`）。

use super::{
    publish::{StagedCopy, SHIPMENT_STAGE_PREFIX},
    reading::Copied,
    repository::{VerifyScope, LIBRARY_MARKER},
    CaptureAdoption, Error, FileChunk, Fingerprint, Library, LibraryId, ObjectStore, ReadingAnchor,
    ReadingLocation, ReadingPosition, ReadingUpdate, ResourceScope, Result,
};
use rusqlite::{backup::StepResult, Connection, OpenFlags};
use std::collections::{BTreeMap, HashSet};
use std::io::{ErrorKind, Write};
use std::path::Path;
use std::sync::Arc;

/// 受け取った台帳の変更の記録の、最後の番号の置き場（組んだ棚のフォルダーの中）。これより後の
/// 記録は、受け取った側で起きた変更になる。台帳には入れない（台帳は送り手の写しのままにする）。
pub(super) const RECEIVED_MARKER: &str = "received.json";

#[derive(serde::Serialize, serde::Deserialize)]
struct Received {
    sequence: i64,
}

/// 受け取った番号を、公開する前の棚のフォルダー `root` に書く。
pub(super) fn write_received(root: &Path, sequence: i64) -> Result<()> {
    let mut marker = std::fs::File::create_new(root.join(RECEIVED_MARKER))?;
    marker.write_all(&serde_json::to_vec(&Received { sequence })?)?;
    marker.sync_all()?;
    Ok(())
}

/// 前の写しから写した数。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Carried {
    pub captures: CaptureAdoption,
    pub positions: usize,
    pub favorites: usize,
}

/// 組んだ棚の数え。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Assembled {
    pub works: u64,
    /// 棚のファイルの数と、そのうち中身を読み直して確かめた数。
    pub files: u64,
    pub read: u64,
}

impl Library {
    /// 送るべき変更があったかを見る印（記録した操作の通し番号）。読書位置だけの変更は数えない
    /// （送るたびに台帳を写すので、頁をめくるたびには送らない。次に送るときに一緒に届く）。
    pub fn change_marker(&self) -> Result<i64> {
        Ok(self.reader()?.query_row(
            "SELECT coalesce(max(sequence),0) FROM outbox WHERE operation<>'reading_position'",
            [],
            |row| row.get(0),
        )?)
    }

    /// 送る写しの台帳を `database`（まだ無いファイル）へ書き、その台帳が指す実体を返す
    /// （重ねずに識別子の順）。返した一覧が生きている間、回収からその実体を守る。
    /// 読み取りの接続から写すので、ふつうの保存を止めない。
    pub fn ship_snapshot(&self, database: &Path) -> Result<Arc<[FileChunk]>> {
        let _turn = self.storage_gate.lock().map_err(|_| Error::Busy)?;
        if database.try_exists()? {
            return Err(Error::UnsafePath(database.into()));
        }
        {
            let source = self.reader()?;
            let mut target = Connection::open(database)?;
            // 一度の手順で全部を写す（途中で書かれても写し直しにならない）。
            let copying = rusqlite::backup::Backup::new(&source, &mut target)?;
            copying.run_to_completion(i32::MAX, std::time::Duration::from_millis(0), None)?;
            drop(copying);
            target.execute_batch("PRAGMA journal_mode=DELETE;")?;
        }
        let conn = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let chunks: Arc<[_]> = chunks_of(&conn)?.into();
        let mut shipments = self.shipments.lock().map_err(|_| Error::Busy)?;
        shipments.retain(|pin| pin.strong_count() != 0);
        shipments.push(Arc::downgrade(&chunks));
        Ok(chunks)
    }

    /// 受け取った台帳と実体から、検証済みの棚を `destination`（まだ無い場所）に組む。
    /// 実体は `received`（受け取ったもの）か `previous`（いま配っている棚）から取る。どちらにも
    /// 無い実体があれば組まない。組んだ棚の作品の数を返す。
    ///
    /// 検査は台帳を全部確かめるが、ファイルの中身を読み直すのは、新しく受け取った実体を含む
    /// ファイルと、配っている棚と構成が違うファイルだけ（配っている棚は配る前に検査を通しており、
    /// 実体は不変でハードリンクで共有する）。全棚で毎回の全体の読み直しは十数分かかる。
    pub fn assemble_shipment(
        destination: &Path,
        database: &Path,
        received_stores: &[&ObjectStore],
        previous: Option<&Library>,
        expected: LibraryId,
    ) -> Result<Assembled> {
        let stage = StagedCopy::new(destination, SHIPMENT_STAGE_PREFIX)?;
        super::store::regular_file(database)?;
        let assembled = {
            let assembled = Library::create_staged_copy(&stage.path(), expected)?;
            {
                let source =
                    Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
                let mut target = assembled.conn.lock().map_err(|_| Error::Busy)?;
                let copying = rusqlite::backup::Backup::new(&source, &mut target)?;
                // 受信した台帳は確定済みで、書き手はいない。錠に当たったら組み立てを拒否する。
                match copying.step(-1)? {
                    StepResult::Done => {}
                    StepResult::Busy | StepResult::Locked => return Err(Error::Busy),
                    _ => return Err(Error::Integrity("受け取った台帳を写し切れません".into())),
                }
                drop(copying);
                // 送られた台帳が同じ棚のものか（形式の版も）をここで確かめる。
                super::schema::open(&target, expected)?;
            }
            let chunks = {
                let conn = assembled.conn.lock().map_err(|_| Error::Busy)?;
                chunks_of(&conn)?
            };
            let started = std::time::Instant::now();
            let mut waiting = chunks;
            let mut fresh = HashSet::new();
            for store in received_stores {
                let stored = store.stored_sizes()?;
                let (found, rest): (Vec<_>, Vec<_>) = waiting
                    .into_iter()
                    .partition(|chunk| stored.contains_key(&chunk.id));
                assembled.objects.adopt_chunks(store, &found)?;
                fresh.extend(found.into_iter().map(|chunk| chunk.id));
                waiting = rest;
            }
            if let Some(previous) = previous {
                let stored = previous.objects.stored_sizes()?;
                let (found, rest): (Vec<_>, Vec<_>) = waiting
                    .into_iter()
                    .partition(|chunk| stored.contains_key(&chunk.id));
                assembled.objects.adopt_chunks(&previous.objects, &found)?;
                waiting = rest;
            }
            if let Some(chunk) = waiting.first() {
                return Err(Error::Integrity(format!(
                    "台帳が指す実体が届いていません: {}",
                    chunk.id
                )));
            }
            log::info!(
                "送られたライブラリの実体を置きました（{:?}）",
                started.elapsed()
            );
            let (files, read) = assembled.verify_scoped(VerifyScope {
                previous: previous.map(|library| (library, &fresh)),
                canceled: &|| false,
            })?;
            log::info!("送られたライブラリを検査しました（ファイル {files}、読み直し {read}）");
            let works = assembled.item_count()?;
            {
                let conn = assembled.conn.lock().map_err(|_| Error::Busy)?;
                conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
            }
            write_received(&stage.path(), assembled.outbox_sequence()?)?;
            Assembled { works, files, read }
        };
        stage.publish(expected, LIBRARY_MARKER)?;
        Ok(assembled)
    }

    /// ほかの棚（同じ棚の別の写し）の読書位置を、この棚へ写す。書いた端末はそのまま残す。
    /// `skip_device` が書いた位置・この棚に載っていない作品・この棚の本文に無い位置は写さない。
    ///
    /// `here` は、この棚自身が前に送ってからこの作品の位置を変えたか（`changed_here_since`）。
    /// 変えていなければ（`Some(false)`）ほかの写しの位置を写す。両方で変えた・分からないときだけ、
    /// 書いた時刻の新しいほうにする（機械ごとの時計のずれは、この食い違いのときだけ効く）。
    /// 写したら真。
    ///
    /// `count_pages` は、ページの位置を写す前に読む画面のページ数を数える（ほかの機械の棚から
    /// 写すとき）。None は同じ棚の写しで、書いたときにそのページ数で確かめてある。
    pub fn adopt_reading(
        &self,
        work: LibraryId,
        user: LibraryId,
        other: &ReadingPosition,
        skip_device: Option<LibraryId>,
        here: Option<bool>,
        count_pages: Option<&dyn Fn(ResourceScope) -> Result<usize>>,
    ) -> Result<bool> {
        let Some(device) = other.device else {
            return Ok(false);
        };
        if other.generation == 0 || skip_device == Some(device) {
            return Ok(false);
        }
        if self.library_item_generation(work)?.is_none() {
            return Ok(false);
        }
        let local = self.reading_position(work, user)?;
        if local.location == other.location && local.finished == other.finished {
            return Ok(false);
        }
        if here != Some(false) && other.updated_at.unwrap_or(0) <= local.updated_at.unwrap_or(0) {
            return Ok(false);
        }
        self.copy_reading(
            work,
            user,
            other,
            local.generation,
            Copied::Now,
            count_pages,
        )
    }

    /// デスクトップ版で読み進めた位置を、配っている写しへ写す。書いた時刻は読んだ時のままにし、
    /// 携帯があとから読み進めた位置を、届いた順で上書きしない。写したら真。
    pub fn accept_reading(
        &self,
        work: LibraryId,
        other: &ReadingPosition,
        count_pages: &dyn Fn(ResourceScope) -> Result<usize>,
    ) -> Result<bool> {
        let (Some(_), Some(at)) = (other.device, other.updated_at) else {
            return Ok(false);
        };
        if other.generation == 0 || self.library_item_generation(work)?.is_none() {
            return Ok(false);
        }
        let local = self.reading_position(work, self.id)?;
        if (local.location == other.location && local.finished == other.finished)
            || local.updated_at.is_some_and(|known| at <= known)
        {
            return Ok(false);
        }
        self.copy_reading(
            work,
            self.id,
            other,
            local.generation,
            Copied::At(at),
            Some(count_pages),
        )
    }

    fn copy_reading(
        &self,
        work: LibraryId,
        user: LibraryId,
        other: &ReadingPosition,
        expected: i64,
        copied: Copied,
        count_pages: Option<&dyn Fn(ResourceScope) -> Result<usize>>,
    ) -> Result<bool> {
        let Some(device) = other.device else {
            return Ok(false);
        };
        let paged = match &other.location {
            Some(ReadingLocation::Source {
                snapshot,
                anchor: ReadingAnchor::Page { .. },
            }) => Some(ResourceScope::Snapshot(*snapshot)),
            Some(ReadingLocation::Edit {
                edit,
                anchor: ReadingAnchor::Page { .. },
            }) => Some(ResourceScope::Edit(*edit)),
            _ => None,
        };
        let written = (|| {
            let reader_pages = match (paged, count_pages) {
                (Some(scope), Some(count)) => Some(count(scope)?),
                _ => None,
            };
            self.write_reading_position(
                ReadingUpdate {
                    request: adopted_request(),
                    work,
                    user,
                    device,
                    expected,
                    location: other.location.clone(),
                    finished: other.finished,
                    reader_pages,
                },
                Some(copied),
            )
        })();
        match written {
            Ok(_) => Ok(true),
            // 本文に無い位置（この棚では別の版）や、いま書かれた位置との食い違い。写さない。
            Err(
                error @ (Error::Integrity(_)
                | Error::GenerationConflict { .. }
                | Error::InvalidReadingLocation
                | Error::ResourceUnavailable
                | Error::Sql(rusqlite::Error::QueryReturnedNoRows)),
            ) => {
                log::warn!("ほかの写しの読書位置を写せません（{work}）: {error}");
                Ok(false)
            }
            Err(error) => Err(error),
        }
    }

    /// ほかの写しのお気に入りを、この棚へ写す。この棚自身が前に送ってから変えた・分からない
    /// （`here` が `Some(false)` でない）ときはこの棚の値を残す（お気に入りには書いた時刻が無く、
    /// 初めの一覧は送った写しの古い値も返す）。写したら真。
    pub fn adopt_favorite(
        &self,
        work: LibraryId,
        user: LibraryId,
        favorite: bool,
        here: Option<bool>,
    ) -> Result<bool> {
        if here != Some(false) || self.library_item_generation(work)?.is_none() {
            return Ok(false);
        }
        let local = self.user_state(work, user)?;
        if local.favorite == favorite {
            return Ok(false);
        }
        match self.set_favorite(adopted_request(), work, user, local.generation, favorite) {
            Ok(_) => Ok(true),
            Err(error @ (Error::Integrity(_) | Error::GenerationConflict { .. })) => {
                log::warn!("ほかの写しのお気に入りを写せません（{work}）: {error}");
                Ok(false)
            }
            Err(error) => Err(error),
        }
    }

    /// 棚の変更の記録の、今の最後の番号。
    pub(super) fn outbox_sequence(&self) -> Result<i64> {
        Ok(self
            .reader()?
            .query_row("SELECT coalesce(max(sequence),0) FROM outbox", [], |row| {
                row.get(0)
            })?)
    }

    /// 番号 `since` より後に、この棚自身が（ほかの写しから写したのではなく）作品の
    /// `operation`（`reading_position`・`user_state`）を変えたか。`user_state` はお気に入りを変えた
    /// ものだけを数える（更新の監視は携帯と食い違わない）。
    pub fn changed_here_since(&self, work: LibraryId, operation: &str, since: i64) -> Result<bool> {
        Ok(self.reader()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM outbox WHERE entity_id=?1 AND operation=?2 AND sequence>?3
               AND substr(hex(request_id),13,1)<>'8'
               AND (operation<>'user_state' OR payload_json->>'$.request.favorite' IS NOT NULL))",
            rusqlite::params![work.as_bytes().as_slice(), operation, since],
            |row| row.get(0),
        )?)
    }

    /// 送られた写しから組んだ棚なら、受け取った台帳の変更の記録の最後の番号。
    pub fn received_sequence(&self) -> Result<Option<i64>> {
        match std::fs::read(self.root().join(RECEIVED_MARKER)) {
            Ok(bytes) => Ok(Some(serde_json::from_slice::<Received>(&bytes)?.sequence)),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    /// 配るために置いた写しに、受け取った番号が無ければ今の番号を付ける。ここから先の保存が、
    /// 配る側での保存になる。
    pub fn mark_received(&self) -> Result<()> {
        if self.received_sequence()?.is_none() {
            write_received(self.root(), self.outbox_sequence()?)?;
            super::store::sync_directory(self.root())?;
        }
        Ok(())
    }

    /// 前の写し `older` で、受け取ったあとに保存した作品と、書かれた読書位置とお気に入りを、
    /// この棚へ写す。写しを入れ替えるとき、送り手がまだ取り込んでいないものを失わないために使う。
    ///
    /// 保存したものは `adopt_captures` の決まりで写す。どこからが前の写しでの保存かは、受け取ったときの
    /// 番号で決める。送り手の記録との違いで決めると、送り手が控えから戻して取り消した保存まで戻る。
    ///
    /// 送ったあとに書かれた変更は、前の写しの記録にあってこの棚の記録に無い要求のもの
    /// （この棚は送り手の台帳の写しで、送り手の記録を全部持つ）。この棚に前の写しに無い
    /// 送り手自身の変更があれば、その作品は両方で変えたものとして扱う。写した数（位置、
    /// お気に入り）を返す。
    pub fn adopt_from_previous(&self, older: &Library) -> Result<Carried> {
        // 保存した作品に付いた位置とお気に入りも写せるよう、先に作品を写す。
        let captures = match older.received_sequence()? {
            Some(received) => self.adopt_captures(older, received)?,
            None => CaptureAdoption::default(),
        };
        let requests = |library: &Library| -> Result<Vec<Request>> {
            Ok(library
                .reader()?
                .prepare(
                    "SELECT request_id,entity_id,operation FROM outbox
                     WHERE operation='reading_position'
                        OR (operation='user_state' AND payload_json->>'$.request.favorite' IS NOT NULL)",
                )?
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<std::result::Result<_, _>>()?)
        };
        let theirs = requests(older)?;
        let ours = requests(self)?;
        let known: HashSet<&Vec<u8>> = ours.iter().map(|(request, _, _)| request).collect();
        let before: HashSet<&Vec<u8>> = theirs.iter().map(|(request, _, _)| request).collect();
        // 送り手が前に送ってから自分で変えたもの（写したものは要求 ID の版で除く）。
        let here: HashSet<(&Vec<u8>, &str)> = ours
            .iter()
            .filter(|(request, _, _)| !before.contains(request) && !is_adopted(request))
            .map(|(_, work, operation)| (work, operation.as_str()))
            .collect();
        let mut changed: BTreeMap<(Vec<u8>, String), ()> = BTreeMap::new();
        for (request, work, operation) in &theirs {
            if !known.contains(request) {
                changed.insert((work.clone(), operation.clone()), ());
            }
        }
        let (mut positions, mut favorites) = (0, 0);
        let owner = self.id;
        for (work_bytes, operation) in changed.into_keys() {
            let Ok(work) = LibraryId::from_slice(&work_bytes) else {
                continue;
            };
            let both = here.contains(&(&work_bytes, operation.as_str()));
            if operation == "reading_position" {
                let users: Vec<Vec<u8>> = older
                    .reader()?
                    .prepare("SELECT user_id FROM reading_positions WHERE work_id=?1")?
                    .query_map([work_bytes.as_slice()], |r| r.get(0))?
                    .collect::<std::result::Result<_, _>>()?;
                for user in users {
                    let Ok(user) = LibraryId::from_slice(&user) else {
                        continue;
                    };
                    let position = older.reading_position(work, user)?;
                    if self.adopt_reading(work, user, &position, None, Some(both), None)? {
                        positions += 1;
                    }
                }
            } else if older.library_item_generation(work)?.is_some() {
                let favorite = older.user_state(work, owner)?.favorite;
                if self.adopt_favorite(work, owner, favorite, Some(both))? {
                    favorites += 1;
                }
            }
        }
        Ok(Carried {
            captures,
            positions,
            favorites,
        })
    }
}

/// 変更の記録の一行（要求 ID・作品・操作）。
type Request = (Vec<u8>, Vec<u8>, String);

/// ほかの写しから写した変更に使う要求 ID。版を 8 にして、自分で変えた要求（版 7・4）と
/// 記録の上で見分ける。
pub fn adopted_request() -> LibraryId {
    let mut bytes = *LibraryId::now_v7().as_bytes();
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    LibraryId::from_bytes(bytes)
}

fn is_adopted(request: &[u8]) -> bool {
    request.len() == 16 && request[6] >> 4 == 8
}

/// 台帳が指す実体（重ねずに識別子の順）。
pub(super) fn chunks_of(conn: &Connection) -> Result<Vec<FileChunk>> {
    conn.prepare(
        "SELECT DISTINCT c.id,c.original_size FROM file_chunks f JOIN chunks c ON c.id=f.chunk_id
         ORDER BY c.id",
    )?
    .query_map([], |r| Ok((r.get::<_, [u8; 32]>(0)?, r.get::<_, i64>(1)?)))?
    .map(|row| {
        let (id, length) = row?;
        Ok(FileChunk {
            id: Fingerprint(id),
            length: u64::try_from(length)
                .map_err(|_| Error::Integrity("部分実体の長さが不正です".into()))?,
        })
    })
    .collect()
}

#[cfg(test)]
#[path = "shipment_tests.rs"]
mod tests;
