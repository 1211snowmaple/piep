//! pixiv の画像を、縮小版ではなく作者が上げたままの版で保存するための道具。
//!
//! pixiv の API は表紙を `c/240x480_80/novel-cover-master/...` の縮小版でしか
//! 返さず、本文から参照したイラストも `img-master/..._master1200.jpg`（1200px
//! に縮めて JPEG にした版）しか返さないことがある。原寸は同じ画像サーバーの
//! 決まった場所にあるが、拡張子（jpg/png/gif）だけは返事に書かれていない。
//! そこで候補を作り、`HEAD` で在るものを確かめてから使う。
//!
//! 取りに行く先は画像サーバー（`i.pximg.net`）だけで、アカウントの通信は
//! 増えない。
//!
//! **保存済みの JSON の `cover_url` は書き換えない。** 作者が表紙を変えたかの
//! 判断（内容の指紋）は `cover_url` で行うので、そこを原寸の URL に替えると、
//! 何も変わっていない作品がすべて改稿として数えられる。原寸は別の欄
//! `cover_original_url` に持つ。
//!
//! FANBOX の表紙も同じ形で扱う。応答の `coverImageUrl` は、画像サーバー
//! （`pixiv.pximg.net`）が `c/1200x630_90_a2_g5/` で 1200×630 に作り直した版で、
//! 同じ道の `c/…/` を抜いた場所に作者が上げたままの画像がある。大きいものも、
//! 1200×630 より小さく引き伸ばされていたものもある。

use crate::source_assets::{
    fanbox_cover_path, image_quality, pixiv_image_path, ImageQuality, PixivImageDirectory,
    Reduction, FANBOX_COVER_HOST, PIXIV_IMAGE_HOST,
};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;
use std::time::Duration;
use url::Url;

/// 原寸の表紙を入れておく欄。`cover_url`（作者の変更を見る指紋）とは分ける。
pub(crate) const COVER_ORIGINAL_FIELD: &str = "cover_original_url";

const PIXIV_REFERER: &str = "https://www.pixiv.net/";
const FANBOX_REFERER: &str = "https://www.fanbox.cc/";
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/// 表紙の縮小版と、縮めていない master 版。
static NOVEL_COVER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?P<path>img/.+?)_master1200\.(?:jpg|png|gif)$").unwrap());

/// イラストの縮小版と master 版（`_p0_master1200.jpg`）。
static ILLUST: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?P<path>img/.+?_p\d+)_master1200\.(?:jpg|png|gif)$").unwrap());

/// FANBOX の表紙の作り直した版（`c/1200x630_90_a2_g5/` など）。
static FANBOX_COVER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^fanbox/public/images/post/[0-9]+/cover/[^/]+$").unwrap());

/// FANBOX の表紙の作り直した版から、作者が上げたままの版の URL を作る。
fn fanbox_original_cover(url: &str) -> Option<String> {
    let url = candidate_source_url(url)?;
    let (cropped, path) = fanbox_cover_path(&url)?;
    (cropped && FANBOX_COVER.is_match(path)).then(|| format!("https://{FANBOX_COVER_HOST}/{path}"))
}

fn candidate_source_url(url: &str) -> Option<Url> {
    let url = Url::parse(url.trim()).ok()?;
    (url.query().is_none() && url.fragment().is_none()).then_some(url)
}

/// 縮小された画像の URL から、良い順に試す候補を作る。
///
/// 原寸の切り抜きは切り抜きの指定を外す。master 版は原寸の拡張子違いを先に置き、
/// 切り抜き版から探すときだけ、最後に切り抜いていない master 版も置く。
fn original_candidates(url: &str) -> Vec<String> {
    use PixivImageDirectory::*;
    let Some(url) = candidate_source_url(url) else {
        return Vec::new();
    };
    let Some(image) = pixiv_image_path(&url) else {
        return Vec::new();
    };
    if !matches!(image.quality(), ImageQuality::Reduced(_)) {
        return Vec::new();
    }
    let (captures, original_dir, extensions, master) = match image.directory {
        NovelCoverOriginal | IllustrationOriginal => {
            let directory = match image.directory {
                NovelCoverOriginal => "novel-cover-original",
                _ => "img-original",
            };
            return uncropped_original(directory, image.asset)
                .into_iter()
                .collect();
        }
        NovelCoverMaster => (
            NOVEL_COVER.captures(image.asset),
            "novel-cover-original",
            &["png", "jpg"][..],
            "novel-cover-master",
        ),
        IllustrationMaster => (
            ILLUST.captures(image.asset),
            "img-original",
            &["png", "jpg", "gif"][..],
            "img-master",
        ),
        Other => return Vec::new(),
    };
    let Some(captures) = captures else {
        return Vec::new();
    };
    let path = &captures["path"];
    let mut candidates: Vec<String> = extensions
        .iter()
        .map(|extension| format!("https://{PIXIV_IMAGE_HOST}/{original_dir}/{path}.{extension}"))
        .collect();
    if image.cropped {
        candidates.push(format!(
            "https://{PIXIV_IMAGE_HOST}/{master}/{path}_master1200.jpg"
        ));
    }
    candidates
}

