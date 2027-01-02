//! 携帯から、更新の監視とコレクションを変える。
//!
//! お気に入りと同じ「書く口」のヘッダーと要求 UUID を使う。変更は配信中の写しへ書き、同時に
//! サーバーの控え（`server::phone_edits`）へ残す。写しが入れ替わっても当て直し、デスクトップ版は
//! `/api/admin/shelf/edits` から取り込む。
//!
//! 監視を変えるとサーバーが取得元を見に行くようになるので、作品の保存と同じ端末ごとの許可が要る。
//! コレクションは棚の整理なので、棚を読む許可だけで変えられる。どちらも棚の持ち主だけ。

use super::{
    check_write_scope, internal, invalid, not_found, request_id_reused, ApiError, Context,
    ErrorCode, Principal,
};
use crate::library::protocol::Id;
use crate::library::{EntityKind, Error, LibraryId};
use crate::library_phone_edits::{phone_request, PhoneEdit, PhoneEditOutcome, PhoneWork};
use crate::server::phone_edits::KeptEdit;
use axum::{
    extract::{rejection::JsonRejection, rejection::PathRejection, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use piep_mobile_api::{
    MobileCollectionOrder, MobileCollectionWorks, MobileCreatedCollection, MobileTargetWatchOrder,
    MobileWatch, MobileWatchOrder, MAX_COLLECTION_TITLE, MAX_WORK_KEYS,
};
use std::sync::Arc;

/// 管理画面からの変更を控えるときの、頼んだ端末の名。登録した端末の番号とは重ならない。
const ADMIN_SCREEN: &str = "admin-screen";

type LibraryPath = Result<Path<Id>, PathRejection>;

#[derive(serde::Deserialize)]
pub(super) struct WorkPath {
    library: Id,
    work: Id,
}

#[derive(serde::Deserialize)]
pub(super) struct CollectionPath {
    library: Id,
    collection: Id,
}

fn request_of(value: &str) -> Result<LibraryId, ApiError> {
    LibraryId::parse_str(value)
        .ok()
        .filter(|id| !id.is_nil())
        .map(phone_request)
        .ok_or_else(invalid)
}

fn works_of(values: &[String]) -> Result<Vec<LibraryId>, ApiError> {
    if values.len() > MAX_WORK_KEYS {
        return Err(invalid());
    }
    values
        .iter()
        .map(|value| LibraryId::parse_str(value).map_err(|_| invalid()))
        .collect()
}

fn stored(error: Error) -> ApiError {
    match error {
        Error::ResourceUnavailable => not_found(),
        Error::Busy => ApiError(StatusCode::SERVICE_UNAVAILABLE, ErrorCode::Busy),
        error => {
            log::error!("携帯の変更を書けません: {error}");
            internal()
        }
    }
}

impl Context {
    /// 渡された作品の取得元の鍵。棚に無いものが混じっていれば 404。
    fn work_keys(&self, works: &[LibraryId]) -> Result<Vec<PhoneWork>, ApiError> {
        let keys = self.library.phone_work_keys(works).map_err(stored)?;
        if keys.len() == works.len() {
            Ok(keys)
        } else {
            Err(not_found())
        }
    }

    /// 変更を控えてから棚へ書く。棚に書けなかったら控えも消す。
    fn write_edit(
        &self,
        device: &str,
        request: LibraryId,
        edit: &PhoneEdit,
    ) -> Result<PhoneEditOutcome, ApiError> {
        let store = self.edits.get().ok_or_else(not_found)?;
        let failed = |error: String| {
            log::error!("携帯の変更を控えられません: {error}");
            internal()
        };
        if !store
            .keep_phone_edit(self.library.id, device, request, edit)
            .map_err(failed)?
        {
            return Err(request_id_reused());
        }
        let outcome = self.library.apply_phone_edit(request, edit, None);
        if !matches!(
            outcome,
            Ok(PhoneEditOutcome::Applied | PhoneEditOutcome::Known)
        ) {
            store.drop_phone_edit(request).map_err(failed)?;
        }
        outcome.map_err(stored)
    }
}

/// ヘッダーと持ち主を確かめてから、別のスレッドで書く。`watching` なら保存の許可も確かめる。
async fn run<T, F>(
    ctx: Arc<Context>,
    principal: Principal,
    library: Id,
    headers: HeaderMap,
    watching: bool,
    write: F,
) -> Result<Response, ApiError>
where
    T: serde::Serialize + Send + 'static,
    F: FnOnce(&Context, &str) -> Result<T, ApiError> + Send + 'static,
{
    if library != ctx.library_id || ctx.edits.get().is_none() {
        return Err(not_found());
    }
    check_write_scope(&headers, &principal, &ctx)?;
    let refused = || ApiError(StatusCode::FORBIDDEN, ErrorCode::SaveNotAllowed);
    if principal.subject.get() != ctx.library.id {
        return Err(refused());
    }
    tokio::task::spawn_blocking(move || {
        if watching {
            let store = ctx.edits.get().ok_or_else(not_found)?;
            if !store
                .may_request_saves(&principal.device)
                .map_err(|_| internal())?
            {
                return Err(refused());
            }
        }
        write(&ctx, &principal.device).map(|body| Json(body).into_response())
    })
    .await
    .map_err(|_| internal())?
}

pub(super) async fn watch_work(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: Result<Path<WorkPath>, PathRejection>,
    headers: HeaderMap,
    body: Result<Json<MobileWatchOrder>, JsonRejection>,
) -> Result<Response, ApiError> {
    let Path(WorkPath { library, work }) = path.map_err(|_| invalid())?;
    let Json(order) = body.map_err(|_| invalid())?;
    let request = request_of(&order.request_id)?;
    run(
        ctx,
        principal,
        library,
        headers,
        true,
        move |ctx, device| {
            let work = work.get();
            let key = ctx.work_keys(&[work])?.remove(0);
            let edit = PhoneEdit::WatchWork {
                work: key,
                watching: order.watching,
            };
            ctx.write_edit(device, request, &edit)?;
            let state = ctx
                .library
                .user_state(work, ctx.library.id)
                .map_err(stored)?;
            Ok(MobileWatch {
                watching: state.watching,
            })
        },
    )
    .await
}

pub(super) async fn watch_target(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: LibraryPath,
    headers: HeaderMap,
    body: Result<Json<MobileTargetWatchOrder>, JsonRejection>,
) -> Result<Response, ApiError> {
    let Path(library) = path.map_err(|_| invalid())?;
    let Json(order) = body.map_err(|_| invalid())?;
    let request = request_of(&order.request_id)?;
    let kind = match order.kind.as_str() {
        "author" => EntityKind::Person,
        "series" => EntityKind::Series,
        _ => return Err(invalid()),
    };
    run(
        ctx,
        principal,
        library,
        headers,
        true,
        move |ctx, device| {
            let head = ctx
                .library
                .entity_head(kind, &order.source, &order.source_key)
                .map_err(stored)?
                .ok_or_else(not_found)?;
            let edit = PhoneEdit::WatchTarget {
                target: order.kind.clone(),
                provider: head.provider,
                key: head.external_key,
                name: head.name,
                watching: order.watching,
            };
            ctx.write_edit(device, request, &edit)?;
            let watching = ctx
                .library
                .is_watching(&order.kind, &order.source, &order.source_key)
                .map_err(stored)?;
            Ok(MobileWatch { watching })
        },
    )
    .await
}

pub(super) async fn create_collection(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: LibraryPath,
    headers: HeaderMap,
    body: Result<Json<MobileCollectionOrder>, JsonRejection>,
) -> Result<Response, ApiError> {
    let Path(library) = path.map_err(|_| invalid())?;
    let Json(order) = body.map_err(|_| invalid())?;
    let request = request_of(&order.request_id)?;
    let works = works_of(&order.works)?;
    let title = order.title.trim().to_owned();
    if title.is_empty() || title.chars().count() > MAX_COLLECTION_TITLE {
        return Err(invalid());
    }
    run(
        ctx,
        principal,
        library,
        headers,
        false,
        move |ctx, device| {
            let works = ctx.work_keys(&works)?;
            ctx.write_edit(
                device,
                request,
                &PhoneEdit::CreateCollection { title, works },
            )?;
            Ok(MobileCreatedCollection {
                id: request.to_string(),
            })
        },
    )
    .await
}

pub(super) async fn collection_works(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: Result<Path<CollectionPath>, PathRejection>,
    headers: HeaderMap,
    body: Result<Json<MobileCollectionWorks>, JsonRejection>,
) -> Result<Response, ApiError> {
    let Path(CollectionPath {
        library,
        collection,
    }) = path.map_err(|_| invalid())?;
    let Json(order) = body.map_err(|_| invalid())?;
    let request = request_of(&order.request_id)?;
    let (add, remove) = (works_of(&order.add)?, works_of(&order.remove)?);
    if add.is_empty() && remove.is_empty() {
        return Err(invalid());
    }
    run(
        ctx,
        principal,
        library,
        headers,
        false,
        move |ctx, device| {
            let edit = PhoneEdit::CollectionWorks {
                collection: collection.get(),
                add: ctx.work_keys(&add)?,
                // 棚から外れた作品も、コレクションからは外せる。
                remove: ctx.library.phone_member_keys(&remove).map_err(stored)?,
            };
            match ctx.write_edit(device, request, &edit)? {
                PhoneEditOutcome::Missing => Err(not_found()),
                _ => Ok(MobileCreatedCollection {
                    id: collection.get().to_string(),
                }),
            }
        },
    )
    .await
}

/// デスクトップ版が取り込む変更の一ページ。
#[derive(serde::Serialize)]
pub(in crate::server) struct EditPage {
    library_id: LibraryId,
    items: Vec<KeptEdit>,
    /// `<同期の世代>.<番号>`。別の写しの印なら初めから返す。
    cursor: String,
    more: bool,
}

impl Context {
    pub(in crate::server) fn owner_edits(
        &self,
        cursor: &str,
        limit: usize,
    ) -> Option<Result<EditPage, String>> {
        let store = self.edits.get()?;
        let epoch = self.sync_epoch.get().to_string();
        let after = cursor
            .split_once('.')
            .filter(|(of, _)| *of == epoch)
            .and_then(|(_, after)| after.parse::<i64>().ok())
            .unwrap_or(0);
        Some(
            store
                .phone_edits(self.library.id, after, limit + 1)
                .map(|mut items| {
                    let more = items.len() > limit;
                    items.truncate(limit);
                    let last = items.last().map_or(after, |item| item.sequence);
                    EditPage {
                        library_id: self.library.id,
                        items,
                        cursor: format!("{epoch}.{last}"),
                        more,
                    }
                }),
        )
    }
}

/// 管理画面に並べる、監視の相手一つ。止めている相手も返す。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::server) struct AdminWatch {
    kind: String,
    source: String,
    source_key: String,
    name: String,
    watching: bool,
    /// 最後に確かめた時刻と、最後に新しい物を見つけた時刻（UNIX 時刻のミリ秒）。
    checked_at: Option<i64>,
    found_at: Option<i64>,
    /// 続けて失敗した回数。
    errors: i64,
}

impl Context {
    pub(in crate::server) fn admin_watches(&self) -> Result<Vec<AdminWatch>, String> {
        let targets = self.library.watch_targets();
        Ok(targets
            .map_err(|error| error.to_string())?
            .into_iter()
            .map(|target| AdminWatch {
                kind: target.kind,
                source: target.provider,
                source_key: target.key,
                name: target.name,
                watching: target.enabled,
                checked_at: target.checked_at,
                found_at: target.hit_at,
                errors: target.errors,
            })
            .collect())
    }

    /// 管理画面から監視を入切し、相手の名前を返す。並んでいない相手なら `None`。
    ///
    /// 携帯の変更と同じ控えに残す。写しが入れ替わっても当て直し、デスクトップ版にも取り込まれる。
    pub(in crate::server) fn switch_watch(
        &self,
        kind: &str,
        source: &str,
        source_key: &str,
        watching: bool,
    ) -> Result<Option<String>, String> {
        let targets = self.library.watch_targets();
        let Some(target) = targets
            .map_err(|error| error.to_string())?
            .into_iter()
            .find(|target| {
                target.kind == kind && target.provider == source && target.key == source_key
            })
        else {
            return Ok(None);
        };
        // 変わらない分まで控えると、後からデスクトップ版で変えた値を戻しうる。
        if target.enabled == watching {
            return Ok(Some(target.name));
        }
        let edit = PhoneEdit::WatchTarget {
            target: target.kind,
            provider: target.provider,
            key: target.key,
            name: target.name.clone(),
            watching,
        };
        self.write_edit(ADMIN_SCREEN, phone_request(LibraryId::now_v7()), &edit)
            .map_err(|_| "監視の変更を書けません".to_owned())?;
        Ok(Some(target.name))
    }
}
