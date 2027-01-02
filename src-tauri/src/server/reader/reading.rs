//! 携帯と棚の読書位置を受け渡す。
//!
//! 書き込みはお気に入りと同じく、端末が作る要求 UUID と手元の更新世代を添える。棚はその要求の
//! 結果を受領として残すので、送り直しても一度だけ効く。世代が違えば（別の端末やデスクトップで
//! 先に読み進めていれば）409 と今の位置を返し、端末の時刻で勝者を決めない。
//!
//! 一覧は、初めは利用者の位置を作品の順に全部、そのあとは棚の変更の記録（outbox）の番号で
//! 変わった分だけを返す。全部を返し始める前に記録の番号を控えるので、途中で変わった位置も
//! 次の差分で届く。番号は棚の写しごとなので、続きの印には同期の世代を入れ、違えば断る。
//!
//! 単独サーバーの棚は配る写しなので、携帯が書いた位置はデスクトップ版が管理の口から同じ一覧で
//! 読み、自分の棚へ取り込む（`owner_reading`）。デスクトップ版で読んだだけでは棚を送り直さない
//! ので、その位置は同じ口へ届けてもらい、携帯は次の差分で受け取る（`accept_owner_reading`）。

use super::{
    check_write_scope, internal, invalid, not_found, read_permit, ApiError, Context, ErrorCode,
    Principal,
};
use crate::library::protocol::Id;
use crate::library::{
    server_device, Library, LibraryId, PageLine, ReadingAnchor, ReadingLocation, ReadingPosition,
    ReadingUpdate, ResourceScope, PAGE_RATIO_SCALE,
};
use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use piep_mobile_api::{
    MobileReading, MobileReadingLine, MobileReadingLocation, MobileReadingPage, MutationConflict,
};
use std::sync::Arc;

/// 一ページの既定と上限。
const PAGE: i64 = 200;
const MAX_PAGE: i64 = 500;

fn reading_item(work: LibraryId, position: &ReadingPosition, device: LibraryId) -> MobileReading {
    let location = position.location.as_ref().and_then(|location| {
        let (view_kind, view, anchor) = match location {
            ReadingLocation::Source { snapshot, anchor } => ("snapshot", snapshot, anchor),
            ReadingLocation::Edit { edit, anchor } => ("edit", edit, anchor),
        };
        match anchor {
            ReadingAnchor::Page {
                page,
                ratio_ppm,
                line,
            } => Some(MobileReadingLocation {
                view_kind: view_kind.into(),
                view_id: view.to_string(),
                page: *page,
                ratio_ppm: *ratio_ppm,
                line: line.map(|line| MobileReadingLine {
                    mark: line.mark,
                    part_ppm: line.part_ppm,
                }),
            }),
            // 文字の位置はまだどの画面も書かない。携帯はページの位置だけを使う。
            _ => None,
        }
    });
    MobileReading {
        work: work.to_string(),
        location,
        finished: position.finished,
        mine: position.device == Some(device),
        updated_at: position.updated_at,
        generation: position.generation.to_string(),
    }
}

/// 十進の数字だけ（符号・空白・先頭の 0 の重ねを受け付けない）。
fn decimal(value: &str) -> Option<i64> {
    value
        .parse::<u64>()
        .ok()
        .filter(|parsed| parsed.to_string() == value)
        .and_then(|parsed| i64::try_from(parsed).ok())
}

/// 続きの印。`{同期の世代}.f.{控えた番号}.{最後の作品}` は全部を返している途中、
/// `{同期の世代}.s.{番号}` は変わった分だけ。
#[derive(Debug, PartialEq, Eq)]
enum Cursor {
    Full {
        mark: Option<i64>,
        after: Option<LibraryId>,
    },
    Since(i64),
}

/// お気に入りの一ページ（作品と値・次の印・続きがあるか）。
type FavoritePage = (Vec<(LibraryId, bool)>, String, bool);