fn uncropped_original(directory: &str, path: &str) -> Option<String> {
    let (stem, extension) = path.strip_prefix("img/")?.rsplit_once('.')?;
    (!stem.is_empty() && matches!(extension, "jpg" | "jpeg" | "png" | "gif"))
        .then(|| format!("https://{PIXIV_IMAGE_HOST}/{directory}/{path}"))
}

/// 原寸の候補を組み立てられる縮小版か。
pub(crate) fn can_find_pixiv_original(url: &str) -> bool {
    !original_candidates(url).is_empty()
}

/// 作り直した版として保存されている FANBOX の表紙か。
pub(crate) fn is_reduced_fanbox_cover(url: &str) -> bool {
    fanbox_original_cover(url).is_some()
}

/// 明示された取得先を使えるか。画質が不明でも取得先としては尊重し、縮小版なら原寸を探し直す。
fn has_preferred_url(url: Option<&Value>) -> bool {
    url.and_then(Value::as_str).is_some_and(|url| {
        !url.trim().is_empty() && !matches!(image_quality(url), ImageQuality::Reduced(_))
    })
}

/// 表紙の原寸の候補（良い順）。もう原寸の在り処が書き足されているときと、縮小版でないときは空。
fn cover_original_candidates(data: &Value, provider: &str) -> Vec<String> {
    if has_preferred_url(data.get(COVER_ORIGINAL_FIELD)) {
        return Vec::new();
    }
    match provider {
        "pixiv" => data
            .get("cover_url")
            .and_then(Value::as_str)
            .or_else(|| data.pointer("/detail/cover_url").and_then(Value::as_str))
            .map(original_candidates)
            .unwrap_or_default(),
        "fanbox" => data
            .get("coverImageUrl")
            .and_then(Value::as_str)
            .and_then(fanbox_original_cover)
            .into_iter()
            .collect(),
        _ => Vec::new(),
    }
}

/// 棚がもう原寸を持っている表紙なら、画像サーバーに確かめずに在り処を書き足す。
/// 書き足したら `true`。
///
/// 同じシリーズの作品は同じ表紙を使うので、二作品目からは `HEAD` で確かめなくてよい。
/// 棚の記録は取得元の URL そのもので、原寸として実際に取ったものだけを数える。
pub(crate) fn fill_cover_original_from_shelf(
    library: &crate::library::Library,
    data: &mut Value,
    provider: &str,
) -> Result<bool, String> {
    let candidates = cover_original_candidates(data, provider);
    match library
        .first_original_image_url(&candidates)
        .map_err(|error| error.to_string())?
    {
        Some(found) => {
            data[COVER_ORIGINAL_FIELD] = Value::String(found);
            Ok(true)
        }
        None => Ok(false),
    }
}

/// 画像サーバー用の接続。認証は付けない。
pub(crate) fn cdn_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(crate::advanced_settings::source_timeout())
        .build()
        .map_err(|error| format!("画像サーバーへの接続を作れません: {error}"))
}

/// 候補を一つずつ `HEAD` で確かめた結果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OriginalLookup {
    /// 原寸が在った。良い順で最初のもの。
    Found(String),
    /// 原寸はどれも無く、切り抜いていない縮小版（master）だけが在った。切り抜いた版よりは
    /// 良いので使うが、原寸に取り直したとは数えず、原寸はあとでまた探す。
    MasterOnly(String),
    /// どの候補も 404 などで無かった。公開元で消えている。
    Unavailable,
}

