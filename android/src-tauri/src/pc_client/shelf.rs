//! 棚の接続情報と読書用の応答を、登録した端末の認証で受け取る。
use super::{
    ASSET_TIMEOUT, ClientError, PROBE_TIMEOUT, PcClientState, PcSearchCriteria, PcWorkScope,
    REQUEST_TIMEOUT, SavedConnection, bounded_response_bytes, check_response,
};
use piep_library_protocol::{
    Id, LibraryIdentity, MAX_IDENTITY_BYTES, MAX_MANIFEST_BYTES, ReaderBundle, ResourceReference,
    ResourceScope, WorkReadingView,
};
use piep_mobile_api::{
    MobileCollection, MobileCollectionDetail, MobileCollectionPage, MobileEntityDetail,
    MobileEntityFilter, MobileEntityPage, MobileEntitySeriesPage, MobileFavorite,
    MobileFavoriteUpdate, MobileNextReads, MobileReadingOrder, MobileRevision,
    MobileSearchSuggestions, MobileWork, MobileWorkDetail, MobileWorkPage, MutationConflict,
    ReaderError, ReaderErrorCode as ErrorCode,
};
use piep_storage::Fingerprint;
use reqwest::{Response, StatusCode, header::HeaderMap};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::State;

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShelfScope {
    library_id: Id,
    subject_id: Id,
    sync_epoch: Id,
    connection_generation: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfStatus {
    scope: ShelfScope,
    reader_bundle: bool,
    mutations: bool,
}

fn header_is(headers: &HeaderMap, name: &str, expected: &str) -> bool {
    let values = headers.get_all(name);
    let mut values = values.iter();
    values.next().is_some_and(|value| value == expected) && values.next().is_none()
}

impl ShelfScope {
    pub(super) fn library_id(&self) -> Id {
        self.library_id
    }

    pub(super) fn subject_id(&self) -> Id {
        self.subject_id
    }

    pub(super) fn sync_epoch(&self) -> Id {
        self.sync_epoch
    }

    /// 同じ接続の同じ棚・利用者か。
    fn same_as(&self, other: &Self) -> bool {
        self.library_id == other.library_id
            && self.subject_id == other.subject_id
            && self.sync_epoch == other.sync_epoch
            && self.connection_generation == other.connection_generation
    }

    pub(super) fn connection_generation(&self) -> u64 {
        self.connection_generation
    }

    #[cfg(test)]
    pub(super) fn for_tests(
        library_id: Id,
        subject_id: Id,
        sync_epoch: Id,
        connection_generation: u64,
    ) -> Self {
        Self {
            library_id,
            subject_id,
            sync_epoch,
            connection_generation,
        }
    }

    pub(super) fn matches(&self, headers: &HeaderMap) -> bool {
        header_is(
            headers,
            "x-piep-library-id",
            &self.library_id.get().to_string(),
        ) && header_is(
            headers,
            "x-piep-subject-id",
            &self.subject_id.get().to_string(),
        ) && header_is(
            headers,
            "x-piep-sync-epoch",
            &self.sync_epoch.get().to_string(),
        )
    }
}

impl ShelfStatus {
    pub(super) fn scope(&self) -> ShelfScope {
        self.scope
    }
}

impl PcClientState {
    /// 棚の照合から端末への記録の確定まで、登録変更と棚の確認結果の更新を待たせる。
    pub(super) fn with_shelf_scope<T>(
        &self,
        scope: ShelfScope,
        action: impl FnOnce() -> Result<T, ClientError>,
    ) -> Result<T, ClientError> {
        self.with_connection(scope.connection_generation, || {
            let current = self
                .shelf_scope
                .lock()
                .map_err(|_| ClientError::storage())?;
            if !current
                .as_ref()
                .is_some_and(|current| scope.same_as(current))
            {
                return Err(library_changed());
            }
            action()
        })
    }
}

async fn get(
    client: &reqwest::Client,
    saved: &SavedConnection,
    endpoint: &str,
    timeout: Duration,
) -> Result<Response, ClientError> {
    client
        .get(format!("{}{endpoint}", saved.url))
        .bearer_auth(&saved.token)
        .timeout(timeout)
        .send()
        .await
        .map_err(|error| ClientError::from_send(&error, saved.pinned()))
}

async fn parse_identity(
    response: Response,
    connection_generation: u64,
) -> Result<ShelfStatus, ClientError> {
    let response = check_response(response)?;
    let headers = response.headers().clone();
    let bytes = bounded_response_bytes(response, MAX_IDENTITY_BYTES).await?;
    let identity = LibraryIdentity::parse(&bytes).map_err(|_| ClientError::protocol())?;
    let scope = ShelfScope {
        library_id: identity.library_id,
        subject_id: identity.subject_id,
        sync_epoch: identity.sync_epoch,
        connection_generation,
    };
    if !scope.matches(&headers) {
        return Err(ClientError::protocol());
    }
    Ok(ShelfStatus {
        scope,
        reader_bundle: identity.capabilities.reader_bundle,
        mutations: identity.capabilities.mutations,
    })
}

/// 書く前に、今の接続先が同じ棚への書き込みに対応しているか確かめる。
pub(super) async fn supports_mutations(
    state: &PcClientState,
    client: &reqwest::Client,
    saved: &SavedConnection,
    scope: ShelfScope,
) -> Result<bool, ClientError> {
    let response = check_scope(
        get(client, saved, "/api/identity", PROBE_TIMEOUT).await?,
        scope,
    )?;
    let status = parse_identity(response, scope.connection_generation).await?;
    state.with_connection(scope.connection_generation, || Ok(status.mutations))
}

pub(super) async fn discover(
    client: &reqwest::Client,
    saved: &SavedConnection,
    generation: u64,
) -> Option<ShelfStatus> {
    let response = get(client, saved, "/api/identity", PROBE_TIMEOUT)
        .await
        .ok()?;
    parse_identity(response, generation).await.ok()
}

pub(super) fn library_changed() -> ClientError {
    ClientError {
        code: "library_changed",
        message: "接続先のライブラリが変わりました。一覧を開き直してください",
    }
}

pub(super) fn check_scope(response: Response, scope: ShelfScope) -> Result<Response, ClientError> {
    if response.status() == StatusCode::CONFLICT {
        return Err(library_changed());
    }
    // 401 は端末登録の解除と、棚だけの許可不足の両方を含む。
    if response.status() == StatusCode::UNAUTHORIZED {
        return Err(ClientError {
            code: "library_unavailable",
            message: "この端末にはライブラリを読む許可がありません",
        });
    }
    let response = check_response(response)?;
    if !scope.matches(response.headers()) {
        return Err(library_changed());
    }
    Ok(response)
}

async fn read<T>(
    state: &PcClientState,
    scope: ShelfScope,
    endpoint: &str,
    parse: impl FnOnce(&[u8]) -> Result<T, ClientError>,
) -> Result<T, ClientError> {
    read_bounded(
        state,
        scope,
        endpoint,
        MAX_MANIFEST_BYTES,
        REQUEST_TIMEOUT,
        parse,
    )
    .await
}

async fn read_bounded<T>(
    state: &PcClientState,
    scope: ShelfScope,
    endpoint: &str,
    maximum: usize,
    timeout: Duration,
    parse: impl FnOnce(&[u8]) -> Result<T, ClientError>,
) -> Result<T, ClientError> {
    let (generation, saved) = state.connection_snapshot()?;
    if generation != scope.connection_generation {
        return Err(library_changed());
    }
    let saved = saved.ok_or_else(ClientError::invalid_pairing)?;
    let client = state.client(&saved)?;
    let response = get(&client, &saved, endpoint, timeout).await?;
    let bytes = bounded_response_bytes(check_scope(response, scope)?, maximum).await?;
    let result = parse(&bytes)?;
    state.with_connection(generation, || Ok(result))
}

/// 本文つきで問い合わせる（一覧の条件は長いので GET の query に載せない）。
async fn post_bounded<T>(
    state: &PcClientState,
    scope: ShelfScope,
    endpoint: &str,
    body: &impl serde::Serialize,
    parse: impl FnOnce(&[u8]) -> Result<T, ClientError>,
) -> Result<T, ClientError> {
    let (generation, saved) = state.connection_snapshot()?;
    if generation != scope.connection_generation {
        return Err(library_changed());
    }
    let saved = saved.ok_or_else(ClientError::invalid_pairing)?;
    let client = state.client(&saved)?;
    let response = client
        .post(format!("{}{endpoint}", saved.url))
        .bearer_auth(&saved.token)
        .timeout(REQUEST_TIMEOUT)
        .json(body)
        .send()
        .await
        .map_err(|error| ClientError::from_send(&error, saved.pinned()))?;
    let response = check_search_response(response, scope).await?;
    let bytes = bounded_response_bytes(response, MAX_MANIFEST_BYTES).await?;
    let result = parse(&bytes)?;
    state.with_connection(generation, || Ok(result))
}

async fn check_search_response(
    response: Response,
    scope: ShelfScope,
) -> Result<Response, ClientError> {
    if response.status() == StatusCode::SERVICE_UNAVAILABLE {
        if scope.matches(response.headers())
            && response_code(response).await == Some(ErrorCode::SearchIndexing)
        {
            return Err(ClientError {
                code: "search_indexing",
                message: "サーバーは本文の検索の準備中です。しばらくしてからもう一度検索してください",
            });
        }
        return Err(ClientError::not_ready());
    }
    check_scope(response, scope)
}

pub(super) async fn response_code(response: Response) -> Option<ErrorCode> {
    let bytes = bounded_response_bytes(response, MAX_IDENTITY_BYTES)
        .await
        .ok()?;
    let error: ReaderError = serde_json::from_slice(&bytes).ok()?;
    Some(error.code)
}

/// 十進の数字だけ（符号・空白・先頭の 0 の重ねを受け付けない）。
pub(super) fn canonical_generation(value: &str) -> bool {
    value
        .parse::<u64>()
        .is_ok_and(|parsed| parsed <= i64::MAX as u64 && parsed.to_string() == value)
}

/// お気に入りを付け外しした結果。`conflict` は別の端末やデスクトップで先に変わっていたとき
/// （値は今のもの。端末の時刻で勝者を決めない）。
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShelfFavorite {
    favorite: bool,
    generation: String,
    conflict: bool,
}

fn favorite_missing() -> ClientError {
    ClientError {
        code: "favorite_missing",
        message: "この作品はライブラリから外されました。一覧を開き直してください",
    }
}

fn parse_favorite(bytes: &[u8], conflict: bool) -> Result<ShelfFavorite, ClientError> {
    let current = if conflict {
        let body: MutationConflict<MobileFavorite> =
            serde_json::from_slice(bytes).map_err(|_| ClientError::protocol())?;
        if body.code != ErrorCode::FavoriteConflict {
            return Err(ClientError::protocol());
        }
        body.current
    } else {
        serde_json::from_slice::<MobileFavorite>(bytes).map_err(|_| ClientError::protocol())?
    };
    if !canonical_generation(&current.generation) {
        return Err(ClientError::protocol());
    }
    Ok(ShelfFavorite {
        favorite: current.favorite,
        generation: current.generation,
        conflict,
    })
}

/// 棚の作品のお気に入りを付け外しする。`request` は画面が一度の操作ごとに作る UUID で、
/// 送り直しても一度だけ効く。`expected` は画面が知っている更新世代。
#[tauri::command]
pub async fn pc_set_favorite(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    work: Id,
    request: Id,
    expected: String,
    favorite: bool,
) -> Result<ShelfFavorite, ClientError> {
    if !canonical_generation(&expected) {
        return Err(ClientError::remote());
    }
    let (generation, saved) = state.connection_snapshot()?;
    if generation != library.connection_generation {
        return Err(library_changed());
    }
    let saved = saved.ok_or_else(ClientError::invalid_pairing)?;
    let client = state.client(&saved)?;
    if !supports_mutations(&state, &client, &saved, library).await? {
        return Err(ClientError {
            code: "mutations_unavailable",
            message: "接続先のライブラリは書き込みに対応していません",
        });
    }
    let body = MobileFavoriteUpdate {
        request_id: request.get().to_string(),
        expected,
        favorite,
    };
    let response = favorite_request(&client, &saved, library, work, &body)
        .send()
        .await
        .map_err(|error| ClientError::from_send(&error, saved.pinned()))?;
    let result = favorite_response(response, library).await?;
    state.with_connection(generation, || Ok(result))
}

fn favorite_request(
    client: &reqwest::Client,
    saved: &SavedConnection,
    library: ShelfScope,
    work: Id,
    body: &MobileFavoriteUpdate,
) -> reqwest::RequestBuilder {
    client
        .put(format!(
            "{}/api/libraries/{}/works/{}/favorite",
            saved.url,
            library.library_id.get(),
            work.get()
        ))
        .bearer_auth(&saved.token)
        .header("x-piep-subject-id", library.subject_id().get().to_string())
        .header("x-piep-sync-epoch", library.sync_epoch().get().to_string())
        .timeout(REQUEST_TIMEOUT)
        .json(body)
}

async fn favorite_response(
    response: Response,
    scope: ShelfScope,
) -> Result<ShelfFavorite, ClientError> {
    match response.status() {
        // 同じ棚・利用者・同期世代の応答で、本文が favorite_conflict なら今の値を使う。
        StatusCode::CONFLICT if scope.matches(response.headers()) => {
            let bytes = bounded_response_bytes(response, MAX_IDENTITY_BYTES).await?;
            parse_favorite(&bytes, true).map_err(|_| library_changed())
        }
        StatusCode::NOT_FOUND if scope.matches(response.headers()) => {
            if response_code(response).await == Some(ErrorCode::ResourceUnavailable) {
                Err(favorite_missing())
            } else {
                Err(ClientError::remote())
            }
        }
        _ => {
            let bytes =
                bounded_response_bytes(check_scope(response, scope)?, MAX_IDENTITY_BYTES).await?;
            parse_favorite(&bytes, false)
        }
    }
}

/// 一件が棚の作品として読めるか（UUID と取得元の鍵）。
fn valid_shelf_work(work: &MobileWork) -> bool {
    uuid::Uuid::parse_str(&work.id).is_ok()
        && uuid::Uuid::parse_str(&work.snapshot_id).is_ok()
        && !work.source.is_empty()
        && work.source.len() <= 128
        && !work.source_id.is_empty()
        && work.source_id.len() <= 4096
}

/// 作品の一覧を棚から引く。条件はデスクトップの検索と同じ形に組んで送る（検査も同じ）。
#[tauri::command]
pub async fn pc_search(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    criteria: PcSearchCriteria,
    cursor: Option<String>,
    offset: Option<i64>,
    scope: Option<PcWorkScope>,
    limit: Option<i64>,
) -> Result<MobileWorkPage, ClientError> {
    let payload = super::search_request(&criteria, cursor, offset, scope, limit)?;
    let endpoint = format!("/api/libraries/{}/works/search", library.library_id.get());
    post_bounded(&state, library, &endpoint, &payload, |bytes| {
        let page: MobileWorkPage =
            serde_json::from_slice(bytes).map_err(|_| ClientError::protocol())?;
        if page.items.len() > piep_mobile_api::MAX_SEARCH_LIMIT as usize
            || !page.items.iter().all(valid_shelf_work)
            || page
                .next_cursor
                .as_ref()
                .is_some_and(|cursor| cursor.is_empty() || cursor.len() > 4096)
        {
            return Err(ClientError::protocol());
        }
        Ok(page)
    })
    .await
}

/// 作品の画面（説明・作者とシリーズ・版）を棚から引く。
#[tauri::command]
pub async fn pc_work(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    work: Id,
) -> Result<MobileWorkDetail, ClientError> {
    work_detail(&state, library, work).await
}

/// 版の本文は一覧の答えより長い。読む本と同じくらいまで受ける。
const MAX_REVISION_BYTES: usize = 32 * 1024 * 1024;

/// 保存した一つの版の本文と作品情報を棚から引く。
#[tauri::command]
pub async fn pc_work_revision(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    work: Id,
    snapshot: Id,
) -> Result<MobileRevision, ClientError> {
    let endpoint = format!(
        "/api/libraries/{}/works/{}/revisions/{}",
        library.library_id.get(),
        work.get(),
        snapshot.get()
    );
    read_bounded(
        &state,
        library,
        &endpoint,
        MAX_REVISION_BYTES,
        ASSET_TIMEOUT,
        parse_json,
    )
    .await
}

/// 端末に覚える表紙は、本文や一覧が指す写しから引く。
pub(super) fn cover_endpoint(
    library: uuid::Uuid,
    work: uuid::Uuid,
    snapshot: uuid::Uuid,
    large: bool,
) -> String {
    let size = if large { "&size=large" } else { "" };
    format!("/api/libraries/{library}/works/{work}/cover?snapshot={snapshot}{size}")
}

pub(super) async fn work_detail(
    state: &PcClientState,
    library: ShelfScope,
    work: Id,
) -> Result<MobileWorkDetail, ClientError> {
    let endpoint = format!(
        "/api/libraries/{}/works/{}",
        library.library_id.get(),
        work.get()
    );
    read(state, library, &endpoint, |bytes| {
        let detail: MobileWorkDetail =
            serde_json::from_slice(bytes).map_err(|_| ClientError::protocol())?;
        if detail.work.id != work.get().to_string() || !valid_shelf_work(&detail.work) {
            return Err(ClientError::protocol());
        }
        Ok(detail)
    })
    .await
}

fn query(pairs: &[(&str, &str)]) -> String {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    for (name, value) in pairs {
        query.append_pair(name, value);
    }
    query.finish()
}

fn parse_json<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T, ClientError> {
    serde_json::from_slice(bytes).map_err(|_| ClientError::protocol())
}

/// コレクションの ID は棚の UUID。表紙の経路にも使うので、ほかの形は受け取らない。
fn valid_collections(items: &[MobileCollection]) -> bool {
    items.len() <= 10_000
        && items
            .iter()
            .all(|item| uuid::Uuid::parse_str(&item.id).is_ok() && item.cover_tiles.len() <= 4)
}

fn kind_path(kind: &str) -> Result<&'static str, ClientError> {
    match kind {
        "people" => Ok("people"),
        "series" => Ok("series"),
        _ => Err(ClientError::remote()),
    }
}

