//! 管理の口：定期の更新確認に使う、取得元の接続を預かる・消す（単独サーバーだけ）。
//!
//! 預かった鍵は応答・記録・誤りの文に出さない。様子は `/api/admin/status` の `updates` に載る。

use super::admin_web::{actor, ClientIp};
use super::{require_admin, AdminHeaders, ApiError, ApiJson, Ctx};
use crate::auth::saved::{Vault, SOURCES};
use crate::server::standalone::{parse_time, Schedule};
use axum::extract::{Path as UrlPath, State};
use axum::http::StatusCode;
use axum::Extension;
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ScheduleRequest {
    enabled: bool,
    time: String,
}

pub(super) async fn put_schedule(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
    ApiJson(request): ApiJson<ScheduleRequest>,
) -> Result<StatusCode, ApiError> {
    require_admin(&ctx, &headers)?;
    let at = parse_time(&request.time)
        .ok_or_else(|| ApiError::invalid("時刻は 03:00 の形で書いてください"))?;
    let (Some(updates), Some(paths)) = (ctx.updates.get().cloned(), ctx.paths.get().cloned())
    else {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "no_shelf",
            "先にライブラリを送ってください",
        ));
    };
    let enabled = request.enabled;
    tokio::task::spawn_blocking(move || updates.set_schedule(&paths, Schedule { enabled, at }))
        .await
        .map_err(|_| ApiError::internal())?
        .map_err(|error| {
            log::error!("定期の更新確認の設定を書けません: {error}");
            ApiError::internal()
        })?;
    let detail = format!("{}・{}", if enabled { "入" } else { "切" }, request.time);
    note(&ctx, &headers, &ip, "定期の更新確認の設定", &detail);
    Ok(StatusCode::NO_CONTENT)
}
