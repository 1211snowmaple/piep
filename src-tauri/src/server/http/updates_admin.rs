//! 管理の口：定期の更新確認に使う、取得元の接続を預かる・消す（単独サーバーだけ）。
//!
//! 預かった鍵は応答・記録・誤りの文に出さない。様子は `/api/admin/status` の `updates` に載る。

use super::admin_web::{actor, ClientIp};
use super::{require_admin, AdminHeaders, ApiError, ApiJson, Ctx};
use crate::auth::saved::{Vault, SOURCES};
use crate::server::reader::{AdminWatch, Context as Shelf};
use crate::server::save_requests::{AdminSave, SaveDesk};
use crate::server::standalone::{
    parse_time, CheckState, SavedWork, Schedule, ScheduledUpdates, SourcePlan, UpdateSettings,
};
use axum::extract::{Path as UrlPath, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use serde::Deserialize;
use std::sync::Arc;

async fn change(
    ctx: Ctx,
    source: String,
    work: impl FnOnce(&Vault, &str) -> Result<(), String> + Send + 'static,
) -> Result<(), ApiError> {
    if !SOURCES.contains(&source.as_str()) {
        return Err(ApiError::not_found());
    }
    tokio::task::spawn_blocking(move || work(&ctx.vault, &source))
        .await
        .map_err(|_| ApiError::internal())?
        .map_err(|error| {
            log::error!("取得元の接続を置けません: {error}");
            ApiError::internal()
        })
}

fn note(ctx: &Ctx, headers: &AdminHeaders, ip: &ClientIp, action: &str, detail: &str) {
    ctx.store.audit(
        "updates",
        action,
        actor(headers),
        ip.get(),
        true,
        Some(detail),
    );
}

pub(super) async fn put_credentials(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
    UrlPath(source): UrlPath<String>,
    ApiJson(shared): ApiJson<serde_json::Value>,
) -> Result<StatusCode, ApiError> {
    require_admin(&ctx, &headers)?;
    let shared = crate::auth::saved::SharedAccount::parse(&source, shared)
        .ok_or_else(|| ApiError::invalid("取得元の接続の形が違います"))?;
    change(Arc::clone(&ctx), source.clone(), move |vault, _| {
        vault.replace(&shared)
    })
    .await?;
    if ctx.updates.get().is_some() {
        let source = source.clone();
        read(&ctx, move |updates| updates.renewed(&source)).await?;
    }
    note(&ctx, &headers, &ip, "取得元の接続を預かる", &source);
    Ok(StatusCode::NO_CONTENT)
}

pub(super) async fn delete_credentials(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
    UrlPath(source): UrlPath<String>,
) -> Result<StatusCode, ApiError> {
    require_admin(&ctx, &headers)?;
    change(Arc::clone(&ctx), source.clone(), |vault, source| {
        vault.clear(source)
    })
    .await?;
    note(&ctx, &headers, &ip, "取得元の接続を消す", &source);
    Ok(StatusCode::NO_CONTENT)
}

fn checked(plan: SourcePlan) -> Result<SourcePlan, ApiError> {
    plan.checked().map_err(|error| {
        log::warn!("定期の更新確認の設定を受け付けません: {error}");
        ApiError::invalid("確認の間隔か、1日の保存上限が範囲を外れています")
    })
}

fn scheduled(ctx: &Ctx) -> Result<Arc<ScheduledUpdates>, ApiError> {
    ctx.updates.get().cloned().ok_or_else(no_shelf)
}

fn no_shelf() -> ApiError {
    ApiError::new(
        StatusCode::CONFLICT,
        "no_shelf",
        "先にライブラリを同期してください",
    )
}

pub(super) async fn put_schedule(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
    ApiJson(request): ApiJson<UpdateSettings>,
) -> Result<StatusCode, ApiError> {
    require_admin(&ctx, &headers)?;
    let at = parse_time(&request.time)
        .ok_or_else(|| ApiError::invalid("時刻は 03:00 の形で書いてください"))?;
    let next = Schedule {
        enabled: request.enabled,
        at,
        pixiv: checked(request.pixiv)?,
        fanbox: checked(request.fanbox)?,
    };
    let updates = scheduled(&ctx)?;
    let paths = ctx.paths.get().cloned().ok_or_else(ApiError::internal)?;
    tokio::task::spawn_blocking(move || updates.set_schedule(&paths, next))
        .await
        .map_err(|_| ApiError::internal())?
        .map_err(|error| {
            log::error!("定期の更新確認の設定を書けません: {error}");
            ApiError::internal()
        })?;
    let detail = next.summary();
    note(&ctx, &headers, &ip, "自動保存の設定", &detail);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RunRequest {
    /// 確かめる取得元。無ければ預かっている全部。
    source: Option<String>,
}

/// 予定を待たずに、監視している作者とシリーズの新作を確かめる。
pub(super) async fn run(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
    ApiJson(request): ApiJson<RunRequest>,
) -> Result<StatusCode, ApiError> {
    require_admin(&ctx, &headers)?;
    if let Some(source) = &request.source {
        if !SOURCES.contains(&source.as_str()) {
            return Err(ApiError::not_found());
        }
    }
    let detail = request.source.clone();
    read(&ctx, move |updates| {
        updates.ask(true, request.source.into_iter().collect())
    })
    .await?;
    note(
        &ctx,
        &headers,
        &ip,
        "新作の確認を始める",
        detail.as_deref().unwrap_or("すべて"),
    );
    Ok(StatusCode::ACCEPTED)
}

/// 待っている確認と、動いている確認を中止する。予定は変えない。
pub(super) async fn cancel(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
) -> Result<StatusCode, ApiError> {
    require_admin(&ctx, &headers)?;
    scheduled(&ctx)?.cancel();
    note(&ctx, &headers, &ip, "自動保存の中止", "すべて");
    Ok(StatusCode::ACCEPTED)
}

async fn read<T: Send + 'static>(
    ctx: &Ctx,
    work: impl FnOnce(&ScheduledUpdates) -> Result<T, String> + Send + 'static,
) -> Result<T, ApiError> {
    let updates = scheduled(ctx)?;
    tokio::task::spawn_blocking(move || work(&updates))
        .await
        .map_err(|_| ApiError::internal())?
        .map_err(|error| {
            log::error!("更新確認の控えを扱えません: {error}");
            ApiError::internal()
        })
}

/// 控えてある確認。新しい順。
pub(super) async fn checks(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
) -> Result<Json<Vec<CheckState>>, ApiError> {
    require_admin(&ctx, &headers)?;
    read(&ctx, ScheduledUpdates::checks).await.map(Json)
}

/// 一回の確認で保存した作品。
pub(super) async fn check_works(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
    UrlPath(id): UrlPath<String>,
) -> Result<Json<Vec<SavedWork>>, ApiError> {
    require_admin(&ctx, &headers)?;
    read(&ctx, move |updates| updates.check_works(&id))
        .await?
        .map(Json)
        .ok_or_else(ApiError::not_found)
}

async fn on_shelf<T: Send + 'static>(
    ctx: &Ctx,
    work: impl FnOnce(&Shelf) -> Result<T, String> + Send + 'static,
) -> Result<T, ApiError> {
    let shelf = ctx.reader_shelf.get().cloned().ok_or_else(no_shelf)?;
    tokio::task::spawn_blocking(move || work(&shelf))
        .await
        .map_err(|_| ApiError::internal())?
        .map_err(|error| {
            log::error!("監視の一覧を扱えません: {error}");
            ApiError::internal()
        })
}