fn parse_cursor(value: &str, epoch: Id) -> Result<Cursor, ApiError> {
    if value.is_empty() {
        return Ok(Cursor::Full {
            mark: None,
            after: None,
        });
    }
    let parts: Vec<&str> = value.split('.').collect();
    let epoch = epoch.get().to_string();
    match parts.as_slice() {
        [saved, "f", mark, work] if *saved == epoch => {
            let work = uuid::Uuid::parse_str(work)
                .ok()
                .filter(|parsed| parsed.to_string() == *work)
                .ok_or_else(invalid)?;
            Ok(Cursor::Full {
                mark: Some(decimal(mark).ok_or_else(invalid)?),
                after: Some(work),
            })
        }
        [saved, "s", since] if *saved == epoch => {
            Ok(Cursor::Since(decimal(since).ok_or_else(invalid)?))
        }
        // 別の写しの印（番号の意味が違う）や崩れた印。端末は空の印から取り直す。
        _ => Err(ApiError(
            StatusCode::BAD_REQUEST,
            ErrorCode::ReadingCursorExpired,
        )),
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReadingQuery {
    cursor: Option<String>,
    limit: Option<i64>,
}

/// 一覧の一ページ：位置（作品と位置）、次の印、続きがあるか。
type ReadingRows = (Vec<(LibraryId, ReadingPosition)>, String, bool);

/// 利用者の読書位置の一ページ。初めは全部を作品の順に、そのあとは変わった分だけ。
fn reading_page(
    library: &Library,
    subject: LibraryId,
    epoch: Id,
    cursor: Cursor,
    limit: usize,
) -> crate::library::Result<ReadingRows> {
    match cursor {
        Cursor::Full { mark, after } => {
            // 返し始める前に番号を控える。この後に変わった位置は差分で届く。
            let mark = match mark {
                Some(mark) => mark,
                None => library.reading_sequence()?,
            };
            let mut rows = library.reading_positions_after(subject, after, limit + 1)?;
            let more = rows.len() > limit;
            rows.truncate(limit);
            let cursor = match rows.last() {
                Some((work, _)) if more => format!("{}.f.{mark}.{work}", epoch.get()),
                _ => format!("{}.s.{mark}", epoch.get()),
            };
            Ok((rows, cursor, more))
        }
        Cursor::Since(since) => {
            let mut changes = library.reading_changes(since, limit + 1)?;
            let more = changes.len() > limit;
            changes.truncate(limit);
            let next = changes.last().map_or(since, |(_, sequence)| *sequence);
            let mut rows = Vec::new();
            for (work, _) in changes {
                let position = library.reading_position(work, subject)?;
                // ほかの利用者の位置だけが変わった作品は返さない。
                if position.generation > 0 {
                    rows.push((work, position));
                }
            }
            Ok((rows, format!("{}.s.{next}", epoch.get()), more))
        }
    }
}

/// デスクトップ版が届ける読書位置。
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DesktopReadings {
    library_id: Id,
    items: Vec<DesktopReading>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct DesktopReading {
    work: LibraryId,
    position: ReadingPosition,
}

/// 管理の口で返す一件。位置は棚の形のまま（書いた端末と時刻つき）。
#[derive(serde::Serialize)]
struct OwnerReading<'a> {
    work: LibraryId,
    position: &'a ReadingPosition,
}

impl Context {
    /// 管理の口：棚の持ち主のお気に入りを、読書位置と同じ印で返す（初めは全部、そのあとは
    /// 変わった分だけ）。デスクトップ版が、携帯が付け外ししたものを自分の棚へ取り込むのに使う。
    pub(crate) async fn owner_favorites(
        self: Arc<Self>,
        cursor: Option<String>,
        limit: Option<i64>,
    ) -> Response {
        let epoch = self.sync_epoch;
        let cursor = parse_cursor(cursor.as_deref().unwrap_or(""), epoch).unwrap_or(Cursor::Full {
            mark: None,
            after: None,
        });
        let limit = usize::try_from(limit.unwrap_or(PAGE).clamp(1, MAX_PAGE)).unwrap_or(1);
        let ctx = self;
        let result = tokio::task::spawn_blocking(move || {
            let library = &ctx.library;
            let owner = library.id;
            let page = (|| -> crate::library::Result<FavoritePage> {
                match cursor {
                    Cursor::Full { mark, after } => {
                        let mark = match mark {
                            Some(mark) => mark,
                            None => library.sequence_of("user_state")?,
                        };
                        let mut rows = library.user_states_after(owner, after, limit + 1)?;
                        let more = rows.len() > limit;
                        rows.truncate(limit);
                        let cursor = match rows.last() {
                            Some((work, _)) if more => format!("{}.f.{mark}.{work}", epoch.get()),
                            _ => format!("{}.s.{mark}", epoch.get()),
                        };
                        Ok((rows, cursor, more))
                    }
                    Cursor::Since(since) => {
                        let mut changes = library.changes_of("user_state", since, limit + 1)?;
                        let more = changes.len() > limit;
                        changes.truncate(limit);
                        let next = changes.last().map_or(since, |(_, sequence)| *sequence);
                        let mut rows = Vec::new();
                        for (work, _) in changes {
                            // 棚から外した作品・ほかの利用者だけが変えた作品も、持ち主の値を返す
                            // （受け手は棚に無い作品を飛ばす）。
                            if let Ok(state) = library.user_state(work, owner) {
                                rows.push((work, state.favorite));
                            }
                        }
                        Ok((rows, format!("{}.s.{next}", epoch.get()), more))
                    }
                }
            })()
            .map_err(|error| {
                log::error!("ライブラリのお気に入りを読めません: {error}");
                internal()
            })?;
            let (rows, cursor, more) = page;
            let items: Vec<serde_json::Value> = rows
                .iter()
                .map(|(work, favorite)| serde_json::json!({"work": work, "favorite": favorite}))
                .collect();
            serde_json::to_vec(&serde_json::json!({
                "libraryId": ctx.library_id,
                "items": items,
                "cursor": cursor,
                "more": more,
            }))
            .map_err(|_| internal())
        })
        .await
        .map_err(|_| internal())
        .and_then(|result| result);
        match result {
            Ok(bytes) => super::representation(bytes, "application/json", false),
            Err(error) => error.into_response(),
        }
    }

    /// 棚の持ち主の読書位置を、デスクトップ版が自分の棚へ取り込むために読む。
    /// 印が別の写しのものか読めない場合は、最初のページから返す。
    pub(crate) async fn owner_reading(
        self: Arc<Self>,
        cursor: Option<String>,
        limit: Option<i64>,
    ) -> Response {
        let epoch = self.sync_epoch;
        let cursor = parse_cursor(cursor.as_deref().unwrap_or(""), epoch).unwrap_or(Cursor::Full {
            mark: None,
            after: None,
        });
        let limit = usize::try_from(limit.unwrap_or(PAGE).clamp(1, MAX_PAGE)).unwrap_or(1);
        let ctx = self;
        let result = tokio::task::spawn_blocking(move || {
            let subject = ctx.library.id;
            let (rows, cursor, more) = reading_page(&ctx.library, subject, epoch, cursor, limit)
                .map_err(|error| {
                    log::error!("ライブラリの読書位置を読めません: {error}");
                    internal()
                })?;
            let items: Vec<OwnerReading<'_>> = rows
                .iter()
                .map(|(work, position)| OwnerReading {
                    work: *work,
                    position,
                })
                .collect();
            serde_json::to_vec(&serde_json::json!({
                "libraryId": ctx.library_id,
                "items": items,
                "cursor": cursor,
                "more": more,
            }))
            .map_err(|_| internal())
        })
        .await
        .map_err(|_| internal())
        .and_then(|result| result);
        match result {
            Ok(bytes) => super::representation(bytes, "application/json", false),
            Err(error) => error.into_response(),
        }
    }

    /// デスクトップ版で読んだ位置を、配っている棚へ写す。書いた時刻の新しいほうを残すので、
    /// 携帯でさらに読み進めた位置は変えない。棚に無い作品と、まだ届いていない版の位置は飛ばす。
    pub(crate) async fn accept_owner_reading(
        self: Arc<Self>,
        readings: DesktopReadings,
    ) -> Response {
        if readings.library_id != self.library_id {
            return not_found().into_response();
        }
        if readings.items.len() > usize::try_from(MAX_PAGE).unwrap_or(0) {
            return invalid().into_response();
        }
        let ctx = self;
        let accepted = tokio::task::spawn_blocking(move || {
            let library = &ctx.library;
            let mut accepted = 0;
            for item in &readings.items {
                let pages = |scope| ctx.page_counts.count(library, item.work, scope);
                if library.accept_reading(item.work, &item.position, &pages)? {
                    accepted += 1;
                }
            }
            Ok::<_, crate::library::Error>(accepted)
        })
        .await;
        match accepted {
            Ok(Ok(accepted)) => Json(serde_json::json!({ "accepted": accepted })).into_response(),
            Ok(Err(crate::library::Error::Busy)) => {
                ApiError(StatusCode::SERVICE_UNAVAILABLE, ErrorCode::Busy).into_response()
            }
            Ok(Err(error)) => {
                log::error!("デスクトップ版の読書位置を書けません: {error}");
                internal().into_response()
            }
            Err(_) => internal().into_response(),
        }
    }
}

/// 認証した利用者の読書位置。
pub(super) async fn list(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: Result<Path<Id>, axum::extract::rejection::PathRejection>,
    query: Result<Query<ReadingQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Response, ApiError> {
    let Path(library) = path.map_err(|_| invalid())?;
    let Query(query) = query.map_err(|_| invalid())?;
    if library != ctx.library_id {
        return Err(not_found());
    }
    let epoch = ctx.sync_epoch;
    let cursor = parse_cursor(query.cursor.as_deref().unwrap_or(""), epoch)?;
    let limit = usize::try_from(query.limit.unwrap_or(PAGE).clamp(1, MAX_PAGE)).unwrap_or(1);
    let permit = read_permit(&ctx, &principal.device).await?;
    let subject = principal.subject.get();
    let device = server_device(&principal.device);
    let bytes = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let (rows, cursor, more) = reading_page(&ctx.library, subject, epoch, cursor, limit)
            .map_err(|error| {
                log::error!("ライブラリの読書位置を読めません: {error}");
                internal()
            })?;
        let page = MobileReadingPage {
            items: rows
                .iter()
                .map(|(work, position)| reading_item(*work, position, device))
                .collect(),
            cursor,
            more,
        };
        serde_json::to_vec(&page).map_err(|_| internal())
    })
    .await
    .map_err(|_| internal())??;
    Ok(super::representation(bytes, "application/json", false))
}

/// `MobileReadingUpdate` と同じ形。知らない項目は断る。
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ReadingBody {
    request_id: String,
    expected: String,
    location: LocationBody,
    finished: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LocationBody {
    view_kind: String,
    view_id: String,
    page: u64,
    ratio_ppm: u32,
    #[serde(default)]
    line: Option<MobileReadingLine>,
}

#[derive(serde::Deserialize)]
pub(super) struct WorkPath {
    library: Id,
    work: Id,
}

fn conflict(current: MobileReading) -> Response {
    let mut response = (
        StatusCode::CONFLICT,
        Json(MutationConflict {
            code: ErrorCode::ReadingConflict,
            current,
        }),
    )
        .into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

/// 読書位置を書く。読む画面のページ（0 から）とその中の割合を、読んでいる版の写しか編集に結ぶ。
pub(super) async fn put(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: Result<Path<WorkPath>, axum::extract::rejection::PathRejection>,
    headers: HeaderMap,
    body: Result<Json<ReadingBody>, axum::extract::rejection::JsonRejection>,
) -> Result<Response, ApiError> {
    let Path(location) = path.map_err(|_| invalid())?;
    let Json(update) = body.map_err(|_| invalid())?;
    if location.library != ctx.library_id {
        return Err(not_found());
    }
    check_write_scope(&headers, &principal, &ctx)?;
    let request = uuid::Uuid::parse_str(&update.request_id)
        .ok()
        .filter(|request| !request.is_nil())
        .ok_or_else(invalid)?;
    let expected = decimal(&update.expected).ok_or_else(invalid)?;
    let view = uuid::Uuid::parse_str(&update.location.view_id).map_err(|_| invalid())?;
    let line = update.location.line.map(|line| PageLine {
        mark: line.mark,
        part_ppm: line.part_ppm,
    });
    if update.location.ratio_ppm > PAGE_RATIO_SCALE
        || line.is_some_and(|line| line.part_ppm > PAGE_RATIO_SCALE)
    {
        return Err(invalid());
    }
    let anchor = ReadingAnchor::Page {
        page: update.location.page,
        ratio_ppm: update.location.ratio_ppm,
        line,
    };
    let reading = match update.location.view_kind.as_str() {
        "snapshot" => ReadingLocation::Source {
            snapshot: view,
            anchor,
        },
        "edit" => ReadingLocation::Edit { edit: view, anchor },
        _ => return Err(invalid()),
    };
    let work: LibraryId = location.work.get();
    let subject = principal.subject.get();
    let device = server_device(&principal.device);
    tokio::task::spawn_blocking(move || {
        let library = &ctx.library;
        // 棚に載っている作品だけ（外した作品や、知らない UUID は 404）。
        if library
            .library_item_generation(work)
            .map_err(|_| internal())?
            .is_none()
        {
            return Err(not_found());
        }
        // 編集は、その利用者が読める編集だけ。
        if let ReadingLocation::Edit { edit, .. } = &reading {
            if !library
                .reader_may_read_edit(work, subject, *edit)
                .map_err(|_| internal())?
            {
                return Err(not_found());
            }
        }
        // ページ番号は、携帯が組むのと同じページ数で確かめる（数えた値は覚えておく）。
        let scope = match &reading {
            ReadingLocation::Source { snapshot, .. } => ResourceScope::Snapshot(*snapshot),
            ReadingLocation::Edit { edit, .. } => ResourceScope::Edit(*edit),
        };
        let saved = ctx
            .page_counts
            .count(library, work, scope)
            .and_then(|pages| {
                library.set_reading_position(ReadingUpdate {
                    request,
                    work,
                    user: subject,
                    device,
                    expected,
                    location: Some(reading),
                    finished: update.finished,
                    reader_pages: Some(pages),
                })
            });
        match saved {
            Ok(position) => Ok(Json(reading_item(work, &position, device)).into_response()),
            // 世代の食い違いでは、現在の位置を返す。
            Err(crate::library::Error::GenerationConflict { .. }) => {
                let current = library
                    .reading_position(work, subject)
                    .map_err(|_| internal())?;
                Ok(conflict(reading_item(work, &current, device)))
            }
            Err(crate::library::Error::RequestIdReused) => Err(super::request_id_reused()),
            Err(crate::library::Error::Busy) => {
                Err(ApiError(StatusCode::SERVICE_UNAVAILABLE, ErrorCode::Busy))
            }
            // その作品のものでない版・編集（引いても見つからない）。
            Err(crate::library::Error::InvalidReadingLocation)
            | Err(crate::library::Error::ResourceUnavailable)
            | Err(crate::library::Error::Sql(rusqlite::Error::QueryReturnedNoRows)) => Err(
                ApiError(StatusCode::BAD_REQUEST, ErrorCode::InvalidReadingLocation),
            ),
            Err(error) => {
                log::error!("ライブラリの読書位置を書けません: {error}");
                Err(internal())
            }
        }
    })
    .await
    .map_err(|_| internal())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursors_belong_to_one_copy_of_the_shelf_and_are_canonical() {
        let epoch = Id::new(uuid::Uuid::now_v7()).unwrap();
        let other = Id::new(uuid::Uuid::now_v7()).unwrap();
        let work = uuid::Uuid::now_v7();
        let (e, o) = (epoch.get(), other.get());
        assert_eq!(
            parse_cursor("", epoch).unwrap(),
            Cursor::Full {
                mark: None,
                after: None
            }
        );
        assert_eq!(
            parse_cursor(&format!("{e}.f.7.{work}"), epoch).unwrap(),
            Cursor::Full {
                mark: Some(7),
                after: Some(work)
            }
        );
        assert_eq!(
            parse_cursor(&format!("{e}.s.12"), epoch).unwrap(),
            Cursor::Since(12)
        );
        for bad in [
            format!("{o}.s.12"),
            format!("{e}.s.012"),
            format!("{e}.s.-1"),
            format!("{e}.f.7.{}", work.to_string().to_uppercase()),
            format!("{e}.x.1"),
            "garbage".to_string(),
        ] {
            assert!(parse_cursor(&bad, epoch).is_err(), "{bad}");
        }
    }
}
