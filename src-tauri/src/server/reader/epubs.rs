//! 携帯から EPUB の書き出しを頼み、出来た本を受け取る口。

use super::{
    check_write_scope, internal, invalid, library_error, not_found, read_permit, request_id_reused,
    ApiError, Context, ErrorCode, Principal,
};
use crate::library::protocol::Id;
use crate::server::epub_desk::{EpubDesk, Ordered};
use axum::{
    body::Body,
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use piep_mobile_api::{MobileEpub, MobileEpubOrder, EPUB_TEMPLATES};
use std::sync::Arc;
use tokio::io::AsyncReadExt;

const FILE_CHUNK: usize = 64 * 1024;

type PathResult<T> = Result<Path<T>, axum::extract::rejection::PathRejection>;

fn desk(ctx: &Context, library: Id) -> Result<Arc<EpubDesk>, ApiError> {
    if library != ctx.library_id {
        return Err(not_found());
    }
    ctx.epubs.get().cloned().ok_or_else(not_found)
}

async fn run<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| internal())?
        .map_err(|error| {
            log::error!("EPUBの控えを読み書きできません: {error}");
            internal()
        })
}

pub(super) async fn list(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: PathResult<Id>,
) -> Result<Json<Vec<MobileEpub>>, ApiError> {
    let Path(library) = path.map_err(|_| invalid())?;
    let desk = desk(&ctx, library)?;
    run(move || desk.list(&principal.device)).await.map(Json)
}

pub(super) async fn post(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: PathResult<Id>,
    headers: HeaderMap,
    body: Result<Json<MobileEpubOrder>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<MobileEpub>, ApiError> {
    let Path(library) = path.map_err(|_| invalid())?;
    let desk = desk(&ctx, library)?;
    let Json(order) = body.map_err(|_| invalid())?;
    check_write_scope(&headers, &principal, &ctx)?;
    let request = uuid::Uuid::parse_str(&order.request_id)
        .ok()
        .filter(|id| !id.is_nil())
        .ok_or_else(invalid)?;
    let target = order.target_id.parse().map_err(|_| invalid())?;
    if !matches!(order.kind.as_str(), "work" | "collection")
        || !EPUB_TEMPLATES.contains(&order.template.as_str())
        || !matches!(
            order.writing_mode.as_deref(),
            None | Some("vertical" | "horizontal")
        )
    {
        return Err(invalid());
    }
    let permit = read_permit(&ctx, &principal.device).await?;
    let ordered = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        // 棚に無い物は、待たせずにここで断る。
        let title = if order.kind == "work" {
            ctx.library.work_card(target).map(|card| card.title)
        } else {
            ctx.library
                .collection_detail(target)
                .map(|detail| detail.summary.name)
        }
        .map_err(library_error)?;
        desk.order(&principal.device, request, &order, &title)
            .map_err(|error| {
                log::error!("EPUBの依頼を控えられません: {error}");
                internal()
            })
    })
    .await
    .map_err(|_| internal())??;
    match ordered {
        Ordered::Book(book) => Ok(Json(*book)),
        Ordered::Reused => Err(request_id_reused()),
        Ordered::TooMany => Err(ApiError(StatusCode::CONFLICT, ErrorCode::TooManyEpubs)),
    }
}

#[derive(serde::Deserialize)]
pub(super) struct BookLocation {
    library: Id,
    book: uuid::Uuid,
}

/// 中止と片付け。残りの一覧を返す。
pub(super) async fn remove(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: PathResult<BookLocation>,
    headers: HeaderMap,
) -> Result<Json<Vec<MobileEpub>>, ApiError> {
    let Path(location) = path.map_err(|_| invalid())?;
    let desk = desk(&ctx, location.library)?;
    check_write_scope(&headers, &principal, &ctx)?;
    run(move || {
        desk.remove(&principal.device, &location.book.to_string())?;
        desk.list(&principal.device)
    })
    .await
    .map(Json)
}

pub(super) async fn file(
    State(ctx): State<Arc<Context>>,
    Extension(principal): Extension<Principal>,
    path: PathResult<BookLocation>,
) -> Result<Response, ApiError> {
    let Path(location) = path.map_err(|_| invalid())?;
    let desk = desk(&ctx, location.library)?;
    let path = run(move || desk.file(&principal.device, &location.book.to_string()))
        .await?
        .ok_or_else(not_found)?;
    let file = tokio::fs::File::open(path).await.map_err(|_| not_found())?;
    let size = file.metadata().await.map_err(|_| internal())?.len();
    let stream = futures_util::stream::try_unfold(file, |mut file| async move {
        let mut bytes = vec![0; FILE_CHUNK];
        let read = file.read(&mut bytes).await?;
        bytes.truncate(read);
        Ok::<_, std::io::Error>((read > 0).then_some((bytes, file)))
    });
    Ok((
        [
            (header::CONTENT_TYPE, "application/epub+zip".to_string()),
            (header::CONTENT_LENGTH, size.to_string()),
            (header::CACHE_CONTROL, "no-store".to_string()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
        ],
        Body::from_stream(stream),
    )
        .into_response())
}