/// 監視している作者とシリーズ。まだ棚を受け取っていなければ空。
pub(super) async fn watches(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
) -> Result<Json<Vec<AdminWatch>>, ApiError> {
    require_admin(&ctx, &headers)?;
    if ctx.reader_shelf.get().is_none() {
        return Ok(Json(Vec::new()));
    }
    on_shelf(&ctx, Shelf::admin_watches).await.map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct WatchRequest {
    kind: String,
    source: String,
    source_key: String,
    watching: bool,
}

/// 並んでいる相手の監視を入切する。相手を足すのは、作品を見られるアプリの仕事。
pub(super) async fn switch_watch(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
    ApiJson(request): ApiJson<WatchRequest>,
) -> Result<StatusCode, ApiError> {
    require_admin(&ctx, &headers)?;
    let watching = request.watching;
    let name = on_shelf(&ctx, move |shelf| {
        shelf.switch_watch(
            &request.kind,
            &request.source,
            &request.source_key,
            watching,
        )
    })
    .await?
    .ok_or_else(ApiError::not_found)?;
    let state = if watching { "オン" } else { "オフ" };
    note(
        &ctx,
        &headers,
        &ip,
        "更新監視の変更",
        &format!("{name}・{state}"),
    );
    Ok(StatusCode::NO_CONTENT)
}

async fn on_desk<T: Send + 'static>(
    ctx: &Ctx,
    work: impl FnOnce(&SaveDesk) -> Result<T, String> + Send + 'static,
) -> Result<T, ApiError> {
    let desk = ctx
        .reader_shelf
        .get()
        .and_then(|shelf| shelf.save_desk())
        .ok_or_else(no_shelf)?;
    tokio::task::spawn_blocking(move || work(&desk))
        .await
        .map_err(|_| ApiError::internal())?
        .map_err(|error| {
            log::error!("保存の依頼を扱えません: {error}");
            ApiError::internal()
        })
}

/// 携帯から頼まれた保存。まだ棚を受け取っていなければ空。
pub(super) async fn saves(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
) -> Result<Json<Vec<AdminSave>>, ApiError> {
    require_admin(&ctx, &headers)?;
    if ctx.reader_shelf.get().is_none() {
        return Ok(Json(Vec::new()));
    }
    on_desk(&ctx, SaveDesk::list_all).await.map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SaveKey {
    device: String,
    request_id: String,
}

/// 失敗した依頼をもう一度試す。
pub(super) async fn retry_save(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
    ApiJson(key): ApiJson<SaveKey>,
) -> Result<StatusCode, ApiError> {
    require_admin(&ctx, &headers)?;
    let again = on_desk(&ctx, move |desk| desk.retry(&key.device, &key.request_id)).await?;
    if !again {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "conflict",
            "もう一度試せません。端末の「保存」の許可がオフか、すでに始まっています",
        ));
    }
    note(&ctx, &headers, &ip, "頼まれた保存の再試行", "1 作品");
    Ok(StatusCode::NO_CONTENT)
}

/// 待っている依頼を取り消す。保存している最中の分は残る。
pub(super) async fn withdraw_save(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
    ApiJson(key): ApiJson<SaveKey>,
) -> Result<StatusCode, ApiError> {
    require_admin(&ctx, &headers)?;
    on_desk(&ctx, move |desk| {
        desk.withdraw(&key.device, &[key.request_id])
    })
    .await?;
    note(&ctx, &headers, &ip, "頼まれた保存の取り消し", "1 作品");
    Ok(StatusCode::NO_CONTENT)
}