/// 候補の種類。押した先を決めるので、知らない種類は受け取らない。
const SUGGESTION_KINDS: [&str; 4] = ["author", "series", "title", "tag"];

fn valid_suggestions(found: &MobileSearchSuggestions) -> bool {
    found.items.len() <= 12
        && found.items.iter().all(|item| {
            SUGGESTION_KINDS.contains(&item.kind.as_str())
                && !item.label.is_empty()
                && item.label.len() <= 4096
                && item.value.len() <= 4096
                && item.source.as_deref().is_none_or(|s| !s.is_empty() && s.len() <= 128)
                && item.source_key.as_deref().is_none_or(|k| !k.is_empty() && k.len() <= 4096)
                // 題の候補は棚の作品の ID で開く。
                && (item.kind != "title"
                    || item
                        .source_key
                        .as_deref()
                        .is_some_and(|key| uuid::Uuid::parse_str(key).is_ok()))
        })
}

/// 検索欄の候補を棚から引く。
#[tauri::command]
pub async fn pc_suggest(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    text: String,
) -> Result<MobileSearchSuggestions, ClientError> {
    if text.chars().count() > 200 {
        return Err(ClientError::remote());
    }
    let endpoint = format!(
        "/api/libraries/{}/works/suggest?{}",
        library.library_id.get(),
        query(&[("text", text.trim()), ("limit", "8")])
    );
    read(&state, library, &endpoint, |bytes| {
        let found: MobileSearchSuggestions = parse_json(bytes)?;
        if !valid_suggestions(&found) {
            return Err(ClientError::protocol());
        }
        Ok(found)
    })
    .await
}

