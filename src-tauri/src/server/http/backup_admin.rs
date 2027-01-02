//! 管理の口：配信中のライブラリのバックアップの設定、中止、一覧、削除、保存先。

use super::admin_web::{actor, require_recent, ClientIp};
use super::{backups, require_admin, AdminHeaders, ApiError, ApiJson, Ctx};
use crate::server::standalone::{BackupList, BackupSettings, Backups, Removal};
use axum::extract::{Path as UrlPath, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::Arc;

/// 毎日のバックアップの入切・時刻・残す数を変える。後で動かすコマンドには触れない。
pub(super) async fn put_settings(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
    ApiJson(request): ApiJson<BackupSettings>,
) -> Result<StatusCode, ApiError> {
    require_admin(&ctx, &headers)?;
    let backups = Arc::clone(backups(&ctx)?);
    let detail = format!(
        "{}・{}・日ごと {}・週ごと {}",
        if request.enabled { "オン" } else { "オフ" },
        request.time,
        request.keep,
        request.weekly
    );
    let changed = tokio::task::spawn_blocking(move || backups.set_settings(&request))
        .await
        .map_err(|_| ApiError::internal())?
        .map_err(|error| {
            log::error!("バックアップの設定を書けません: {error}");
            ApiError::internal()
        })?;
    if !changed {
        return Err(ApiError::invalid(
            "時刻は 04:00 の形、残す数は日ごとに 1〜30、週ごとに 0〜52 にしてください",
        ));
    }
    ctx.store.audit(
        "system",
        "毎日のバックアップの設定",
        actor(&headers),
        ip.get(),
        true,
        Some(&detail),
    );
    Ok(StatusCode::NO_CONTENT)
}

async fn work<T: Send + 'static>(
    ctx: &Ctx,
    task: impl FnOnce(&Backups) -> Result<T, String> + Send + 'static,
) -> Result<T, ApiError> {
    let backups = Arc::clone(backups(ctx)?);
    tokio::task::spawn_blocking(move || task(&backups))
        .await
        .map_err(|_| ApiError::internal())?
        .map_err(|error| {
            log::error!("バックアップを扱えません: {error}");
            ApiError::internal()
        })
}

pub(super) async fn list(
    State(ctx): State<Ctx>,
    headers: AdminHeaders,
) -> Result<Json<BackupList>, ApiError> {
    require_admin(&ctx, &headers)?;
    work(&ctx, Backups::list).await.map(Json)
}

fn note(ctx: &Ctx, headers: &AdminHeaders, ip: &ClientIp, action: &str, detail: &str) {
    ctx.store.audit(
        "system",
        action,
        actor(headers),
        ip.get(),
        true,
        Some(detail),
    );
}

/// 作っている分を中止する。予定は変えない。終わった後に届いたら、何も止めない。
pub(super) async fn cancel(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
) -> Result<StatusCode, ApiError> {
    require_admin(&ctx, &headers)?;
    if backups(&ctx)?.cancel() {
        note(&ctx, &headers, &ip, "バックアップの中止", "動いていた分");
    }
    Ok(StatusCode::ACCEPTED)
}

pub(super) async fn remove(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
    UrlPath(name): UrlPath<String>,
) -> Result<StatusCode, ApiError> {
    require_recent(&ctx, &headers)?;
    let wanted = name.clone();
    match work(&ctx, move |backups| backups.remove(&wanted)).await? {
        Removal::Removed => {
            note(&ctx, &headers, &ip, "バックアップの削除", &name);
            Ok(StatusCode::NO_CONTENT)
        }
        Removal::Busy => Err(ApiError::new(
            StatusCode::CONFLICT,
            "backup_running",
            "バックアップを作り終えてから、もう一度削除してください",
        )),
        Removal::Missing => Err(ApiError::not_found()),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct FolderRequest {
    /// 無ければ、決めなかったときの場所に戻す。
    folder: Option<PathBuf>,
}

pub(super) async fn put_folder(
    State(ctx): State<Ctx>,
    Extension(ip): Extension<ClientIp>,
    headers: AdminHeaders,
    ApiJson(request): ApiJson<FolderRequest>,
) -> Result<StatusCode, ApiError> {
    require_recent(&ctx, &headers)?;
    let detail = request.folder.as_ref().map_or_else(
        || "はじめの場所".into(),
        |folder| folder.to_string_lossy().into_owned(),
    );
    let refused = work(&ctx, move |backups| {
        backups.set_folder(request.folder.as_deref())
    })
    .await?;
    if let Some(reason) = refused {
        return Err(ApiError::invalid(reason));
    }
    note(&ctx, &headers, &ip, "バックアップの保存先の変更", &detail);
    Ok(StatusCode::NO_CONTENT)
}
