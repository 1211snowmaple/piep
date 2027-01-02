//! 管理の口：外への通知の送り先の一覧・追加・変更・削除と、試し送信（単独サーバーだけ）。
//!
//! 送り先の URL には鍵が入りうる。受け取るだけで、応答にも記録にも出さない。

use super::admin_web::{actor, refused, require_recent, ClientIp};
use super::{require_admin, AdminHeaders, ApiError, ApiJson, Ctx};
use crate::server::standalone::{Notifier, NotifyChange, NotifyTarget};
use axum::extract::{Path as UrlPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use std::sync::Arc;
use uuid::Uuid;

fn notifier(ctx: &Ctx) -> Result<Arc<Notifier>, ApiError> {
    ctx.notifier.get().cloned().ok_or_else(ApiError::not_found)
}

fn target(id: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(id).map_err(|_| ApiError::not_found())
}

pub(super) async fn list(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
) -> Result<Json<Vec<NotifyTarget>>, ApiError> {
    require_admin(&ctx, &headers)?;
    Ok(Json(notifier(&ctx)?.list()))
}

async fn edit(
    ctx: Ctx,
    ip: ClientIp,
    headers: AdminHeaders,
    action: &str,
    id: Option<Uuid>,
    next: Option<NotifyChange>,
) -> Result<Response, ApiError> {
    require_recent(&ctx, &headers)?;
    let notifier = notifier(&ctx)?;
    let edited = Arc::clone(&ctx);
    let changed = tokio::task::spawn_blocking(move || {
        let paths = edited.paths.get().ok_or_else(ApiError::not_found)?;
        Ok::<_, ApiError>(notifier.edit(paths, id, next.as_ref()))
    })
    .await
    .map_err(|_| ApiError::internal())??;
    let host = match changed {
        Ok(host) => host.ok_or_else(ApiError::not_found)?,
        Err(message) => return Ok(refused(message)),
    };
    ctx.store.audit(
        "system",
        action,
        actor(&headers),
        ip.get(),
        true,
        Some(&host),
    );
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub(super) async fn add(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
    ApiJson(next): ApiJson<NotifyChange>,
) -> Result<Response, ApiError> {
    edit(ctx, ip, headers, "通知の送り先の追加", None, Some(next)).await
}

pub(super) async fn change(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
    UrlPath(id): UrlPath<String>,
    ApiJson(next): ApiJson<NotifyChange>,
) -> Result<Response, ApiError> {
    let id = target(&id)?;
    edit(ctx, ip, headers, "通知の送り先の変更", Some(id), Some(next)).await
}

pub(super) async fn remove(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
    UrlPath(id): UrlPath<String>,
) -> Result<Response, ApiError> {
    let id = target(&id)?;
    edit(ctx, ip, headers, "通知の送り先の削除", Some(id), None).await
}

/// 試しの知らせを一度だけ送り、届いたかを返す。
pub(super) async fn test(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
    UrlPath(id): UrlPath<String>,
) -> Result<StatusCode, ApiError> {
    require_admin(&ctx, &headers)?;
    let sent = notifier(&ctx)?.test(target(&id)?).await;
    match sent.ok_or_else(ApiError::not_found)? {
        Ok(()) => Ok(StatusCode::NO_CONTENT),
        Err(error) => {
            log::warn!("試しの通知を送れません: {error}");
            Err(ApiError::new(
                StatusCode::BAD_GATEWAY,
                "notify_failed",
                "通知を送れませんでした。URL と、送り先が動いているかを確かめてください",
            ))
        }
    }
}