/// 作者・シリーズの一覧の並びと絞り込み。
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntityListView {
    sort: Option<String>,
    order: Option<String>,
    filter: Option<MobileEntityFilter>,
}

/// 作者・シリーズの一覧（ライブラリの「作者」「シリーズ」）を棚から引く。
#[tauri::command]
pub async fn pc_entities(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    kind: String,
    text: String,
    offset: i64,
    view: EntityListView,
) -> Result<MobileEntityPage, ClientError> {
    let EntityListView {
        sort,
        order,
        filter,
    } = view;
    let kind = kind_path(&kind)?;
    if text.chars().count() > 200
        || !(0..=1_000_000).contains(&offset)
        || !super::valid_entity_sort(sort.as_deref(), order.as_deref())
    {
        return Err(ClientError::remote());
    }
    let offset = offset.to_string();
    let mut pairs = vec![
        ("text", text.trim()),
        ("offset", offset.as_str()),
        ("limit", "30"),
    ];
    if let Some(sort) = sort.as_deref() {
        pairs.push(("sort", sort));
    }
    if let Some(order) = order.as_deref() {
        pairs.push(("order", order));
    }
    if let Some(filter) = filter {
        pairs.push((
            "filter",
            match filter {
                MobileEntityFilter::Watching => "watching",
                MobileEntityFilter::Pixiv => "pixiv",
                MobileEntityFilter::Fanbox => "fanbox",
                MobileEntityFilter::Ongoing => "ongoing",
                MobileEntityFilter::Concluded => "concluded",
            },
        ));
    }
    let endpoint = format!(
        "/api/libraries/{}/{kind}?{}",
        library.library_id.get(),
        query(&pairs)
    );
    read(&state, library, &endpoint, |bytes| {
        let page: MobileEntityPage = parse_json(bytes)?;
        if page.items.len() > 50 {
            return Err(ClientError::protocol());
        }
        Ok(page)
    })
    .await
}