/// 縮小版の URL から、実在する一番良い版を探す。
///
/// 通信が切れたときは `Err` を返す（呼び出し側が止まるか決める）。404 は
/// 「その拡張子では無い」の意味なので、次の候補へ進む。
pub(crate) async fn find_original(
    client: &reqwest::Client,
    url: &str,
) -> Result<OriginalLookup, String> {
    find_first_existing(original_candidates(url), PIXIV_REFERER, |url| {
        client.head(url)
    })
    .await
}

/// FANBOX の表紙の作り直した版から、作者が上げたままの版を探す。
pub(crate) async fn find_fanbox_original_cover(
    client: &reqwest::Client,
    url: &str,
) -> Result<OriginalLookup, String> {
    let candidates = fanbox_original_cover(url).into_iter().collect();
    find_first_existing(candidates, FANBOX_REFERER, |url| client.head(url)).await
}

async fn find_first_existing(
    candidates: Vec<String>,
    referer: &str,
    head: impl Fn(&str) -> reqwest::RequestBuilder,
) -> Result<OriginalLookup, String> {
    for candidate in candidates {
        let response = head(&candidate)
            .header("Referer", referer)
            .header("User-Agent", USER_AGENT)
            .send()
            .await
            .map_err(|error| format!("画像サーバーに接続できません: {error}"))?;
        let status = response.status();
        let is_image = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("image/"));
        if status.is_success() && is_image {
            return Ok(
                if image_quality(&candidate) == ImageQuality::Reduced(Reduction::Master) {
                    OriginalLookup::MasterOnly(candidate)
                } else {
                    OriginalLookup::Found(candidate)
                },
            );
        }
        // 「無い」と言えるのは 404 と 410 だけ。断られただけの候補を「無い」と控えると、
        // 実在する原寸を長く確かめなくなる。
        if !status.is_success()
            && !matches!(
                status,
                reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::GONE
            )
        {
            return Err(format!("画像サーバーが {status} を返しました"));
        }
    }
    Ok(OriginalLookup::Unavailable)
}

/// 保存する直前の pixiv の返事に、原寸の URL を書き足す。
///
/// - 表紙: `cover_original_url` に原寸を入れる（`cover_url` はそのまま）。
/// - webview のイラスト: `illust.images.original` が空なら原寸を入れる。
/// - App API から組んだイラスト: `pages[].urls.original` が縮小版なら原寸に
///   替え、元の縮小版は `regular` に残す。
///
/// 探せなかったものは触らない。保存は今までどおり縮小版で続く - 原寸を
/// 探す通信の失敗で、作品の保存そのものを止めない。
pub(crate) async fn add_original_urls(client: &reqwest::Client, data: &mut Value) {
    add_original_urls_with(data, |url| async move {
        match find_original(client, &url).await {
            Ok(OriginalLookup::Found(found) | OriginalLookup::MasterOnly(found)) => Some(found),
            Ok(OriginalLookup::Unavailable) => None,
            Err(error) => {
                log::warn!("原寸の画像を確認できません（縮小版で保存します）: {url}: {error}");
                None
            }
        }
    })
    .await
}

/// 保存する直前の FANBOX の投稿に、表紙の原寸の URL を `cover_original_url` として書き足す
/// （`coverImageUrl` はそのまま）。探せなかったときは触らない。
pub(crate) async fn add_fanbox_original_cover(client: &reqwest::Client, data: &mut Value) {
    add_fanbox_original_cover_with(data, |url| async move {
        match find_fanbox_original_cover(client, &url).await {
            Ok(OriginalLookup::Found(found) | OriginalLookup::MasterOnly(found)) => Some(found),
            Ok(OriginalLookup::Unavailable) => None,
            Err(error) => {
                log::warn!(
                    "表紙の原寸を確認できません（作り直した版で保存します）: {url}: {error}"
                );
                None
            }
        }
    })
    .await
}

/// `add_fanbox_original_cover` の本体。探し方を差し替えて試験できるように分けてある。
pub(crate) async fn add_fanbox_original_cover_with<F, Fut>(data: &mut Value, find: F)
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Option<String>>,
{
    if has_preferred_url(data.get(COVER_ORIGINAL_FIELD)) {
        return;
    }
    let Some(cover) = data
        .get("coverImageUrl")
        .and_then(Value::as_str)
        .filter(|url| is_reduced_fanbox_cover(url))
        .map(str::to_string)
    else {
        return;
    };
    if let Some(found) = find(cover).await {
        data[COVER_ORIGINAL_FIELD] = Value::String(found);
    }
}

