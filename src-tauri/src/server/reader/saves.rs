//! 携帯から作品の保存と、新作・改稿の確認を頼む口。棚を読む許可とは別に、端末ごとの許可が要る。
//!
//! 受け付けた依頼はサーバーが順に片付けるので、携帯は閉じてよく、あとで一覧から結果を見る。
//! 理由は決まった符号だけで返し、取得元の認証情報や内部の誤りの文は出さない。

use super::{
    check_write_scope, internal, invalid, library_error, not_found, read_permit, request_id_reused,
    ApiError, Context, ErrorCode, Principal,
};
use crate::library::{protocol::Id, EntityKind};
use crate::models::AdhocUpdateTarget;
use crate::server::save_requests::{Accepted, SaveDesk, Work};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Extension, Json,
};
use piep_mobile_api::{
    MobileSaveRequest, MobileSaveRequests, MobileSaveWithdrawal, MobileUpdateCheck,
    MobileUpdateOrder, MobileUpdateRun, MobileUpdateSettings, MobileWorkKeys, MAX_WORK_KEYS,
};
use std::sync::Arc;

const MAX_URL_BYTES: usize = 2048;

type LibraryPath = Result<Path<Id>, axum::extract::rejection::PathRejection>;

fn desk(ctx: &Context, path: LibraryPath) -> Result<Arc<SaveDesk>, ApiError> {
    let Path(library) = path.map_err(|_| invalid())?;
    if library != ctx.library_id {
        return Err(not_found());
    }
    ctx.saves.get().cloned().ok_or_else(not_found)
}

async fn run<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| internal())?
        .map_err(|error| {
            log::error!("保存の依頼を読み書きできません: {error}");
            internal()
        })
}

pub(super) async fn list(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: LibraryPath,
) -> Result<Json<MobileSaveRequests>, ApiError> {
    let desk = desk(&ctx, path)?;
    run(move || {
        Ok(MobileSaveRequests {
            allowed: desk.allowed(&principal.device)?,
            items: desk.list(&principal.device)?,
        })
    })
    .await
    .map(Json)
}

/// `MobileSaveOrder` と同じ形。知らない項目は断る。
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Order {
    request_id: String,
    url: String,
    title: Option<String>,
}