/// 作者・シリーズの画面の頭（説明・リンク・タグ・コレクション）を棚から引く。
#[tauri::command]
pub async fn pc_entity_detail(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    kind: String,
    source: String,
    key: String,
) -> Result<MobileEntityDetail, ClientError> {
    let kind = kind_path(&kind)?;
    super::validate_entity_identity(&source, &key)?;
    let endpoint = format!(
        "/api/libraries/{}/{kind}/detail?{}",
        library.library_id.get(),
        query(&[("provider", &source), ("key", &key)])
    );
    read(&state, library, &endpoint, |bytes| {
        let detail: MobileEntityDetail = parse_json(bytes)?;
        if detail.source != source
            || detail.source_key != key
            || !valid_collections(&detail.collections)
        {
            return Err(ClientError::protocol());
        }
        Ok(detail)
    })
    .await
}

/// 作者の作品が属するシリーズの一ページを棚から引く。
#[tauri::command]
// 棚・作者の識別子と検索条件の IPC キーを保つ。
#[allow(clippy::too_many_arguments)]
pub async fn pc_entity_series(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    source: String,
    key: String,
    text: String,
    cursor: Option<String>,
    sort: Option<String>,
    order: Option<String>,
) -> Result<MobileEntitySeriesPage, ClientError> {
    super::validate_entity_identity(&source, &key)?;
    if text.chars().count() > 200
        || cursor.as_ref().is_some_and(|cursor| {
            cursor.is_empty() || cursor.len() > 7 || !cursor.bytes().all(|b| b.is_ascii_digit())
        })
        || !super::valid_entity_sort(sort.as_deref(), order.as_deref())
    {
        return Err(ClientError::remote());
    }
    let mut pairs = vec![
        ("provider", source.as_str()),
        ("key", key.as_str()),
        ("text", text.trim()),
        ("limit", "30"),
    ];
    for (name, value) in [("cursor", &cursor), ("sort", &sort), ("order", &order)] {
        if let Some(value) = value.as_deref() {
            pairs.push((name, value));
        }
    }
    let endpoint = format!(
        "/api/libraries/{}/people/series?{}",
        library.library_id.get(),
        query(&pairs)
    );
    read(&state, library, &endpoint, |bytes| {
        let page: MobileEntitySeriesPage = parse_json(bytes)?;
        if page.items.len() > 50
            || page
                .next_cursor
                .as_ref()
                .is_some_and(|cursor| cursor.is_empty() || cursor.len() > 7)
        {
            return Err(ClientError::protocol());
        }
        Ok(page)
    })
    .await
}