/// `add_original_urls` の本体。探し方を差し替えて試験できるように分けてある。
pub(crate) async fn add_original_urls_with<F, Fut>(data: &mut Value, mut find: F)
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = Option<String>>,
{
    if !has_preferred_url(data.get(COVER_ORIGINAL_FIELD)) {
        let cover = data
            .get("cover_url")
            .and_then(Value::as_str)
            .or_else(|| data.pointer("/detail/cover_url").and_then(Value::as_str))
            .filter(|url| can_find_pixiv_original(url))
            .map(str::to_string);
        if let Some(cover) = cover {
            if let Some(found) = find(cover).await {
                data[COVER_ORIGINAL_FIELD] = Value::String(found);
            }
        }
    }

    let Some(illusts) = data.get_mut("illusts").and_then(Value::as_object_mut) else {
        return;
    };
    for entry in illusts.values_mut() {
        if let Some(images) = entry
            .get_mut("illust")
            .and_then(|illust| illust.get_mut("images"))
            .and_then(Value::as_object_mut)
        {
            if !has_preferred_url(images.get("original")) {
                let reduced = ["original", "medium", "small"]
                    .into_iter()
                    .filter_map(|key| images.get(key).and_then(Value::as_str))
                    .find(|url| can_find_pixiv_original(url))
                    .map(str::to_string);
                if let Some(reduced) = reduced {
                    if let Some(found) = find(reduced).await {
                        images.insert("original".to_string(), Value::String(found));
                    }
                }
            }
            continue;
        }
        let Some(pages) = entry.get_mut("pages").and_then(Value::as_array_mut) else {
            continue;
        };
        for page in pages {
            let Some(urls) = page.get_mut("urls").and_then(Value::as_object_mut) else {
                continue;
            };
            let Some(reduced) = urls
                .get("original")
                .and_then(Value::as_str)
                .filter(|url| can_find_pixiv_original(url))
                .map(str::to_string)
            else {
                continue;
            };
            if let Some(found) = find(reduced.clone()).await {
                urls.entry("regular".to_string())
                    .or_insert(Value::String(reduced));
                urls.insert("original".to_string(), Value::String(found));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const COVER_240: &str = "https://i.pximg.net/c/240x480_80/novel-cover-master/img/2024/11/15/19/39/13/ci23413112_bbb0c381096512a7d02ab80ef9ec4d6b_master1200.jpg";

    fn local_head(address: std::net::SocketAddr) -> impl Fn(&str) -> reqwest::RequestBuilder {
        let client = cdn_client().unwrap();
        // 候補の画質は実際の配信先の URL で判定し、通信だけ試験サーバーに向ける。
        move |url| {
            client.head(url.replacen(
                &format!("https://{PIXIV_IMAGE_HOST}"),
                &format!("http://{address}"),
                1,
            ))
        }
    }

    #[test]
    fn candidates_use_known_image_paths() {
        for &(url, _, first) in crate::source_assets::tests::PIXIV_IMAGE_CASES {
            assert_eq!(
                original_candidates(url).first().map(String::as_str),
                first,
                "{url}"
            );
        }
    }

    #[test]
    fn a_cropped_cover_offers_originals_then_the_uncropped_master() {
        assert_eq!(
            original_candidates(COVER_240),
            vec![
                "https://i.pximg.net/novel-cover-original/img/2024/11/15/19/39/13/ci23413112_bbb0c381096512a7d02ab80ef9ec4d6b.png",
                "https://i.pximg.net/novel-cover-original/img/2024/11/15/19/39/13/ci23413112_bbb0c381096512a7d02ab80ef9ec4d6b.jpg",
                "https://i.pximg.net/novel-cover-master/img/2024/11/15/19/39/13/ci23413112_bbb0c381096512a7d02ab80ef9ec4d6b_master1200.jpg",
            ]
        );
    }

    #[test]
    fn a_remade_fanbox_cover_points_at_the_uploaded_original() {
        let remade = "https://pixiv.pximg.net/c/1200x630_90_a2_g5/fanbox/public/images/post/11376477/cover/IAUxB8EvcNrLPrfEWX0MPgx0.jpeg";
        assert_eq!(
            fanbox_original_cover(remade).as_deref(),
            Some("https://pixiv.pximg.net/fanbox/public/images/post/11376477/cover/IAUxB8EvcNrLPrfEWX0MPgx0.jpeg")
        );
        for other in [
            "https://pixiv.pximg.net/fanbox/public/images/post/11376477/cover/IAUxB8EvcNrLPrfEWX0MPgx0.jpeg",
            "https://downloads.fanbox.cc/images/post/3275512/0ibdpmEmncEH.jpeg",
            "https://pixiv.pximg.net/c/1200x630_90_a2_g5/fanbox/public/images/post/1/cover/a.jpeg?x=1",
            "http://pixiv.pximg.net/c/1200x630_90_a2_g5/fanbox/public/images/post/1/cover/a.jpeg",
            COVER_240,
        ] {
            assert_eq!(fanbox_original_cover(other), None, "{other}");
        }
    }

    #[tokio::test]
    async fn a_fanbox_post_gains_the_original_cover_and_keeps_the_listed_one() {
        let remade =
            "https://pixiv.pximg.net/c/1200x630_90_a2_g5/fanbox/public/images/post/1/cover/a.jpeg";
        let mut post = json!({"id":"1","coverImageUrl":remade});
        add_fanbox_original_cover_with(&mut post, |url| async move { fanbox_original_cover(&url) })
            .await;
        assert_eq!(post["coverImageUrl"], remade);
        assert_eq!(
            post[COVER_ORIGINAL_FIELD],
            "https://pixiv.pximg.net/fanbox/public/images/post/1/cover/a.jpeg"
        );
        // 見つからなければ触らない。表紙の無い投稿も同じ。
        let mut missing = json!({"id":"1","coverImageUrl":remade});
        add_fanbox_original_cover_with(&mut missing, |_| async { None }).await;
        assert!(missing.get(COVER_ORIGINAL_FIELD).is_none());
        let mut bare = json!({"id":"1","coverImageUrl":null});
        add_fanbox_original_cover_with(&mut bare, |_| async { panic!("探さない") }).await;
        assert!(bare.get(COVER_ORIGINAL_FIELD).is_none());
    }

    #[test]
    fn a_master_illustration_offers_only_originals() {
        let candidates = original_candidates(
            "https://i.pximg.net/img-master/img/2018/09/17/00/00/11/70731269_p0_master1200.jpg",
        );
        assert_eq!(
            candidates,
            vec![
                "https://i.pximg.net/img-original/img/2018/09/17/00/00/11/70731269_p0.png",
                "https://i.pximg.net/img-original/img/2018/09/17/00/00/11/70731269_p0.jpg",
                "https://i.pximg.net/img-original/img/2018/09/17/00/00/11/70731269_p0.gif",
            ]
        );
        let cropped = original_candidates(
            "https://i.pximg.net/c/600x1200_90/img-master/img/2018/10/05/01/57/48/71023777_p1_master1200.jpg",
        );
        assert_eq!(cropped.len(), 4);
        assert_eq!(
            cropped[3],
            "https://i.pximg.net/img-master/img/2018/10/05/01/57/48/71023777_p1_master1200.jpg"
        );
    }

    #[test]
    fn originals_placeholders_and_other_hosts_are_left_alone() {
        for url in [
            "https://i.pximg.net/novel-cover-original/img/2024/11/15/ci1_x.png",
            "https://i.pximg.net/img-original/img/2018/09/17/00/00/11/70731269_p0.png",
            "https://s.pximg.net/common/images/limit_r18_100.png",
            "https://example.com/c/240x480_80/novel-cover-master/img/a_master1200.jpg",
            "https://i.pximg.net/c/128x128/novel-cover-master/img/2024/x_square1200.jpg",
            "",
        ] {
            assert!(original_candidates(url).is_empty(), "{url}");
        }
    }

    #[tokio::test]
    async fn the_payload_gains_originals_without_changing_the_compared_images() {
        let mut data = json!({
            "detail": {"cover_url": COVER_240},
            "cover_url": COVER_240,
            "illusts": {
                "70731269-1": {"page": 1, "illust": {"images": {
                    "small": null, "original": null,
                    "medium": "https://i.pximg.net/img-master/img/2018/09/17/00/00/11/70731269_p0_master1200.jpg"
                }}},
                "71023777": {"pages": [{"urls": {"original": "https://i.pximg.net/c/600x1200_90/img-master/img/2018/10/05/01/57/48/71023777_p0_master1200.jpg"}}]},
                "1": {"pages": [{"urls": {"original": "https://i.pximg.net/img-original/img/2020/01/01/00/00/00/1_p0.png"}}]}
            }
        });
        let before = data.clone();
        add_original_urls_with(&mut data, |url| async move {
            original_candidates(&url).into_iter().nth(1)
        })
        .await;
        assert_eq!(data["cover_url"], COVER_240);
        assert_eq!(
            data[COVER_ORIGINAL_FIELD],
            "https://i.pximg.net/novel-cover-original/img/2024/11/15/19/39/13/ci23413112_bbb0c381096512a7d02ab80ef9ec4d6b.jpg"
        );
        assert_eq!(
            data["illusts"]["70731269-1"]["illust"]["images"]["original"],
            "https://i.pximg.net/img-original/img/2018/09/17/00/00/11/70731269_p0.jpg"
        );
        let page = &data["illusts"]["71023777"]["pages"][0]["urls"];
        assert_eq!(
            page["original"],
            "https://i.pximg.net/img-original/img/2018/10/05/01/57/48/71023777_p0.jpg"
        );
        assert!(page["regular"].as_str().unwrap().contains("600x1200_90"));
        assert_eq!(
            data["illusts"]["1"]["pages"][0]["urls"]["original"],
            "https://i.pximg.net/img-original/img/2020/01/01/00/00/00/1_p0.png"
        );
        // 作者の変更を見る比較では、原寸を足しても同じ画像になる。
        assert!(crate::commands::downloader::comparison::same_content(
            &before, &data, "pixiv", None
        )
        .unwrap());
    }

    #[tokio::test]
    async fn nothing_changes_when_no_original_is_found() {
        let mut data = json!({"cover_url": COVER_240, "illusts": {}});
        let original = data.clone();
        add_original_urls_with(&mut data, |_| async { None }).await;
        assert_eq!(data, original);
    }

    #[tokio::test]
    async fn head_requests_pick_the_first_existing_extension() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut paths = Vec::new();
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = [0u8; 2048];
                let count = stream.read(&mut request).await.unwrap();
                let request = String::from_utf8_lossy(&request[..count]).to_string();
                assert!(request.starts_with("HEAD "), "{request}");
                assert!(request
                    .to_lowercase()
                    .contains("referer: https://www.pixiv.net/"));
                let path = request.split_whitespace().nth(1).unwrap().to_string();
                let response = if path.ends_with(".png") {
                    "HTTP/1.1 404 Not Found\r\nContent-Type: text/html\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                };
                stream.write_all(response.as_bytes()).await.unwrap();
                paths.push(path);
            }
            paths
        });
        let found = find_first_existing(
            original_candidates(COVER_240),
            PIXIV_REFERER,
            local_head(address),
        )
        .await
        .unwrap();
        let paths = server.await.unwrap();
        assert!(paths[0].ends_with(".png"));
        assert!(paths[1].ends_with(".jpg"));
        let OriginalLookup::Found(found) = found else {
            panic!("jpg の原寸が見つかるはず");
        };
        assert!(found.ends_with("ci23413112_bbb0c381096512a7d02ab80ef9ec4d6b.jpg"));
    }

    /// 原寸がどれも無く master だけが在れば、原寸が見つかったとは言わない。
    #[tokio::test]
    async fn only_the_uncropped_master_is_not_an_original() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = [0u8; 2048];
                let count = stream.read(&mut request).await.unwrap();
                let request = String::from_utf8_lossy(&request[..count]).to_string();
                let path = request.split_whitespace().nth(1).unwrap().to_string();
                let response = if path.contains("-master/") {
                    "HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                } else {
                    "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                };
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let found = find_first_existing(
            original_candidates(COVER_240),
            PIXIV_REFERER,
            local_head(address),
        )
        .await
        .unwrap();
        server.await.unwrap();
        let OriginalLookup::MasterOnly(master) = found else {
            panic!("master だけが在る: {found:?}");
        };
        assert!(master.ends_with("_master1200.jpg"));
    }

    /// 在り処に master が入っているだけなら、次も原寸を探す。原寸が入っていれば探さない。
    #[tokio::test]
    async fn a_master_in_place_of_the_original_is_looked_up_again() {
        let master = "https://i.pximg.net/novel-cover-master/img/2024/11/15/19/39/13/ci23413112_bbb0c381096512a7d02ab80ef9ec4d6b_master1200.jpg";
        let mut data = json!({"cover_url": COVER_240, COVER_ORIGINAL_FIELD: master, "illusts": {}});
        assert!(!cover_original_candidates(&data, "pixiv").is_empty());
        let asked = std::sync::atomic::AtomicUsize::new(0);
        add_original_urls_with(&mut data, |url| {
            asked.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            async move { original_candidates(&url).into_iter().nth(1) }
        })
        .await;
        assert_eq!(asked.load(std::sync::atomic::Ordering::Relaxed), 1);
        assert!(data[COVER_ORIGINAL_FIELD]
            .as_str()
            .unwrap()
            .contains("novel-cover-original/"));
        assert!(cover_original_candidates(&data, "pixiv").is_empty());
    }

    #[tokio::test]
    async fn no_existing_candidate_means_unavailable_not_an_error() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = [0u8; 2048];
                let _ = stream.read(&mut request).await.unwrap();
                stream
                    .write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .await
                    .unwrap();
            }
        });
        assert_eq!(
            find_first_existing(
                original_candidates(COVER_240),
                PIXIV_REFERER,
                local_head(address)
            )
            .await,
            Ok(OriginalLookup::Unavailable)
        );
        server.await.unwrap();
    }
}