/// 渡された作品のうち、棚にあるものを返す。一覧から選ぶ画面が「保存した」と示すのに使う。
pub(super) async fn saved(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: LibraryPath,
    body: Result<Json<MobileWorkKeys>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<MobileWorkKeys>, ApiError> {
    let Path(library) = path.map_err(|_| invalid())?;
    if library != ctx.library_id {
        return Err(not_found());
    }
    let Json(MobileWorkKeys { source, ids }) = body.map_err(|_| invalid())?;
    if source.len() > 128 || ids.len() > MAX_WORK_KEYS || ids.iter().any(|id| id.len() > 128) {
        return Err(invalid());
    }
    let permit = read_permit(&ctx, &principal.device).await?;
    let ids = tokio::task::spawn_blocking({
        let source = source.clone();
        move || {
            let _permit = permit;
            ctx.library
                .saved_work_keys(&source, &ids)
                .map_err(library_error)
        }
    })
    .await
    .map_err(|_| internal())??;
    Ok(Json(MobileWorkKeys { source, ids }))
}

pub(super) async fn post(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: LibraryPath,
    headers: HeaderMap,
    body: Result<Json<Order>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<MobileSaveRequest>, ApiError> {
    let desk = desk(&ctx, path)?;
    let Json(order) = body.map_err(|_| invalid())?;
    check_write_scope(&headers, &principal, &ctx)?;
    let request = uuid::Uuid::parse_str(&order.request_id)
        .ok()
        .filter(|id| !id.is_nil())
        .ok_or_else(invalid)?;
    let work = (order.url.len() <= MAX_URL_BYTES)
        .then(|| Work::from_url(&order.url))
        .flatten()
        .ok_or(ApiError(
            StatusCode::BAD_REQUEST,
            ErrorCode::UnsupportedWorkUrl,
        ))?;
    match run(move || desk.accept(&principal.device, request, &work, order.title.as_deref()))
        .await?
    {
        Accepted::Request(request) => Ok(Json(request)),
        Accepted::NotAllowed => Err(ApiError(StatusCode::FORBIDDEN, ErrorCode::SaveNotAllowed)),
        Accepted::Reused => Err(request_id_reused()),
        Accepted::TooMany => Err(ApiError(
            StatusCode::CONFLICT,
            ErrorCode::TooManySaveRequests,
        )),
    }
}

/// この端末の依頼を取り下げ、残りの一覧を返す。許可を外された端末も、自分の依頼は片付けられる。
pub(super) async fn withdraw(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: LibraryPath,
    headers: HeaderMap,
    body: Result<Json<MobileSaveWithdrawal>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<MobileSaveRequests>, ApiError> {
    let desk = desk(&ctx, path)?;
    let Json(MobileSaveWithdrawal { request_ids }) = body.map_err(|_| invalid())?;
    check_write_scope(&headers, &principal, &ctx)?;
    if request_ids.len() > MAX_WORK_KEYS || request_ids.iter().any(|id| id.len() > 64) {
        return Err(invalid());
    }
    run(move || {
        desk.withdraw(&principal.device, &request_ids)?;
        Ok(MobileSaveRequests {
            allowed: desk.allowed(&principal.device)?,
            items: desk.list(&principal.device)?,
        })
    })
    .await
    .map(Json)
}

/// 新作・改稿の確認の様子。
pub(super) async fn update_check(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: LibraryPath,
) -> Result<Json<MobileUpdateCheck>, ApiError> {
    let desk = desk(&ctx, path)?;
    let updates = desk.updates.get().cloned().ok_or_else(not_found)?;
    run(move || updates.phone_status(desk.allowed(&principal.device)?))
        .await
        .map(Json)
}

/// 予定を待たずに確認を始める。待っているか動いていれば、その様子を返すだけなので、送り直しても重ならない。
pub(super) async fn start_update_check(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: LibraryPath,
    headers: HeaderMap,
    body: Result<Json<MobileUpdateOrder>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<MobileUpdateCheck>, ApiError> {
    let desk = desk(&ctx, path)?;
    let updates = desk.updates.get().cloned().ok_or_else(not_found)?;
    let Json(order) = body.map_err(|_| invalid())?;
    check_write_scope(&headers, &principal, &ctx)?;
    let target = match order.target {
        Some(target) => {
            let kind = match target.kind.as_str() {
                "author" => EntityKind::Person,
                "series" => EntityKind::Series,
                _ => return Err(invalid()),
            };
            if !super::groups::valid_key(&target.source, &target.source_key) {
                return Err(invalid());
            }
            let ctx = Arc::clone(&ctx);
            let head = tokio::task::spawn_blocking(move || {
                ctx.library
                    .entity_head(kind, &target.source, &target.source_key)
                    .map_err(library_error)
            })
            .await
            .map_err(|_| internal())??
            .ok_or_else(not_found)?;
            Some(AdhocUpdateTarget {
                target_type: target.kind,
                source: head.provider,
                source_key: head.external_key,
                display_name: head.name,
            })
        }
        None => None,
    };
    let started = run(move || {
        if !desk.allowed(&principal.device)? {
            return Ok(None);
        }
        match target {
            Some(target) => updates.ask_target(target)?,
            None => updates.ask(order.new_works_only, Vec::new())?,
        }
        desk.arrived.notify_one();
        updates.phone_status(true).map(Some)
    });
    started
        .await?
        .map(Json)
        .ok_or(ApiError(StatusCode::FORBIDDEN, ErrorCode::SaveNotAllowed))
}

/// 自動保存の入切・間隔・上限を変える。始める時刻は変えない。
pub(super) async fn set_update_schedule(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: LibraryPath,
    headers: HeaderMap,
    body: Result<Json<MobileUpdateSettings>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<MobileUpdateCheck>, ApiError> {
    let desk = desk(&ctx, path)?;
    let updates = desk.updates.get().cloned().ok_or_else(not_found)?;
    let Json(settings) = body.map_err(|_| invalid())?;
    check_write_scope(&headers, &principal, &ctx)?;
    run(move || {
        if !desk.allowed(&principal.device)? {
            return Ok(Err(ApiError(
                StatusCode::FORBIDDEN,
                ErrorCode::SaveNotAllowed,
            )));
        }
        let paths = desk.paths.get().ok_or("設定の置き場がありません")?;
        if !updates.set_from_phone(paths, &settings)? {
            return Ok(Err(invalid()));
        }
        desk.audit_schedule(&updates.schedule().summary());
        updates.phone_status(true).map(|status| Ok(Json(status)))
    })
    .await?
}

/// これまでの確認の結果。新しい順。
pub(super) async fn update_history(
    State(ctx): State<Arc<Context>>,
    path: LibraryPath,
) -> Result<Json<Vec<MobileUpdateRun>>, ApiError> {
    let desk = desk(&ctx, path)?;
    let updates = desk.updates.get().cloned().ok_or_else(not_found)?;
    run(move || updates.phone_history()).await.map(Json)
}

/// 待っているか動いている確認を中止する。取得中の作品が区切れるまでは、確認中のまま返る。予定は変えない。
pub(super) async fn cancel_update_check(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: LibraryPath,
    headers: HeaderMap,
) -> Result<Json<MobileUpdateCheck>, ApiError> {
    let desk = desk(&ctx, path)?;
    let updates = desk.updates.get().cloned().ok_or_else(not_found)?;
    check_write_scope(&headers, &principal, &ctx)?;
    run(move || {
        if !desk.allowed(&principal.device)? {
            return Ok(None);
        }
        updates.cancel();
        updates.phone_status(true).map(Some)
    })
    .await?
    .map(Json)
    .ok_or(ApiError(StatusCode::FORBIDDEN, ErrorCode::SaveNotAllowed))
}