const MAX_COLLECTION_OFFSET: usize = 1_000_000;

fn collection_offset(cursor: Option<&str>) -> Result<usize, ClientError> {
    match cursor {
        None => Ok(0),
        Some(cursor) if cursor.len() <= 7 && cursor.bytes().all(|byte| byte.is_ascii_digit()) => {
            cursor
                .parse::<usize>()
                .ok()
                .filter(|offset| *offset <= MAX_COLLECTION_OFFSET)
                .ok_or_else(ClientError::protocol)
        }
        _ => Err(ClientError::protocol()),
    }
}

fn valid_collection_page(offset: usize, count: usize, next: Option<&str>) -> bool {
    count <= 50
        && next.is_none_or(|next| {
            count > 0
                && offset + count <= MAX_COLLECTION_OFFSET
                && next == (offset + count).to_string()
        })
}

/// コレクションの一覧の一ページを棚から引く。
#[tauri::command]
pub async fn pc_collections(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    cursor: Option<String>,
) -> Result<MobileCollectionPage, ClientError> {
    let offset = collection_offset(cursor.as_deref())?;
    let endpoint = format!(
        "/api/libraries/{}/collections?cursor={offset}",
        library.library_id.get()
    );
    read(&state, library, &endpoint, |bytes| {
        let page: MobileCollectionPage = parse_json(bytes)?;
        if !valid_collection_page(offset, page.items.len(), page.next_cursor.as_deref())
            || !valid_collections(&page.items)
        {
            return Err(ClientError::protocol());
        }
        Ok(page)
    })
    .await
}

/// 作品の入ったコレクションと、その中の位置を棚から引く。
#[tauri::command]
pub async fn pc_work_collections(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    work: Id,
) -> Result<Vec<MobileCollection>, ClientError> {
    work_collections(&state, library, work).await
}

pub(super) async fn work_collections(
    state: &PcClientState,
    library: ShelfScope,
    work: Id,
) -> Result<Vec<MobileCollection>, ClientError> {
    let endpoint = format!(
        "/api/libraries/{}/works/{}/collections",
        library.library_id.get(),
        work.get()
    );
    read(state, library, &endpoint, |bytes| {
        let items: Vec<MobileCollection> = parse_json(bytes)?;
        if !valid_collections(&items) {
            return Err(ClientError::protocol());
        }
        Ok(items)
    })
    .await
}