#[cfg(test)]
mod shelf_tests {
    use super::*;
    use crate::library::{Library, LibraryId, StagedAsset, WorkSave};
    use serde_json::json;

    const REDUCED: &str = "https://i.pximg.net/c/240x480_80/novel-cover-master/img/2024/11/15/19/39/13/sci23413112_bbb0c381096512a7d02ab80ef9ec4d6b_master1200.jpg";
    const ORIGINAL_JPG: &str = "https://i.pximg.net/novel-cover-original/img/2024/11/15/19/39/13/sci23413112_bbb0c381096512a7d02ab80ef9ec4d6b.jpg";

    struct Temp(std::path::PathBuf);
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// 同じシリーズの表紙の原寸を棚が持っていれば、`HEAD` で確かめずに在り処を書き足す。
    #[test]
    fn a_series_cover_already_on_the_shelf_needs_no_lookup() {
        let temp =
            Temp(std::env::temp_dir().join(format!("piep-shelf-cover-{}", LibraryId::now_v7())));
        let library = Library::create(&temp.0.join("shelf")).unwrap();
        let mut data = json!({"detail":{"title":"題"}, "text":"本文", "cover_url":REDUCED});
        // 棚に何も無ければ触らない（画像サーバーに確かめる）。
        assert!(!fill_cover_original_from_shelf(&library, &mut data, "pixiv").unwrap());
        assert!(data.get(COVER_ORIGINAL_FIELD).is_none());

        // 一作品目が二番目の候補（.jpg）の原寸を持っている。
        let path = temp.0.join("cover.jpg");
        image::RgbImage::from_pixel(2, 2, image::Rgb([9, 9, 9]))
            .save(&path)
            .unwrap();
        let first = json!({"detail":{"title":"一"}, "text":"本文", "cover_url":REDUCED,
            COVER_ORIGINAL_FIELD: ORIGINAL_JPG});
        library
            .save_readable_work(
                WorkSave {
                    request: LibraryId::now_v7(),
                    provider: "pixiv",
                    key: "1",
                    route: "save",
                    data: &first,
                    assets: vec![StagedAsset {
                        role: "cover".into(),
                        name: "cover.jpg".into(),
                        path,
                        url: Some(ORIGINAL_JPG.into()),
                        mime_type: Some("image/jpeg".into()),
                    }],
                },
                None,
            )
            .unwrap();

        assert!(fill_cover_original_from_shelf(&library, &mut data, "pixiv").unwrap());
        assert_eq!(data[COVER_ORIGINAL_FIELD], ORIGINAL_JPG);
        // もう書き足してあれば何もしない。
        let mut chosen =
            json!({"cover_url":REDUCED, COVER_ORIGINAL_FIELD: "https://example.test/x.png"});
        assert!(!fill_cover_original_from_shelf(&library, &mut chosen, "pixiv").unwrap());
        assert_eq!(chosen[COVER_ORIGINAL_FIELD], "https://example.test/x.png");
    }
}