/// 読む順のある並びの中での位置と、前後の作品を棚から引く。
#[tauri::command]
pub async fn pc_work_neighbors(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    work: Id,
) -> Result<Vec<MobileReadingOrder>, ClientError> {
    let endpoint = format!(
        "/api/libraries/{}/works/{}/neighbors",
        library.library_id.get(),
        work.get()
    );
    read(&state, library, &endpoint, |bytes| {
        let items: Vec<MobileReadingOrder> = parse_json(bytes)?;
        if items
            .iter()
            .flat_map(|order| order.previous.iter().chain(&order.next))
            .any(|work| !valid_shelf_work(work))
        {
            return Err(ClientError::protocol());
        }
        Ok(items)
    })
    .await
}

/// 読み終えたあとに選ぶ候補を棚から引く。
#[tauri::command]
pub async fn pc_work_next_reads(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    work: Id,
) -> Result<Vec<MobileNextReads>, ClientError> {
    let endpoint = format!(
        "/api/libraries/{}/works/{}/next-reads",
        library.library_id.get(),
        work.get()
    );
    read(&state, library, &endpoint, |bytes| {
        let items: Vec<MobileNextReads> = parse_json(bytes)?;
        if items
            .iter()
            .flat_map(|group| &group.works)
            .any(|found| !valid_shelf_work(&found.work))
        {
            return Err(ClientError::protocol());
        }
        Ok(items)
    })
    .await
}

/// コレクションの要約と回の一ページを棚から引く。
#[tauri::command]
pub async fn pc_collection(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    collection: String,
    cursor: Option<String>,
) -> Result<MobileCollectionDetail, ClientError> {
    // 棚のコレクションの UUID。サーバーが読み解くので、ここでは道に入れてよい文字かだけを見る。
    if collection.is_empty()
        || collection.len() > 128
        || !collection
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(ClientError::remote());
    }
    let offset = collection_offset(cursor.as_deref())?;
    let endpoint = format!(
        "/api/libraries/{}/collections/{collection}?cursor={offset}",
        library.library_id.get(),
    );
    read(&state, library, &endpoint, |bytes| {
        let detail: MobileCollectionDetail = parse_json(bytes)?;
        if !valid_collection_page(offset, detail.members.len(), detail.next_cursor.as_deref())
            || !valid_collections(std::slice::from_ref(&detail.summary))
            || !detail
                .members
                .iter()
                .all(|member| member.work.as_ref().is_none_or(valid_shelf_work))
        {
            return Err(ClientError::protocol());
        }
        Ok(detail)
    })
    .await
}

fn view_path(scope: ShelfScope, entity: Id, view: &ResourceScope) -> String {
    let (kind, id) = match view {
        ResourceScope::Snapshot(id) => ("snapshot", id),
        ResourceScope::Edit(id) => ("edit", id),
    };
    format!(
        "/api/libraries/{}/entities/{}/views/{kind}/{}",
        scope.library_id.get(),
        entity.get(),
        id.get(),
    )
}

/// 取得元と作品の鍵から、棚の作品（一覧と同じ形）を引く。本文の中のリンクと、検索欄の題の
/// 候補から開くとき。棚に無い作品は 404 のまま返し、画面が他の手を探す。
#[tauri::command]
pub async fn pc_lookup_work(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    provider: String,
    key: String,
) -> Result<MobileWork, ClientError> {
    let found = lookup(&state, library, &provider, &key).await?;
    Ok(work_detail(&state, library, found.entity_id).await?.work)
}

pub(super) async fn lookup(
    state: &PcClientState,
    scope: ShelfScope,
    provider: &str,
    key: &str,
) -> Result<WorkReadingView, ClientError> {
    if provider.is_empty() || provider.len() > 128 || key.is_empty() || key.len() > 4096 {
        return Err(ClientError::remote());
    }
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("provider", provider)
        .append_pair("key", key)
        .finish();
    let endpoint = format!(
        "/api/libraries/{}/works/lookup?{query}",
        scope.library_id.get()
    );
    read(state, scope, &endpoint, |bytes| {
        serde_json::from_slice(bytes).map_err(|_| ClientError::protocol())
    })
    .await
}

pub(super) async fn bundle(
    state: &PcClientState,
    scope: ShelfScope,
    entity: Id,
    view: ResourceScope,
) -> Result<ReaderBundle, ClientError> {
    let endpoint = format!("{}/bundle", view_path(scope, entity, &view));
    read(state, scope, &endpoint, |bytes| {
        let bundle = ReaderBundle::parse(bytes).map_err(|_| ClientError::protocol())?;
        if bundle.library_id != scope.library_id {
            return Err(ClientError::protocol());
        }
        if bundle.entity_id != entity || bundle.scope != view {
            return Err(ClientError {
                code: "reader_view_changed",
                message: "本文が変わりました。もう一度読み込んでください",
            });
        }
        Ok(bundle)
    })
    .await
}

fn file_path(
    scope: ShelfScope,
    entity: Id,
    view: &ResourceScope,
    resource: &ResourceReference,
    file: Fingerprint,
    part: &str,
) -> Result<String, ClientError> {
    let (kind, slot) = match resource {
        ResourceReference::Media { slot } => ("media", slot),
        ResourceReference::File { slot } => ("file", slot),
        _ => return Err(ClientError::remote()),
    };
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("slot", slot)
        .finish();
    Ok(format!(
        "{}/resources/{kind}/files/{file}/{part}?{query}",
        view_path(scope, entity, view)
    ))
}

/// 端末が原寸では開けない本文の画像を、サーバーが縮めた形で受け取る。
pub(super) async fn page_image(
    state: &PcClientState,
    scope: ShelfScope,
    entity: Id,
    view: &ResourceScope,
    resource: &ResourceReference,
    file: Fingerprint,
) -> Result<Vec<u8>, ClientError> {
    let endpoint = file_path(scope, entity, view, resource, file, "page-image")?;
    read_bounded(
        state,
        scope,
        &endpoint,
        super::MAX_ASSET_BYTES,
        super::ASSET_TIMEOUT,
        |bytes| Ok(bytes.to_vec()),
    )
    .await
}

/// 資産の部分実体を、保存したときの圧縮のまま受け取る。中身の確認は呼び手が行う。
pub(super) async fn chunk(
    state: &PcClientState,
    scope: ShelfScope,
    entity: Id,
    view: &ResourceScope,
    resource: &ResourceReference,
    file: Fingerprint,
    ordinal: usize,
) -> Result<Vec<u8>, ClientError> {
    let endpoint = file_path(
        scope,
        entity,
        view,
        resource,
        file,
        &format!("chunks/{ordinal}"),
    )?;
    read_bounded(
        state,
        scope,
        &endpoint,
        piep_storage::MAX_ENCODED_CHUNK_BYTES as usize,
        super::ASSET_TIMEOUT,
        |bytes| Ok(bytes.to_vec()),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pc_client::tests::local_response;

    fn identity() -> LibraryIdentity {
        let id = || Id::new(uuid::Uuid::new_v4()).unwrap();
        LibraryIdentity::new(id(), id(), id())
    }

    fn headers(identity: &LibraryIdentity) -> String {
        format!(
            "X-Piep-Library-Id: {}\r\nX-Piep-Subject-Id: {}\r\nX-Piep-Sync-Epoch: {}\r\n",
            identity.library_id.get(),
            identity.subject_id.get(),
            identity.sync_epoch.get(),
        )
    }

    async fn response(status: &str, headers: &str, body: &str) -> Response {
        local_response(format!(
            "HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\n\r\n{body}",
            body.len(),
        ))
        .await
    }

    #[test]
    fn only_an_indexing_code_with_a_503_reports_search_indexing() {
        tauri::async_runtime::block_on(async {
            let shelf = identity();
            let scope =
                ShelfScope::for_tests(shelf.library_id, shelf.subject_id, shelf.sync_epoch, 1);
            let wire = headers(&shelf);
            for (status, body, indexing) in [
                (
                    "503 Service Unavailable",
                    r#"{"code":"search_indexing"}"#,
                    true,
                ),
                ("503 Service Unavailable", r#"{"code":"busy"}"#, false),
                ("503 Service Unavailable", "<html>proxy</html>", false),
                ("400 Bad Request", r#"{"code":"search_indexing"}"#, false),
            ] {
                let error = check_search_response(response(status, &wire, body).await, scope)
                    .await
                    .unwrap_err();
                assert_eq!(error.code == "search_indexing", indexing, "{status} {body}");
            }
        });
    }

    #[test]
    fn shelf_identity_keeps_reading_enabled_when_mutations_are_false_or_missing() {
        tauri::async_runtime::block_on(async {
            let shelf = identity();
            let wire = headers(&shelf);
            for (declared, writable) in [(Some(true), true), (Some(false), false), (None, false)] {
                let mut body = serde_json::to_value(&shelf).unwrap();
                let capabilities = body["capabilities"].as_object_mut().unwrap();
                match declared {
                    Some(value) => {
                        capabilities.insert("mutations".into(), value.into());
                    }
                    None => {
                        capabilities.remove("mutations");
                    }
                }
                let body = body.to_string();
                let status = parse_identity(response("200 OK", &wire, &body).await, 1)
                    .await
                    .unwrap();
                assert_eq!(status.mutations, writable);
                assert!(status.reader_bundle);
                assert_eq!(serde_json::to_value(status).unwrap()["mutations"], writable);
            }
        });
    }

    #[test]
    fn shelf_identity_requires_the_wire_format_and_confirmed_header_scope() {
        tauri::async_runtime::block_on(async {
            let shelf = identity();
            let wire_headers = headers(&shelf);
            let body = serde_json::to_string(&shelf).unwrap();
            let connected = parse_identity(response("200 OK", &wire_headers, &body).await, 7)
                .await
                .unwrap();
            assert_eq!(connected.scope.library_id, shelf.library_id);
            assert_eq!(connected.scope.subject_id, shelf.subject_id);
            assert_eq!(connected.scope.sync_epoch, shelf.sync_epoch);
            assert_eq!(connected.scope.connection_generation, 7);
            assert!(connected.reader_bundle);
            let duplicate = format!(
                "{wire_headers}X-Piep-Sync-Epoch: {}\r\n",
                shelf.sync_epoch.get()
            );
            for (head, content) in [
                (headers(&identity()), body.as_str()),
                (duplicate, body.as_str()),
                (wire_headers, r#"{"apiVersion":2,"serverName":"piep"}"#),
            ] {
                assert_eq!(
                    parse_identity(response("200 OK", &head, content).await, 7)
                        .await
                        .unwrap_err()
                        .code,
                    "protocol_mismatch",
                );
            }
        });
    }

    #[test]
    fn following_reads_reject_a_changed_scope_and_separate_permission_from_revocation() {
        tauri::async_runtime::block_on(async {
            let shelf = identity();
            let scope = ShelfScope {
                library_id: shelf.library_id,
                subject_id: shelf.subject_id,
                sync_epoch: shelf.sync_epoch,
                connection_generation: 1,
            };
            let wire_headers = headers(&shelf);
            assert!(check_scope(response("200 OK", &wire_headers, "").await, scope).is_ok());
            let changed_epoch =
                LibraryIdentity::new(shelf.library_id, shelf.subject_id, identity().sync_epoch);
            for (status, head, code) in [
                ("200 OK", headers(&changed_epoch), "library_changed"),
                ("409 Conflict", wire_headers, "library_changed"),
                ("401 Unauthorized", String::new(), "library_unavailable"),
            ] {
                assert_eq!(
                    check_scope(response(status, &head, "").await, scope)
                        .unwrap_err()
                        .code,
                    code,
                );
            }
        });
    }

    #[test]
    fn favorite_put_sends_the_open_shelf_subject_and_sync_epoch() {
        let shelf = identity();
        let scope = ShelfScope::for_tests(shelf.library_id, shelf.subject_id, shelf.sync_epoch, 1);
        let saved = SavedConnection {
            url: "https://example.test".into(),
            fingerprint: None,
            certificate_der: None,
            token: "fixture".into(),
            device_id: String::new(),
            device_name: String::new(),
            capabilities: Vec::new(),
        };
        let body = MobileFavoriteUpdate {
            request_id: uuid::Uuid::new_v4().to_string(),
            expected: "0".into(),
            favorite: true,
        };
        let work = Id::new(uuid::Uuid::new_v4()).unwrap();
        let request = favorite_request(&reqwest::Client::new(), &saved, scope, work, &body)
            .build()
            .unwrap();
        for (name, id) in [
            ("x-piep-subject-id", shelf.subject_id),
            ("x-piep-sync-epoch", shelf.sync_epoch),
        ] {
            let values: Vec<_> = request.headers().get_all(name).iter().collect();
            assert_eq!(values.len(), 1, "{name}");
            assert_eq!(values[0], id.get().to_string().as_str());
        }
    }

    #[test]
    fn a_favorite_conflict_returns_the_current_value_and_a_changed_shelf_stays_a_change() {
        tauri::async_runtime::block_on(async {
            let shelf = identity();
            let scope = ShelfScope {
                library_id: shelf.library_id,
                subject_id: shelf.subject_id,
                sync_epoch: shelf.sync_epoch,
                connection_generation: 1,
            };
            let wire = headers(&shelf);
            let stored = favorite_response(
                response("200 OK", &wire, r#"{"favorite":true,"generation":"3"}"#).await,
                scope,
            )
            .await
            .unwrap();
            assert_eq!(
                stored,
                ShelfFavorite {
                    favorite: true,
                    generation: "3".into(),
                    conflict: false
                }
            );
            let conflict = favorite_response(
                response(
                    "409 Conflict",
                    &wire,
                    r#"{"code":"favorite_conflict","current":{"favorite":false,"generation":"4"}}"#,
                )
                .await,
                scope,
            )
            .await
            .unwrap();
            assert_eq!(
                (
                    conflict.favorite,
                    conflict.generation.as_str(),
                    conflict.conflict
                ),
                (false, "4", true)
            );
            let other = headers(&LibraryIdentity::new(
                shelf.library_id,
                shelf.subject_id,
                identity().sync_epoch,
            ));
            for (status, head, body, code) in [
                (
                    "409 Conflict",
                    other.clone(),
                    r#"{"code":"favorite_conflict","current":{"favorite":false,"generation":"4"}}"#,
                    "library_changed",
                ),
                (
                    "409 Conflict",
                    wire.clone(),
                    r#"{"code":"library_changed"}"#,
                    "library_changed",
                ),
                (
                    "409 Conflict",
                    other.clone(),
                    r#"{"code":"library_changed"}"#,
                    "library_changed",
                ),
                (
                    "404 Not Found",
                    wire.clone(),
                    r#"{"code":"resource_unavailable"}"#,
                    "favorite_missing",
                ),
                ("404 Not Found", wire.clone(), "", "remote_error"),
                (
                    "200 OK",
                    wire.clone(),
                    r#"{"favorite":true,"generation":"03"}"#,
                    "protocol_mismatch",
                ),
                (
                    "200 OK",
                    other,
                    r#"{"favorite":true,"generation":"3"}"#,
                    "library_changed",
                ),
            ] {
                assert_eq!(
                    favorite_response(response(status, &head, body).await, scope)
                        .await
                        .unwrap_err()
                        .code,
                    code,
                    "{status} {body}"
                );
            }
            assert!(canonical_generation("0") && canonical_generation("12"));
            assert!(
                !canonical_generation("-1")
                    && !canonical_generation("01")
                    && !canonical_generation(" 1")
            );
        });
    }

    #[test]
    fn suggestions_refuse_unknown_kinds_and_titles_without_a_shelf_work() {
        let item = |kind: &str, key: Option<&str>| piep_mobile_api::MobileSearchSuggestion {
            kind: kind.into(),
            label: "名".into(),
            value: "1".into(),
            count: Some(1),
            exact_match: false,
            source: Some("pixiv".into()),
            source_key: key.map(Into::into),
        };
        let found = |items| MobileSearchSuggestions { items };
        let work = "0190a000-0000-7000-8000-000000000002";
        assert!(valid_suggestions(&found(vec![
            item("author", Some("7")),
            item("series", Some("9")),
            item("title", Some(work)),
            item("tag", None),
        ])));
        assert!(!valid_suggestions(&found(vec![item("title", Some("42"))])));
        assert!(!valid_suggestions(&found(vec![item("title", None)])));
        assert!(!valid_suggestions(&found(vec![item("other", None)])));
        assert!(!valid_suggestions(&found(vec![item("tag", None); 13])));
    }
}
