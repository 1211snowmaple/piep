//! pixiv の小説本文（`[newpage]` などの独自の記法）と FANBOX の投稿（ブロックと装飾の範囲）を、
//! 読む画面と EPUB で使う HTML に組む。

use crate::fanbox_id::{validate_creator_id, validate_post_id};
use crate::image_reference::{image_references, ImageReference, ImageTarget};
use crate::AssetEntry;
use regex::Regex;
use std::cmp::Reverse;
use std::sync::LazyLock;

// 記法の正規表現は固定なので、本文を開くたびに組み立てず一度だけ作る。
static INLINE_NOTATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"\[\[rb:(?P<kanji>.+?)\s*&gt;\s*(?P<kana>.+?)\]\]",
        r"|\[\[emphasismark:(?P<base>[^\[\]\n]+?)\s*&gt;\s*(?P<mark>[^\[\]\n]+?)\]\]",
        r"|\[\[jumpuri:(?P<title>.+?)\s*&gt;\s*(?P<url>https?://.+?|pixiv://(?:novels|illusts)/[0-9]+)\]\]",
        r"|(?i:\[+jump\s*:\s*(?P<page>\d+)\s*\]+)"
    )).unwrap()
});
// 開いたタグの中（リンク先など）は読み飛ばす。中身に残る角括弧は内側の装飾だけなので、
// 内側から順に開ける。
static STYLE_NOTATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"<[^>]*>|\[(?P<style>[bi]):(?P<inner>(?:[^\[\]\n<]|<[^>]*>)+)\]").unwrap()
});
/// 太字・斜体の入れ子を開く深さの上限。
const MAX_STYLE_DEPTH: usize = 8;
// リンクの見出し内のルビは元の変換でも有効だった。宛先の文字列は再解析しない。
static LINK_TITLE_RUBY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[\[rb:(?P<kanji>.+?)\s*&gt;\s*(?P<kana>.+?)\]\]").unwrap());
static ESCAPED_CHAR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"&(?:amp|lt|gt|quot|#x27);|(?s:.)").unwrap());
static RE_CHAPTER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[chapter:(?P<title>.+?)\]").unwrap());
static RE_NEWPAGE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\[+newpage\s*\]+").unwrap());
static RE_NOVEL_SCHEME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"pixiv://novels/(?P<id>\d+)").unwrap());
static RE_ILLUST_SCHEME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"pixiv://illusts/(?P<id>\d+)").unwrap());
/// HTML文字を安全にエスケープするインライン軽量エスケープ
pub fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#x27;")
}

/// リンク先として置いてよい URL だけを返す。
///
/// 取得元の JSON に入っていた文字列を、そのまま `href` にしていた。
/// `escape_html` は `<` や `"` を潰すだけで**スキームは見ない**ので、
/// `javascript:` が押せるリンクとして読書画面に並ぶ。EPUB 側
/// （`epub::xhtml::sanitize_uri`）は最初からこれを弾いており、画面側だけが
/// 素通しだった。取り込んだ書庫を復元する経路では、中身は他人が書いたもので
/// ありうる。
///
/// 通すのは http / https と、アプリが自分で組み立てる `#` だけ。
pub fn safe_link_href(url: &str) -> Option<String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return None;
    }
    // 制御文字（改行やタブ）を途中に挟んでスキームを隠す逃げ道を、先に潰す。
    let compact: String = trimmed.chars().filter(|c| !c.is_control()).collect();
    let lowered = compact.to_ascii_lowercase();
    if lowered.starts_with("http://") || lowered.starts_with("https://") {
        Some(escape_html(&compact))
    } else {
        None
    }
}

/// 埋め込みの `contentId` として置いてよい形。
///
/// 取得元の値をそのまま URL へ差し込むので、経路を書き換えられる文字は
/// 通さない。空白や `<` が混ざったものは、そもそも埋め込みの id ではない。
fn safe_embed_content_id(value: &str) -> Option<&str> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return None;
    }
    let allowed = trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "-_.~:/?#[]@!$&'()*+,;=%".contains(c));
    allowed.then_some(trimmed)
}

/// FANBOX の `embed` ブロックが指す先を、公開 URL へ直す。
///
/// FANBOX は埋め込みを「提供元の名前 + その中での id」で持っている。URL は
/// 保存された JSON のどこにも書かれていないので、ここで組み直さないと
/// **本文に貼られた動画や音源へ辿る手立てが無くなる**。
pub fn embed_service_url(provider: &str, content_id: &str) -> Option<String> {
    let id = safe_embed_content_id(content_id)?;
    // 取得元が完全な URL を入れてくることもある。そのときは組み立てない。
    let lowered_id = id.to_ascii_lowercase();
    if lowered_id.starts_with("http://") || lowered_id.starts_with("https://") {
        return Some(id.to_string());
    }
    let url = match provider.trim().to_ascii_lowercase().as_str() {
        "youtube" => format!("https://www.youtube.com/watch?v={id}"),
        "vimeo" => format!("https://vimeo.com/{id}"),
        "soundcloud" => format!("https://soundcloud.com/{id}"),
        "twitter" => format!("https://twitter.com/i/web/status/{id}"),
        "gist" => format!("https://gist.github.com/{id}"),
        "google_forms" => format!("https://docs.google.com/forms/d/e/{id}/viewform"),
        _ => return None,
    };
    Some(url)
}

/// 埋め込みの提供元を、読み手に見せる名前へ。
pub fn embed_service_label(provider: &str) -> String {
    match provider.trim().to_ascii_lowercase().as_str() {
        "youtube" => "YouTube".to_string(),
        "vimeo" => "Vimeo".to_string(),
        "soundcloud" => "SoundCloud".to_string(),
        "twitter" => "X (Twitter)".to_string(),
        "gist" => "GitHub Gist".to_string(),
        "google_forms" => "Google フォーム".to_string(),
        "" => "埋め込み".to_string(),
        // 知らない提供元は、名乗っている名前をそのまま見せる。長すぎるものは
        // 詰める ―― 取得元の文字列をそのまま札にするので、際限を持たせない。
        other => other.replace('_', " ").chars().take(40).collect(),
    }
}

static HTML_EMBED_URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)(href|src)\s*=\s*["'](https?://[^"'\s]+)["']"#).unwrap());

/// 埋め込みの中継先。カードを描くための入れ物であって、宛先そのものではない。
const EMBED_RELAY_HOSTS: [&str; 6] = [
    "iframely.com",
    "iframely.net",
    "iframe.ly",
    "embedly.com",
    "embed.ly",
    "if-cdn.com",
];

/// その URL が、宛先ではなく埋め込みの中継先か。
fn is_embed_relay(url: &str) -> bool {
    // 宛先の名前だけを見る。パスや検索語に同じ文字があっても中継先ではない。
    let Some(host) = url::Url::parse(url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_ascii_lowercase))
    else {
        return false;
    };
    EMBED_RELAY_HOSTS.iter().any(|relay| {
        host.strip_suffix(relay)
            .is_some_and(|rest| rest.is_empty() || rest.ends_with('.'))
    })
}

/// pixiv の埋め込み枠を、作品そのものの住所へ直す。
///
/// FANBOX に貼られた pixiv の作品は `embed.pixiv.net/oembed_iframe.php` という
/// **枠**の住所で保存されている。枠のままでは棚の作品と結び付かないので、
/// 作品の住所へ直す ―― 手元のライブラリで数えると、この形の埋め込み 41 件は
/// すべて保存済みの作品を指していた。
fn pixiv_embed_target(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    if !parsed.host_str()?.eq_ignore_ascii_case("embed.pixiv.net") {
        return None;
    }
    let mut kind = None;
    let mut id = None;
    for (key, value) in parsed.query_pairs() {
        match key.as_ref() {
            "type" => kind = Some(value.to_string()),
            "id" => id = Some(value.to_string()),
            _ => {}
        }
    }
    let id = id.filter(|value| value.chars().all(|c| c.is_ascii_digit()) && !value.is_empty())?;
    match kind.as_deref() {
        Some("novel") => Some(format!("https://www.pixiv.net/novel/show.php?id={id}")),
        Some("illust") => Some(format!("https://www.pixiv.net/artworks/{id}")),
        _ => None,
    }
}

/// 中継先が元の住所を包んでいることがある（`?url=…`）。包みを解く。
fn unwrapped_relay_target(url: &str) -> Option<String> {
    if !is_embed_relay(url) {
        return None;
    }
    let parsed = url::Url::parse(url).ok()?;
    parsed
        .query_pairs()
        .find(|(key, _)| key == "url" || key == "src")
        .map(|(_, value)| value.to_string())
        .filter(|value| {
            let lowered = value.to_ascii_lowercase();
            lowered.starts_with("http://") || lowered.starts_with("https://")
        })
}

/// 取り出した URL を、人が辿れる形へ直す。
fn resolve_embed_url(url: &str) -> String {
    pixiv_embed_target(url)
        .or_else(|| unwrapped_relay_target(url))
        .unwrap_or_else(|| url.to_string())
}

/// 埋め込みの HTML から、人が辿れる URL を1つ取り出す。
///
/// URL を持たず HTML だけを返す埋め込みがある。カードを組めないからと
/// 捨てていたが、その HTML の中には元のページの宛先が書いてある。
///
/// 宛先が中継先しか無いこともある（iframely は元の住所を持たせず、番号だけで
/// カードを配る）。**その番号も残す** ―― 開けば元のカードに辿り着くので、
/// 何も無いより辿れる。呼び手が `is_embed_relay` で見分けて、そう名乗る。
pub fn first_public_url_in_html(html: &str) -> Option<String> {
    let mut from_src: Option<String> = None;
    let mut relay: Option<String> = None;
    for captures in HTML_EMBED_URL.captures_iter(html) {
        let Some(raw) = captures.get(2) else { continue };
        let decoded = raw
            .as_str()
            .replace("&amp;", "&")
            .replace("&#39;", "'")
            .replace("&quot;", "\"");
        let url = resolve_embed_url(&decoded);
        if is_embed_relay(&url) {
            relay.get_or_insert(url);
            continue;
        }
        if captures
            .get(1)
            .is_some_and(|kind| kind.as_str().eq_ignore_ascii_case("href"))
        {
            return Some(url);
        }
        from_src.get_or_insert(url);
    }
    from_src.or(relay)
}

/// 本文に置くリンクカード1枚。
///
/// 宛先を確かめられたものだけが押せるカードになり、確かめられないものは
/// 同じ姿のまま押せない札になる。**消してしまうと、そこに何かが貼られて
/// いた事実ごと失われる。**
fn link_card_html(
    href: Option<&str>,
    provider: &str,
    kicker: &str,
    title: &str,
    meta: &str,
) -> String {
    let brand = match provider {
        "fanbox" => "F",
        _ => "↗",
    };
    let body = format!(
        r##"<span class="link-card-brand">{}</span>
                                <span class="link-card-info">
                                    <span class="link-card-kicker">{}</span>
                                    <span class="link-card-title">{}</span>
                                    <span class="link-card-host">{}</span>
                                </span>"##,
        brand,
        escape_html(kicker),
        escape_html(title),
        escape_html(meta)
    );
    let card_class = if provider == "fanbox" {
        "novel-link-card novel-link-card--fanbox"
    } else {
        "novel-link-card"
    };
    match href {
        Some(href) => format!(
            r##"<a href="{href}" target="_blank" rel="noopener noreferrer" class="{card_class}" data-provider="{provider}">
                                {body}
                                <span class="link-card-arrow">↗</span>
                            </a>"##
        ),
        None => format!(
            r##"<div class="{card_class} novel-link-card--plain" data-provider="{provider}">
                                {body}
                            </div>"##
        ),
    }
}

/// 本文を pixiv の改ページで割る。
///
/// 読書画面と EPUB が**同じ見分け方**を使うための一点。片方が正規表現で
/// もう片方が完全一致だったころは、`[[newpage]]` と書かれた作品が、読むと
/// ページが分かれ、本にすると 1 ページに融合していた。
pub fn split_pixiv_pages(text: &str) -> Vec<&str> {
    RE_NEWPAGE.split(text).collect()
}

/// 編集画面で足した区切り線を、本文の記法として表す印。
///
/// pixiv 本来の記法には区切り線が無いので、取り込んだ本文には現れない。
/// 反映済みの編集を EPUB へ渡すときだけ使う。
pub const EDITOR_SEPARATOR_NOTATION: &str = "[piep:separator]";

/// 傍点の本文と記号は HTML エスケープ済み。文字参照は一文字として扱う。
/// ruby を使うと携帯の安全な HTML と EPUB のどちらでも任意の一文字を保持できる。
pub fn pixiv_emphasis_html(base: &str, mark: &str) -> Option<String> {
    let base = base.trim();
    let mark = mark.trim();
    if base.is_empty() || ESCAPED_CHAR.find_iter(mark).count() != 1 {
        return None;
    }
    let count = ESCAPED_CHAR.find_iter(base).count();
    let marks = mark.repeat(count);
    let result = format!(
        r#"<span class="pixiv-emphasis" data-mark="{mark}"><ruby>{base}<rt>{marks}</rt></ruby></span>"#
    );
    Some(result)
}

/// 行内記法 ―― ルビ・傍点・装飾・ページ内移動・外部リンク ―― を HTML へ開く。
///
/// 取り込みと、編集した本文の書き戻しの**両方**がここを通る。編集画面が扱う
/// のは記法のままの文字列なので、書いたルビはそのまま読書画面と EPUB に効く。
/// 開くだけの片道だったころは、編集画面を一度開くと `[[rb:漢字>かんじ]]` が
/// 「漢字かんじ」という地の文になり、外部リンクは宛先を失っていた。
///
/// 受け取るのは **エスケープ済み** の文字列。記法の `>` は `&gt;` になって
/// いるので、正規表現もそちらでマッチする。
pub fn expand_pixiv_inline_notation(escaped_html: &str) -> String {
    let html = INLINE_NOTATION.replace_all(escaped_html, |captures: &regex::Captures<'_>| {
        if let Some(base) = captures.name("base") {
            return pixiv_emphasis_html(base.as_str(), &captures["mark"])
                .unwrap_or_else(|| captures[0].to_string());
        }
        if let Some(kanji) = captures.name("kanji") {
            return format!(
                "<ruby>{}<rt>{}</rt></ruby>",
                kanji.as_str(),
                &captures["kana"]
            );
        }
        if let Some(title) = captures.name("title") {
            let url = &captures["url"];
            let novel_url =
                RE_NOVEL_SCHEME.replace_all(url, "https://www.pixiv.net/novel/show.php?id=$id");
            let public_url =
                RE_ILLUST_SCHEME.replace_all(&novel_url, "https://www.pixiv.net/artworks/$id");
            let title =
                LINK_TITLE_RUBY.replace_all(title.as_str(), "<ruby>$kanji<rt>$kana</rt></ruby>");
            return format!(
                r#"<a href="{}" target="_blank" rel="noopener noreferrer">{}</a>"#,
                public_url, title
            );
        }
        let page = &captures["page"];
        format!(r##"<a href="#" class="jump-link" data-page="{page}">{page}ページへ</a>"##)
    });
    expand_pixiv_styles(&html)
}

/// 太字と斜体を開く。取得元は範囲を選んで装飾を付けるので、ルビや傍点、別の装飾を含む範囲も
/// ありうる。ほかの行内記法を先に開いた HTML を受け取る。
pub fn expand_pixiv_styles(html: &str) -> String {
    let mut html = html.to_owned();
    for _ in 0..MAX_STYLE_DEPTH {
        let mut opened = false;
        let next = STYLE_NOTATION.replace_all(&html, |captures: &regex::Captures<'_>| {
            let (Some(style), Some(inner)) = (captures.name("style"), captures.name("inner"))
            else {
                return captures[0].to_owned();
            };
            opened = true;
            let (tag, class) = match style.as_str() {
                "b" => ("b", "pixiv-bold"),
                _ => ("i", "pixiv-italic"),
            };
            format!(r#"<{tag} class="{class}">{}</{tag}>"#, inner.as_str())
        });
        if !opened {
            break;
        }
        html = next.into_owned();
    }
    html
}

/// 読み込み済みの値から組む。呼び出し側が値へ手を入れたあとで使う。
pub fn parse_pixiv_value_to_html(v: &serde_json::Value, assets: &[AssetEntry]) -> String {
    // 本文テキストの抽出 (あらゆるネスト位置から発掘)
    let text = v
        .get("text")
        .or_else(|| v.get("novel").and_then(|n| n.get("text")))
        .or_else(|| v.get("detail").and_then(|d| d.get("text")))
        .and_then(|t| t.as_str())
        .unwrap_or("");

    if text.is_empty() {
        return String::new();
    }

    let mut html = String::new();
    let mut cursor = 0;
    for reference in image_references(text) {
        html.push_str(&render_pixiv_text(&text[cursor..reference.range.start]));
        html.push_str(&render_pixiv_image(&reference, assets));
        cursor = reference.range.end;
    }
    html.push_str(&render_pixiv_text(&text[cursor..]));
    html.replace("\n", "<br />\n")
}

fn render_pixiv_text(text: &str) -> String {
    let html = expand_pixiv_inline_notation(&escape_html(text));
    let html = RE_CHAPTER.replace_all(&html, "<h2>$title</h2>");
    let html = RE_NEWPAGE.replace_all(&html, "<!-- newpage -->");
    let html = RE_NOVEL_SCHEME.replace_all(&html, "https://www.pixiv.net/novel/show.php?id=$id");
    RE_ILLUST_SCHEME
        .replace_all(&html, "https://www.pixiv.net/artworks/$id")
        .into_owned()
}

fn render_pixiv_image(reference: &ImageReference<'_>, assets: &[AssetEntry]) -> String {
    let raw = escape_html(reference.raw);
    let missing = |reason| missing_image_html(reference.raw, Some(reason));
    let Some(target) = reference.target else {
        return missing("参照形式を確認してください");
    };

    let name = target.asset_stem();
    let prefixed_name = format!("illust_{name}");
    let alternative_name = match target {
        ImageTarget::Uploaded { id } => Some(id.to_string()),
        ImageTarget::Illustration { id, page } => {
            page.map(|page| format!("{id}-{page}_p{}", page - 1))
        }
    };
    let found_asset = assets.iter().find(|asset| {
        let stem = std::path::Path::new(&asset.filename)
            .file_stem()
            .and_then(|value| value.to_str());
        stem.is_some_and(|stem| {
            stem == name || stem == prefixed_name || Some(stem) == alternative_name.as_deref()
        })
    });
    let Some(asset) = found_asset else {
        return missing("見つかりません");
    };
    let alt_id = match target {
        ImageTarget::Uploaded { id } => id,
        ImageTarget::Illustration { .. } => &raw,
    };
    format!(
        r#"<img class="novel-image" data-image-reference="{raw}" data-local-path="{}" alt="image_{alt_id}" />"#,
        escape_html(&asset.local_path)
    )
}

/// 添付ファイルの記述に対応するアセットを探す。
///
/// 名前は保存時に安全な形へ均されているので、そちらへ合わせてから比べる。
/// **`id` が空のときに道の部分一致へ落ちてはいけない。** どんな道も空文字列を
/// 含むので、無関係な最初の添付が拾われる。
pub fn find_file_asset<'a>(
    assets: &'a [AssetEntry],
    id: &str,
    full_name: &str,
) -> Option<&'a AssetEntry> {
    let sanitized = piep_storage::filename::sanitize_filename(full_name);
    assets.iter().find(|asset| {
        asset.filename == sanitized || (!id.is_empty() && asset.local_path.contains(id))
    })
}

/// 取得できなかった画像の札。`reference` はエスケープ前の参照。
///
/// `reason` は括弧に入れて後ろに付ける。取り込んだ本文は理由を持ち、
/// 編集で足した画像の札は参照だけを出す。
pub(crate) fn missing_image_html(reference: &str, reason: Option<&str>) -> String {
    let reference = escape_html(reference);
    let reason = reason
        .map(|reason| format!("（{reason}）"))
        .unwrap_or_default();
    format!(
        r#"<div class="missing-image-placeholder" role="note" data-image-reference="{reference}" data-image-missing="true">取得できなかった画像 {reference}{reason}</div>"#
    )
}

/// ファイルの大きさ。画面のほかの所（`shared/format.ts` の `formatBytes`）と同じ書き方にする。
fn file_size_label(size: i64) -> String {
    if size < 1 {
        return "0 B".into();
    }
    if size < 1024 {
        return format!("{size} B");
    }
    let mut value = size as f64 / 1024.0;
    let mut unit = "KB";
    for next in ["MB", "GB"] {
        if value < 1024.0 {
            break;
        }
        value /= 1024.0;
        unit = next;
    }
    let text = format!("{value:.1}");
    format!("{} {unit}", text.strip_suffix(".0").unwrap_or(&text))
}

/// FANBOX の添付ファイルの枠。手元に無ければ「見つかりません」の札にする。
///
/// 本文ブロックの添付と、添付だけの投稿の `files` が同じ枠を使う。
fn file_attachment_html(assets: &[AssetEntry], id: &str, full_name: &str, size: i64) -> String {
    match find_file_asset(assets, id, full_name) {
        Some(asset) => format!(
            r##"<div class="novel-file-attachment" data-local-path="{}">
                            <span class="file-icon">📎</span>
                            <div class="file-info">
                                <span class="file-name">{}</span>
                                <span class="file-size">{}</span>
                            </div>
                        </div>"##,
            escape_html(&asset.local_path),
            escape_html(full_name),
            file_size_label(size)
        ),
        None => format!(
            r#"<div class="missing-file-placeholder">ファイル {}(見つかりません)</div>"#,
            escape_html(full_name)
        ),
    }
}

/// 読み込み済みの値から組む。呼び出し側が値へ手を入れたあとで使う。
pub fn parse_fanbox_value_to_html(v: &serde_json::Value, assets: &[AssetEntry]) -> String {
    use crate::fanbox_post::{self, BlockKind, PostContent};

    let post = fanbox_post::post_or_self(v);
    let (body, blocks) = match fanbox_post::content(post) {
        PostContent::Text(text) => return escape_html(text).replace("\n", "<br />\n"),
        PostContent::Body { body, blocks } => (body, blocks),
        PostContent::Empty => return String::new(),
    };

    // image/file 投稿は text と配列を併せ持つ。text だけを返してしまうと、
    // 正常に保存済みの画像・添付が閲覧画面から消える。
    let Some(blocks) = blocks else {
        let mut parts = Vec::new();
        if let Some(text) = fanbox_post::text(body) {
            let escaped = escape_html(text).replace("\n", "<br />\n");
            if !escaped.trim().is_empty() {
                parts.push(escaped);
            }
        }
        if let Some(images) = body.get("images").and_then(|value| value.as_array()) {
            for image in images {
                let image_id = image
                    .get("id")
                    .and_then(|value| value.as_str())
                    .unwrap_or("");
                let found = assets.iter().find(|asset| {
                    (!image_id.is_empty()
                        && (std::path::Path::new(&asset.filename)
                            .file_stem()
                            .and_then(|stem| stem.to_str())
                            == Some(image_id)))
                        || image
                            .get("localPath")
                            .and_then(|value| value.as_str())
                            .is_some_and(|path| {
                                asset.local_path.ends_with(path.trim_start_matches("./"))
                            })
                });
                parts.push(match found {
                    Some(asset) => format!(
                        r#"<img class="novel-image" data-image-reference="{}" data-local-path="{}" alt="image_{}" />"#,
                        escape_html(image_id),
                        escape_html(&asset.local_path),
                        escape_html(image_id)
                    ),
                    None => missing_image_html(image_id, Some("見つかりません")),
                });
            }
        }
        if let Some(files) = body.get("files").and_then(|value| value.as_array()) {
            for file in files {
                let id = file
                    .get("id")
                    .and_then(|value| value.as_str())
                    .unwrap_or("");
                let name = file
                    .get("name")
                    .and_then(|value| value.as_str())
                    .unwrap_or("添付ファイル");
                let extension = file
                    .get("extension")
                    .and_then(|value| value.as_str())
                    .unwrap_or("");
                let full_name = if extension.is_empty() {
                    name.to_string()
                } else {
                    format!("{name}.{extension}")
                };
                let size = file
                    .get("size")
                    .and_then(|value| value.as_i64())
                    .unwrap_or(0);
                parts.push(file_attachment_html(assets, id, &full_name, size));
            }
        }
        return parts.join("\n");
    };

    let mut html_parts = Vec::new();
    let num_blocks = blocks.len();

    for (i, block) in blocks.iter().enumerate() {
        let part = match fanbox_post::block_kind(block) {
            BlockKind::Heading => {
                let text = fanbox_post::text(block).unwrap_or_default();
                let escaped = escape_html(text);
                format!("<h2>{}</h2>", escaped)
            }
            BlockKind::Paragraph => parse_fanbox_paragraph(block),
            BlockKind::Image => {
                let image_id = block
                    .get("imageId")
                    .and_then(|id| id.as_str())
                    .unwrap_or("");
                // アセット配列から対応する画像を検索 (ファイル名やローカルパスに画像IDが含まれているか)
                let found_asset = assets.iter().find(|a| {
                    !image_id.is_empty()
                        && (std::path::Path::new(&a.filename)
                            .file_stem()
                            .and_then(|stem| stem.to_str())
                            == Some(image_id))
                });
                // `imageId` は応答の文字列そのまま。pixiv 側と違って数字とは
                // 限らないので、他の値と同じように通してから埋める。
                let safe_image_id = escape_html(image_id);
                if let Some(asset) = found_asset {
                    format!(
                        r#"<img class="novel-image" data-image-reference="{}" data-local-path="{}" alt="image_{}" />"#,
                        safe_image_id,
                        escape_html(&asset.local_path),
                        safe_image_id
                    )
                } else {
                    missing_image_html(image_id, Some("見つかりません"))
                }
            }
            BlockKind::File => {
                let file_id = block.get("fileId").and_then(|id| id.as_str()).unwrap_or("");
                let file_info = post
                    .get("body")
                    .and_then(|b| b.get("fileMap"))
                    .and_then(|m| m.get(file_id));

                let (original_name, file_size) = if let Some(info) = file_info {
                    let name = info.get("name").and_then(|n| n.as_str()).unwrap_or("file");
                    let ext = info.get("extension").and_then(|e| e.as_str()).unwrap_or("");
                    let size = info.get("size").and_then(|s| s.as_i64()).unwrap_or(0);
                    let full_name = if ext.is_empty() {
                        name.to_string()
                    } else {
                        format!("{}.{}", name, ext)
                    };
                    (full_name, size)
                } else {
                    ("添付ファイル".to_string(), 0)
                };

                file_attachment_html(assets, file_id, &original_name, file_size)
            }
            BlockKind::UrlEmbed => 'url_embed: {
                let embed_id = block
                    .get("urlEmbedId")
                    .and_then(|id| id.as_str())
                    .unwrap_or("");
                let embed_info = post
                    .get("body")
                    .and_then(|b| b.get("urlEmbedMap").or_else(|| b.get("url_embed_map")))
                    .or_else(|| post.get("urlEmbedMap"))
                    .or_else(|| post.get("url_embed_map"))
                    .and_then(|m| m.get(embed_id));

                if let Some(info) = embed_info {
                    let embed_type = info.get("type").and_then(|t| t.as_str());
                    // 投稿・作者の宛先は、検査を通った ID から公開 URL を組み立てる。
                    let url = match embed_type {
                        Some("fanbox.post") => {
                            let post_id = info["postInfo"]["id"].as_str().unwrap_or("");
                            let creator_id = info["postInfo"]["creatorId"].as_str().unwrap_or("");
                            (validate_creator_id(creator_id).is_ok()
                                && validate_post_id(post_id).is_ok())
                            .then(|| format!("https://{creator_id}.fanbox.cc/posts/{post_id}"))
                        }
                        Some("fanbox.creator") => {
                            let creator_id = info
                                .get("profile")
                                .and_then(|profile| profile.get("creatorId"))
                                .or_else(|| info.get("creatorId"))
                                .and_then(|value| value.as_str())
                                .unwrap_or("");
                            validate_creator_id(creator_id)
                                .is_ok()
                                .then(|| format!("https://{creator_id}.fanbox.cc"))
                        }
                        _ => Some(info["url"].as_str().unwrap_or("").to_string()),
                    };
                    let Some(mut url) = url else {
                        break 'url_embed link_card_html(
                            None,
                            "web",
                            "外部リンク",
                            "リンク先の分からない埋め込み",
                            "外部リンク",
                        );
                    };

                    // URL を持たず HTML だけを返す埋め込みがある。その HTML の
                    // 中には元のページの宛先が書いてあるので、そこから拾う。
                    if url.trim().is_empty() {
                        if let Some(html) = info.get("html").and_then(|value| value.as_str()) {
                            if let Some(found) = first_public_url_in_html(html) {
                                url = found;
                            }
                        }
                    }

                    // FANBOX は埋め込みに、作者専用の管理画面の URL を返すことがある。
                    // 保存する文書は必ず公開の投稿 URL を指すようにする。
                    if url.contains(".fanbox.cc/manage/posts/") {
                        url = url.replace(".fanbox.cc/manage/posts/", ".fanbox.cc/posts/");
                    }

                    // 通せない相手は押せるリンクにしない。ただし**カードごと
                    // 消しはしない** ―― そこに何かが貼られていた事実まで
                    // 失われると、読み手は本文が欠けたことにも気づけない。
                    let safe_url = safe_link_href(&url);
                    let via_relay = is_embed_relay(&url);
                    let host = info
                        .get("host")
                        .and_then(|h| h.as_str())
                        .filter(|value| !value.trim().is_empty())
                        .map(|s| s.to_string())
                        .or_else(|| {
                            url::Url::parse(&url)
                                .ok()
                                .and_then(|u| u.host_str().map(|h| h.to_string()))
                        })
                        .unwrap_or_else(|| "外部リンク".to_string());
                    let title = info
                        .get("postInfo")
                        .and_then(|pi| pi.get("title"))
                        .and_then(|t| t.as_str())
                        .map(|s| s.to_string())
                        .or_else(|| {
                            info.get("title")
                                .and_then(|t| t.as_str())
                                .map(|s| s.to_string())
                        })
                        .filter(|value| !value.trim().is_empty())
                        .unwrap_or_else(|| {
                            if url.trim().is_empty() {
                                "リンク先の分からない埋め込み".to_string()
                            } else if via_relay {
                                // 取得元は宛先を持たず、カードを配る番号だけを
                                // 保存している。開けば元のカードに着くので、
                                // その通りに名乗る ―― 宛先を知っているふりも、
                                // 何も無いふりもしない。
                                "外部サイトの埋め込み（開くと元のカードへ）".to_string()
                            } else {
                                url.clone()
                            }
                        });

                    let is_fanbox = host == "fanbox.cc"
                        || host.ends_with(".fanbox.cc")
                        || matches!(embed_type, Some("fanbox.post" | "fanbox.creator"));
                    let creator_name = info
                        .get("postInfo")
                        .and_then(|post| post.get("user"))
                        .and_then(|user| user.get("name"))
                        .and_then(|value| value.as_str())
                        .unwrap_or("");
                    let fee = info
                        .get("postInfo")
                        .and_then(|post| post.get("feeRequired"))
                        .and_then(|value| value.as_i64())
                        .unwrap_or(0);
                    let meta = match (fee > 0, creator_name.is_empty()) {
                        (true, false) => format!("¥{} · {}", fee, creator_name),
                        (true, true) => format!("¥{}", fee),
                        (false, false) => creator_name.to_string(),
                        (false, true) => host.clone(),
                    };
                    link_card_html(
                        safe_url.as_deref(),
                        if is_fanbox { "fanbox" } else { "web" },
                        if is_fanbox {
                            "pixivFANBOX"
                        } else {
                            "外部リンク"
                        },
                        &title,
                        &meta,
                    )
                } else {
                    String::new()
                }
            }
            // 動画・音源・フォームの埋め込み。URL は保存された JSON に書かれて
            // いないので、提供元と id から組み直す。組み直せない提供元でも、
            // 何が貼られていたかは残す。
            BlockKind::Embed => {
                let embed_id = block
                    .get("embedId")
                    .and_then(|id| id.as_str())
                    .unwrap_or("");
                let embed_info = body
                    .get("embedMap")
                    .or_else(|| body.get("embed_map"))
                    .or_else(|| post.get("embedMap"))
                    .or_else(|| post.get("embed_map"))
                    .and_then(|m| m.get(embed_id));

                match embed_info {
                    Some(info) => {
                        let provider = info
                            .get("serviceProvider")
                            .or_else(|| info.get("service_provider"))
                            .and_then(|value| value.as_str())
                            .unwrap_or("");
                        let content_id = info
                            .get("contentId")
                            .or_else(|| info.get("content_id"))
                            .and_then(|value| value.as_str())
                            .unwrap_or("");
                        let url = embed_service_url(provider, content_id);
                        let safe_url = url.as_deref().and_then(safe_link_href);
                        let label = embed_service_label(provider);
                        let title = match &url {
                            Some(url) => url.clone(),
                            None if content_id.trim().is_empty() => label.clone(),
                            None => content_id.trim().to_string(),
                        };
                        link_card_html(safe_url.as_deref(), "web", &label, &title, "埋め込み")
                    }
                    None => String::new(),
                }
            }
            // piep が差し込んだ印。添付から取り込んだ本文の前に一行だけ置く。
            // 取り込みは piep がやったことであって作者が書いたことではないので、
            // どこから来た文章なのかを読み手に伝える。
            BlockKind::AttachmentNotice => {
                let file_name = block
                    .get("fileName")
                    .and_then(|value| value.as_str())
                    .unwrap_or("添付ファイル");
                // 取り出せなかったとき。**黙って 📎 の箱だけを残さない。**
                // 何も書かないと、本文が入っているのに空に見える作品と、
                // 本当に音源しか無い作品が、読み手には同じ顔になる。
                if let Some(reason) = block.get("error").and_then(|value| value.as_str()) {
                    format!(
                        r#"<div class="attachment-notice attachment-notice--failed">添付ファイル「{}」から本文を取り込めませんでした。{}</div>"#,
                        escape_html(file_name),
                        escape_html(reason)
                    )
                } else {
                    let pages = block.get("pageCount").and_then(|value| value.as_u64());
                    let chars = block.get("charCount").and_then(|value| value.as_u64());
                    // 紙面を持たない添付（テキストファイル）にページ数は無い。
                    let scale = match (pages, chars) {
                        (Some(pages), Some(chars)) if pages > 0 => {
                            format!("（{pages}ページ・{chars}文字）")
                        }
                        (_, Some(chars)) => format!("（{chars}文字）"),
                        _ => String::new(),
                    };
                    // 段落の区切りが推定なのは、行の形から組み直したときだけである。
                    // 構造ツリーの切れ目も、テキストファイルの改行も、作者が書いた
                    // ものである。同じ顔で出すと、推定を作者の意図として読ませる。
                    let confidence = match block.get("method").and_then(|value| value.as_str()) {
                        Some("tagged" | "text") => "",
                        _ => "段落の区切りは行の形からの推定です。",
                    };
                    // 読み取った字は間違うことがある。作者の誤字と取り違えられないように伝える。
                    let count = |key: &str| {
                        let count = block.get(key).and_then(|value| value.as_u64());
                        count.filter(|count| *count > 0)
                    };
                    let recognized = count("recognizedPages").map_or(String::new(), |pages| {
                        format!("{pages}ページは画像から読み取ったので、字の間違いがあるかもしれません。")
                    });
                    let unread = count("unreadPages").map_or(String::new(), |pages| {
                        format!("{pages}ページは、画像になっているなどの理由で文字を読み取れていません。")
                    });
                    // 原本へ戻る道。**取り込んだ本文だけを置いて原本を隠すと、
                    // 引き比べられない。** 図版のある PDF では、紙面にあって本文に
                    // 出てこないものがある。
                    let original = match block.get("localPath").and_then(|value| value.as_str()) {
                        Some(path) if !path.is_empty() => format!(
                            r#" <button type="button" class="attachment-original" data-local-path="{}" data-file-name="{}">原本を見る</button>"#,
                            escape_html(path),
                            escape_html(file_name)
                        ),
                        _ => String::new(),
                    };
                    format!(
                        r#"<div class="attachment-notice">添付ファイル「{}」から取り込んだ本文{}{}{}{}{}</div>"#,
                        escape_html(file_name),
                        scale,
                        confidence,
                        recognized,
                        unread,
                        original
                    )
                }
            }
            BlockKind::Other(block_type) => {
                // 知らないブロックでも、文字を持っているなら本文として出す。
                // 「表示できません」の札だけを置いていたころは、取得元が種類を
                // 増やすたびに、読める本文が札に置き換わっていた。
                if fanbox_post::text(block).is_some_and(|text| !text.trim().is_empty()) {
                    parse_fanbox_paragraph(block)
                } else {
                    format!(
                        r#"<div class="fallback-block">この形式のブロック（{}）は表示できません。</div>"#,
                        escape_html(block_type)
                    )
                }
            }
        };

        if !part.is_empty() {
            html_parts.push(part.clone());
        }

        // 最後のブロック以外は、ブロック同士を <br /> で繋ぐ
        let is_last_block = i == num_blocks - 1;
        if !part.is_empty() && part != "<br />" && !is_last_block {
            html_parts.push("<br />".to_string());
        }
    }

    // この印は送信を区切るための内部のもので、HTML をページに分けると消える。
    // これで読む画面は、投稿全体を1回の IPC で受け取らず、まとまった数の
    // FANBOX のブロックだけを要求できる。
    html_parts.join("\n<!-- content-block -->\n")
}

/// FANBOX の段落本文に太字とリンクを付ける。
fn parse_fanbox_paragraph(block: &serde_json::Value) -> String {
    let raw_text = crate::fanbox_post::text(block).unwrap_or_default();
    if raw_text.is_empty() {
        return "<br />".to_string();
    }

    let mut result_html = String::new();
    let chars: Vec<char> = raw_text.chars().collect();

    // FANBOX の `offset` / `length` は JS の文字列の添字、つまり **UTF-16 の
    // 単位** である。Rust の `char` はコードポイントなので、絵文字のように
    // UTF-16 で2つぶんを占める文字が混ざると、そこから先が1文字ずつずれる。
    // ずれても例外にはならないぶん、太字やリンクが隣の文字に掛かった本文が
    // 黙って保存されていた。
    //
    // 文字ごとの UTF-16 位置を先に並べておき、取得元の添字はここを引いて
    // `chars` の位置へ直す。
    let mut utf16_positions: Vec<usize> = Vec::with_capacity(chars.len() + 1);
    let mut utf16_len = 0usize;
    for character in &chars {
        utf16_positions.push(utf16_len);
        utf16_len += character.len_utf16();
    }
    utf16_positions.push(utf16_len);
    let position_of = |utf16_offset: usize| -> usize {
        // 本文の外へ出た位置は末尾へ寄せる。捨てると閉じタグだけが消え、
        // 開いたままのタグが以降の本文を飲み込む。
        let bounded = utf16_offset.min(utf16_len);
        match utf16_positions.binary_search(&bounded) {
            Ok(index) => index,
            // サロゲートの途中を指していたら、その文字の頭へ寄せる。
            Err(index) => index.saturating_sub(1),
        }
    };

    struct Span {
        start: usize,
        end: usize,
        open: String,
        close: &'static str,
    }

    let mut spans = Vec::new();
    let mut add_span = |offset: usize, length: usize, open: String, close: &'static str| {
        let start = position_of(offset);
        let end = position_of(offset.saturating_add(length));
        if start < end {
            spans.push(Span {
                start,
                end,
                open,
                close,
            });
        }
    };

    if let Some(styles) = block.get("styles").and_then(|s| s.as_array()) {
        for style in styles {
            let style_type = style.get("type").and_then(|t| t.as_str()).unwrap_or("");
            let offset = style.get("offset").and_then(|o| o.as_u64()).unwrap_or(0) as usize;
            let length = style.get("length").and_then(|l| l.as_u64()).unwrap_or(0) as usize;

            if style_type == "bold" {
                add_span(offset, length, "<b>".to_string(), "</b>");
            }
        }
    }

    if let Some(links) = block.get("links").and_then(|l| l.as_array()) {
        for link in links {
            let url = link.get("url").and_then(|u| u.as_str()).unwrap_or("");
            let offset = link.get("offset").and_then(|o| o.as_u64()).unwrap_or(0) as usize;
            let length = link.get("length").and_then(|l| l.as_u64()).unwrap_or(0) as usize;

            // 通せない相手はリンクにしない。文字は本文に残る。
            let Some(safe_url) = safe_link_href(url) else {
                continue;
            };
            add_span(
                offset,
                length,
                format!(
                    r#"<a href="{}" target="_blank" rel="noopener noreferrer">"#,
                    safe_url
                ),
                "</a>",
            );
        }
    }

    // 始点が同じなら終点が後の範囲を外側に置く。同じ範囲では太字を先に開く。
    spans.sort_by_key(|span| (span.start, Reverse(span.end)));
    let mut end_positions: Vec<_> = spans.iter().map(|span| span.end).collect();
    end_positions.sort_unstable();
    end_positions.dedup();
    let mut endings = end_positions.into_iter().peekable();
    let mut starting = spans.iter().peekable();
    let mut opened: Vec<&Span> = Vec::new();

    for (position, character) in chars.into_iter().map(Some).chain([None]).enumerate() {
        if endings.next_if_eq(&position).is_some() {
            let first_ending = opened
                .iter()
                .position(|span| span.end == position)
                .expect("終点に達した範囲は開いている");
            // 終点に達した範囲の内側を逆順に閉じ、続く範囲だけを元の順で開き直す。
            for span in opened[first_ending..].iter().rev() {
                result_html.push_str(span.close);
            }
            opened.retain(|span| span.end != position);
            for span in &opened[first_ending..] {
                result_html.push_str(&span.open);
            }
        }
        while let Some(span) = starting.next_if(|span| span.start == position) {
            result_html.push_str(&span.open);
            opened.push(span);
        }

        if let Some(c) = character {
            match c {
                '&' => result_html.push_str("&amp;"),
                '<' => result_html.push_str("&lt;"),
                '>' => result_html.push_str("&gt;"),
                '"' => result_html.push_str("&quot;"),
                '\'' => result_html.push_str("&#x27;"),
                _ => result_html.push(c),
            }
        }
    }

    result_html = result_html.replace("\n", "<br />\n");
    result_html
}

#[cfg(test)]
mod tests {
    use super::{file_attachment_html, missing_image_html, safe_link_href};
    use crate::AssetEntry;

    #[test]
    fn only_the_host_decides_whether_an_embed_is_a_relay() {
        assert!(super::is_embed_relay("https://cdn.iframe.ly/abc"));
        assert!(super::is_embed_relay("https://embed.ly/x"));
        assert!(!super::is_embed_relay(
            "https://example.com/embed.ly?from=iframely"
        ));
        assert!(!super::is_embed_relay("https://notembed.ly/x"));
    }

    #[test]
    fn ruby_in_a_link_title_remains_formatted() {
        let body =
            serde_json::json!({"text": "[[jumpuri:[[rb:漢字>かんじ]]>https://example.com/]]"});
        let html = super::parse_pixiv_value_to_html(&body, &[]);
        assert!(
            html.contains("<ruby>漢字<rt>かんじ</rt></ruby></a>"),
            "{html}"
        );
    }

    #[test]
    fn style_notation_in_a_link_address_does_not_create_html_inside_the_attribute() {
        let body = serde_json::json!({"text": "[[jumpuri:続き>https://example.com/[b:x]/end]]"});
        let html = super::parse_pixiv_value_to_html(&body, &[]);
        assert!(
            html.contains(r#"href="https://example.com/[b:x]/end""#),
            "{html}"
        );
        assert!(!html.contains("<b "), "{html}");
    }

    #[test]
    fn pixiv_app_links_become_clickable_public_links() {
        let body = serde_json::json!({"text": "[[jumpuri:続き>pixiv://novels/123]]"});
        let html = super::parse_pixiv_value_to_html(&body, &[]);
        let edited = super::expand_pixiv_inline_notation(&super::escape_html(
            "[[jumpuri:続き>pixiv://novels/123]]",
        ));
        assert!(
            edited.contains("href=\"https://www.pixiv.net/novel/show.php?id=123\""),
            "{edited}"
        );
        assert!(
            html.contains("href=\"https://www.pixiv.net/novel/show.php?id=123\""),
            "{html}"
        );
        assert!(html.contains(">続き</a>"), "{html}");
    }

    #[test]
    fn styles_open_around_ruby_emphasis_and_other_styles_but_not_inside_link_targets() {
        let html = |text: &str| expand_pixiv_inline_notation(&escape_html(text));
        assert_eq!(
            html("[b:前[[rb:漢字 > かんじ]]後]"),
            r#"<b class="pixiv-bold">前<ruby>漢字<rt>かんじ</rt></ruby>後</b>"#
        );
        assert_eq!(
            html("[i:[b:内]外]"),
            r#"<i class="pixiv-italic"><b class="pixiv-bold">内</b>外</i>"#
        );
        assert!(html("[b:[[emphasismark:点>﹅]]]").starts_with(r#"<b class="pixiv-bold"><span"#));
        // 閉じていないものと、行をまたぐものは文字のまま。
        assert_eq!(html("[b:[i:内]"), r#"[b:<i class="pixiv-italic">内</i>"#);
        assert_eq!(html("[b:一\n二]"), "[b:一\n二]");
        let link = html("[b:[[jumpuri:続き > https://example.com/[b:x]/end]]]");
        assert!(
            link.starts_with(r#"<b class="pixiv-bold"><a href="https://example.com/[b:x]/end""#)
        );
        assert!(link.ends_with("続き</a></b>"));
    }

    #[test]
    fn pixiv_emphasis_bold_and_italic_are_rendered_without_losing_text() {
        let body =
            serde_json::json!({"text": "前[[emphasismark:裏地 > ﹅]]と[b:太字]と[i:斜体]後"});
        let html = super::parse_pixiv_value_to_html(&body, &[]);
        assert!(html.contains("<ruby>裏地<rt>﹅﹅</rt></ruby>"), "{html}");
        assert!(html.contains(r#"<b class="pixiv-bold">太字</b>"#), "{html}");
        assert!(
            html.contains(r#"<i class="pixiv-italic">斜体</i>"#),
            "{html}"
        );
        assert!(!html.contains("[[emphasismark:"), "{html}");
    }

    #[test]
    fn emphasis_escapes_html_and_keeps_invalid_marks_literal() {
        let body =
            serde_json::json!({"text": "[[emphasismark:A&B > <]] [[emphasismark:本文>二文字]]"});
        let html = super::parse_pixiv_value_to_html(&body, &[]);
        assert!(
            html.contains("<ruby>A&amp;B<rt>&lt;&lt;&lt;</rt></ruby>"),
            "{html}"
        );
        assert!(html.contains("[[emphasismark:本文&gt;二文字]]"), "{html}");
    }

    /// 札と添付の枠は、まとめる前の各経路と一字一句同じ HTML を出す。
    #[test]
    fn shared_parts_keep_the_exact_markup() {
        assert_eq!(
            missing_image_html("[uploadedimage:<1>]", Some("見つかりません")),
            r#"<div class="missing-image-placeholder" role="note" data-image-reference="[uploadedimage:&lt;1&gt;]" data-image-missing="true">取得できなかった画像 [uploadedimage:&lt;1&gt;]（見つかりません）</div>"#
        );
        assert_eq!(
            missing_image_html("ref", None),
            r#"<div class="missing-image-placeholder" role="note" data-image-reference="ref" data-image-missing="true">取得できなかった画像 ref</div>"#
        );
        assert_eq!(
            file_attachment_html(&[], "f1", "a&b.zip", 2048),
            r#"<div class="missing-file-placeholder">ファイル a&amp;b.zip(見つかりません)</div>"#
        );
        let assets = [AssetEntry {
            local_path: "files/a.zip".into(),
            filename: "a.zip".into(),
            id: 1,
            work_id: 1,
            asset_type: "file".into(),
            original_url: None,
            mime_type: None,
            file_size_bytes: 2048,
        }];
        assert_eq!(
            file_attachment_html(&assets, "", "a.zip", 2048),
            r##"<div class="novel-file-attachment" data-local-path="files/a.zip">
                            <span class="file-icon">📎</span>
                            <div class="file-info">
                                <span class="file-name">a.zip</span>
                                <span class="file-size">2 KB</span>
                            </div>
                        </div>"##
        );
    }

    /// 本文のリンク先は取得元から来る。書庫を復元した棚では、それを書いたのは
    /// 他人でありうる。`escape_html` は `<` や `"` を潰すだけでスキームを見ない。
    #[test]
    fn only_http_and_https_become_links() {
        assert!(safe_link_href("https://www.pixiv.net/novel/show.php?id=1").is_some());
        assert!(safe_link_href("http://example.com/").is_some());
        assert!(safe_link_href("HTTPS://EXAMPLE.COM/").is_some());

        assert_eq!(safe_link_href("javascript:alert(1)"), None);
        assert_eq!(safe_link_href("data:text/html,<script>x</script>"), None);
        assert_eq!(safe_link_href("vbscript:msgbox"), None);
        assert_eq!(safe_link_href("file:///C:/Windows/system32"), None);
        assert_eq!(safe_link_href(""), None);
        assert_eq!(safe_link_href("   "), None);
    }

    /// 制御文字を挟んでスキームを隠す形も通さない。
    #[test]
    fn control_characters_cannot_hide_the_scheme() {
        assert_eq!(safe_link_href("java\nscript:alert(1)"), None);
        assert_eq!(safe_link_href("java\tscript:alert(1)"), None);
        // 折り返しの入った本物の URL は、詰めたうえで通す。
        assert_eq!(
            safe_link_href("https://example.com/\u{0001}a").as_deref(),
            Some("https://example.com/a")
        );
    }

    /// 通した URL も、属性値として安全な形にしてから返す。
    #[test]
    fn a_passed_url_is_still_escaped_for_the_attribute() {
        let href = safe_link_href("https://example.com/?a=1&b=\"x\"").expect("http is allowed");
        assert!(!href.contains('"'));
        assert!(href.contains("&amp;"));
    }

    use super::*;

    fn fanbox_block(block: serde_json::Value) -> String {
        let json = serde_json::json!({ "body": { "blocks": [block] } });
        parse_fanbox_value_to_html(&json, &[])
    }

    const FANBOX_LINK: &str =
        r#"<a href="https://example.com/" target="_blank" rel="noopener noreferrer">"#;
    const FANBOX_OTHER_LINK: &str =
        r#"<a href="https://example.org/" target="_blank" rel="noopener noreferrer">"#;

    fn assert_fanbox_paragraph(
        text: &str,
        bolds: &[(usize, usize)],
        links: &[(usize, usize, &str)],
        expected: &str,
    ) {
        let styles: Vec<_> = bolds
            .iter()
            .map(|(offset, length)| {
                serde_json::json!({
                    "type": "bold", "offset": offset, "length": length
                })
            })
            .collect();
        let links: Vec<_> = links
            .iter()
            .map(|(offset, length, url)| {
                serde_json::json!({
                    "offset": offset, "length": length, "url": url
                })
            })
            .collect();
        let html = parse_fanbox_paragraph(&serde_json::json!({
            "text": text, "styles": styles, "links": links
        }));
        assert_eq!(html, expected);

        let mut open_tags = Vec::new();
        for tag in html.split('<').skip(1) {
            let (tag, _) = tag.split_once('>').expect("タグが閉じていない");
            match tag {
                "b" => open_tags.push("b"),
                anchor if anchor.starts_with("a ") => open_tags.push("a"),
                "/b" | "/a" => assert_eq!(open_tags.pop(), Some(&tag[1..]), "{html}"),
                "br /" => {}
                _ => panic!("予期しないタグ: {tag}"),
            }
        }
        assert!(open_tags.is_empty(), "{html}");
    }

    #[test]
    fn fanbox_bold_and_link_with_identical_ranges_are_nested() {
        assert_fanbox_paragraph(
            "abc",
            &[(0, 3)],
            &[(0, 3, "https://example.com/")],
            &format!("<b>{FANBOX_LINK}abc</a></b>"),
        );
    }

    #[test]
    fn fanbox_bold_and_link_with_shared_start_open_outer_first() {
        assert_fanbox_paragraph(
            "abc",
            &[(0, 2)],
            &[(0, 3, "https://example.com/")],
            &format!("{FANBOX_LINK}<b>ab</b>c</a>"),
        );
    }

    #[test]
    fn fanbox_bold_and_link_with_shared_end_close_inner_first() {
        assert_fanbox_paragraph(
            "abc",
            &[(0, 3)],
            &[(1, 2, "https://example.com/")],
            &format!("<b>a{FANBOX_LINK}bc</a></b>"),
        );
    }

    #[test]
    fn fanbox_link_inside_bold_stays_inside() {
        assert_fanbox_paragraph(
            "abc",
            &[(0, 3)],
            &[(1, 1, "https://example.com/")],
            &format!("<b>a{FANBOX_LINK}b</a>c</b>"),
        );
    }

    #[test]
    fn fanbox_bold_inside_link_stays_inside() {
        assert_fanbox_paragraph(
            "abc",
            &[(1, 1)],
            &[(0, 3, "https://example.com/")],
            &format!("{FANBOX_LINK}a<b>b</b>c</a>"),
        );
    }

    #[test]
    fn fanbox_crossing_link_is_reopened_after_bold_ends() {
        assert_fanbox_paragraph(
            "abc",
            &[(0, 2)],
            &[(1, 2, "https://example.com/")],
            &format!("<b>a{FANBOX_LINK}b</a></b>{FANBOX_LINK}c</a>"),
        );
    }

    #[test]
    fn fanbox_multiple_bolds_and_links_reopen_surviving_spans_in_order() {
        assert_fanbox_paragraph(
            "abcdefg",
            &[(2, 5), (0, 5), (5, 2)],
            &[
                (1, 4, "https://example.com/"),
                (5, 2, "https://example.org/"),
            ],
            &format!("<b>a{FANBOX_LINK}b<b>cde</b></a></b><b><b>{FANBOX_OTHER_LINK}fg</a></b></b>"),
        );
        assert_fanbox_paragraph(
            "abcd",
            &[(0, 3), (2, 2)],
            &[(1, 3, "https://example.com/")],
            &format!("<b>a{FANBOX_LINK}b<b>c</b></a></b>{FANBOX_LINK}<b>d</b></a>"),
        );
    }

    #[test]
    fn fanbox_rejected_link_inside_bold_leaves_only_bold() {
        assert_fanbox_paragraph(
            "abc",
            &[(0, 3)],
            &[(1, 1, "javascript:alert(1)")],
            "<b>abc</b>",
        );
    }

    #[test]
    fn fanbox_empty_spans_are_ignored_after_utf16_mapping() {
        assert_fanbox_paragraph(
            "😀<&\n",
            &[(0, 1), (2, 2), (3, 0), (99, 1)],
            &[
                (1, 0, "https://example.com/"),
                (5, 2, "https://example.org/"),
            ],
            "😀<b>&lt;&amp;</b><br />\n",
        );
    }

    /// FANBOX の `offset` / `length` は JS の文字列の添字、つまり UTF-16 の
    /// 単位である。Rust の `char` はコードポイントなので、絵文字のように
    /// UTF-16 で2つぶんを占める文字が混ざると、そこから先が1文字ずつずれる。
    ///
    /// ずれても例外にはならないので、**太字やリンクが隣の文字に掛かった本文**
    /// が黙って保存される。
    #[test]
    fn fanbox_styles_are_placed_by_utf16_offsets() {
        // 😀 は UTF-16 で2つぶん。offset 2 は「あ」を指す。
        let html = fanbox_block(serde_json::json!({
            "type": "p",
            "text": "😀あいうえお",
            "styles": [{ "type": "bold", "offset": 2, "length": 3 }]
        }));
        assert!(
            html.contains("<b>あいう</b>"),
            "太字が UTF-16 の位置に置かれていない: {html}"
        );
    }

    #[test]
    fn fanbox_links_are_placed_by_utf16_offsets() {
        let html = fanbox_block(serde_json::json!({
            "type": "p",
            "text": "😀あいうえお",
            "links": [{ "url": "https://example.com/", "offset": 2, "length": 3 }]
        }));
        assert!(
            html.contains(">あいう</a>"),
            "リンクが UTF-16 の位置に置かれていない: {html}"
        );
    }

    /// 範囲が本文の外へ出ていても、開いたタグは必ず閉じる。
    ///
    /// 閉じるほうだけを捨てていたころは、`<b>` や `<a>` が閉じないまま以降の
    /// 本文をすべて飲み込んでいた。取得元が長さを多めに寄越すことは実際に
    /// あるので、ここは落とさずに末尾へ寄せる。
    #[test]
    fn a_style_running_past_the_end_still_closes() {
        let html = fanbox_block(serde_json::json!({
            "type": "p",
            "text": "あいう",
            "styles": [{ "type": "bold", "offset": 0, "length": 99 }]
        }));
        assert!(html.contains("<b>あいう</b>"), "閉じていない: {html}");
    }

    #[test]
    fn a_link_running_past_the_end_still_closes() {
        let html = fanbox_block(serde_json::json!({
            "type": "p",
            "text": "あいう",
            "links": [{ "url": "https://example.com/", "offset": 0, "length": 99 }]
        }));
        assert!(html.contains("</a>"), "閉じていない: {html}");
    }

    /// 取得元から来た値は、どれも同じように通してから組む。
    ///
    /// pixiv の画像IDは正規表現が数字だけに限っているが、FANBOX の `imageId` は
    /// 応答の文字列そのままである。ここだけ素で埋めていたので、`"` や `<` を
    /// 含む値が来ると**組み立てた HTML のほうが壊れる**。取り込んだ書庫を
    /// 復元する経路もあるので、値の出どころは取得元だけとは限らない。
    #[test]
    fn a_fanbox_image_id_cannot_break_out_of_the_markup() {
        let html = fanbox_block(serde_json::json!({
            "type": "image",
            "imageId": "a\"><script>alert(1)</script>"
        }));
        assert!(!html.contains("<script>"), "生のタグが残っている: {html}");
        assert!(!html.contains("\"><"), "属性から抜け出せている: {html}");
    }

    #[test]
    fn a_fanbox_image_without_id_never_uses_an_unrelated_asset() {
        let post = serde_json::json!({
            "body": { "blocks": [{ "type": "image" }] }
        });
        let asset = AssetEntry {
            id: 1,
            work_id: 1,
            asset_type: "illustration".to_string(),
            filename: "other-image.jpg".to_string(),
            local_path: "C:/library/other-image.jpg".to_string(),
            original_url: None,
            mime_type: Some("image/jpeg".to_string()),
            file_size_bytes: 1,
        };
        let html = parse_fanbox_value_to_html(&post, &[asset]);
        assert!(html.contains("missing-image-placeholder"), "{html}");
        assert!(!html.contains("C:/library/other-image.jpg"), "{html}");
    }

    #[test]
    fn pixiv_page_references_select_the_exact_saved_page() {
        let asset = |filename: &str| AssetEntry {
            id: 1,
            work_id: 1,
            asset_type: "illustration".into(),
            filename: filename.into(),
            local_path: format!("C:/library/{filename}"),
            original_url: None,
            mime_type: Some("image/jpeg".into()),
            file_size_bytes: 1,
        };
        let assets = [
            asset("123_p0.jpg"),
            asset("123-2_p1.jpg"),
            asset("inline_456.jpg"),
        ];
        let content = serde_json::json!({"text": "[pixivimage:123]\n[pixivimage:123-2]\n[uploadedimage:456]\n[pixivimage:123-0]"});
        let html = parse_pixiv_value_to_html(&content, &assets);
        assert!(html.contains("C:/library/123_p0.jpg"), "{html}");
        assert!(html.contains("C:/library/123-2_p1.jpg"), "{html}");
        assert!(html.contains("C:/library/inline_456.jpg"), "{html}");
        assert!(
            html.contains(
                "data-image-reference=\"[pixivimage:123-0]\" data-image-missing=\"true\""
            ),
            "{html}"
        );
    }

    #[test]
    fn fanbox_embed_uses_public_branded_card() {
        let json = serde_json::json!({
            "body": {
                "blocks": [{ "type": "url_embed", "urlEmbedId": "post" }],
                "urlEmbedMap": {
                    "post": {
                        "type": "fanbox.post",
                        "postInfo": {
                            "id": "123",
                            "creatorId": "creator",
                            "feeRequired": 500,
                            "title": "投稿タイトル",
                            "user": { "name": "作者" }
                        }
                    }
                }
            }
        });
        let html = parse_fanbox_value_to_html(&json, &[]);
        assert!(html.contains("novel-link-card--fanbox"));
        assert!(html.contains("https://creator.fanbox.cc/posts/123"));
        assert!(html.contains("¥500 · 作者"));
        assert!(!html.contains('🔗'));
    }

    #[test]
    fn invalid_fanbox_embed_ids_use_the_unknown_embed_card() {
        let render = |embed: serde_json::Value| {
            let json = serde_json::json!({
                "body": {
                    "blocks": [{ "type": "url_embed", "urlEmbedId": "card" }],
                    "urlEmbedMap": { "card": embed }
                }
            });
            parse_fanbox_value_to_html(&json, &[])
        };
        let valid = render(serde_json::json!({
            "type": "fanbox.post",
            "postInfo": { "creatorId": "demo_author-001", "id": "00123" }
        }));
        assert!(valid.contains("href=\"https://demo_author-001.fanbox.cc/posts/00123\""));

        let unknown = render(serde_json::json!({ "type": "unknown" }));
        for (creator_id, post_id) in [
            ("artist", "1/../../evil"),
            ("artist", "1?x=y"),
            ("artist", "１"),
            ("artist", ""),
            ("evil.example/", "123"),
            ("a@b", "123"),
        ] {
            let html = render(serde_json::json!({
                "type": "fanbox.post",
                "postInfo": { "creatorId": creator_id, "id": post_id, "title": "投稿" }
            }));
            assert_eq!(html, unknown, "{creator_id:?}, {post_id:?}");
        }
        for creator_id in ["evil.example/", "a@b", "", &"a".repeat(65)] {
            let html = render(serde_json::json!({
                "type": "fanbox.creator",
                "profile": { "creatorId": creator_id }
            }));
            assert_eq!(html, unknown, "{creator_id:?}");
        }
        let html = render(serde_json::json!({
            "type": "fanbox.creator",
            "creatorId": "a@b",
            "url": "https://example.test/article",
            "html": "<a href=\"https://example.test/article\">記事</a>"
        }));
        assert_eq!(html, unknown);
    }

    #[test]
    fn fanbox_management_embed_is_rewritten_for_reading() {
        let json = serde_json::json!({
            "body": {
                "blocks": [{ "type": "url_embed", "urlEmbedId": "link" }],
                "urlEmbedMap": {
                    "link": {
                        "type": "default",
                        "url": "https://creator.fanbox.cc/manage/posts/321",
                        "host": "creator.fanbox.cc"
                    }
                }
            }
        });
        let html = parse_fanbox_value_to_html(&json, &[]);
        assert!(html.contains("https://creator.fanbox.cc/posts/321"));
        assert!(!html.contains("/manage/posts/"));
    }

    /// iframely の HTML しか持たない埋め込みは、安全なリンクへ変換できない。
    /// そこで投稿全体を空にすると、その前後にある正常な本文まで読めなくなる。
    #[test]
    fn an_unrenderable_embed_does_not_erase_the_rest_of_a_fanbox_post() {
        let json = serde_json::json!({
            "id": "90000001",
            "title": "活動報告",
            "body": {
                "blocks": [
                    { "type": "p", "text": "埋め込みより前" },
                    { "type": "url_embed", "urlEmbedId": "card" },
                    { "type": "p", "text": "埋め込みより後" }
                ],
                "urlEmbedMap": {
                    "card": {
                        "type": "html.card",
                        "html": "<iframe src=\"https://iframely.net/example\"></iframe>"
                    }
                }
            }
        });

        let html = parse_fanbox_value_to_html(&json, &[]);
        assert!(
            html.contains("埋め込みより前"),
            "前の本文が消えている: {html}"
        );
        assert!(
            html.contains("埋め込みより後"),
            "後の本文が消えている: {html}"
        );
        // 枠の markup そのものは本文に持ち込まない（宛先としての住所は残す）。
        assert!(!html.contains("<iframe"), "{html}");
        // 何が貼られていたかの札は残す。跡形もなく消すと、本文が欠けたことに
        // 読み手が気づけない。
        assert!(html.contains("novel-link-card"), "札まで消えている: {html}");
    }

    /// URL を持たず HTML だけを返す埋め込みでも、その HTML に本物の宛先が
    /// 書いてあることがある。中継先ではなく、そちらを拾う。
    #[test]
    fn an_html_only_embed_keeps_the_address_written_inside_it() {
        let json = serde_json::json!({
            "id": "1",
            "title": "紹介",
            "body": {
                "blocks": [{ "type": "url_embed", "urlEmbedId": "card" }],
                "urlEmbedMap": {
                    "card": {
                        "type": "html.card",
                        "html": "<div class=\"iframely-embed\"><a href=\"https://example.com/article/1\">記事</a><iframe src=\"https://cdn.iframe.ly/abc\"></iframe></div>"
                    }
                }
            }
        });

        let html = parse_fanbox_value_to_html(&json, &[]);
        assert!(html.contains("https://example.com/article/1"), "{html}");
        assert!(!html.contains("iframe.ly"), "中継先を指している: {html}");
    }

    /// `embed` ブロックは提供元と id しか持たない。URL を組み直さないと、
    /// 本文に貼られた動画や音源へ辿る手立てがどこにも残らない。
    #[test]
    fn a_service_embed_becomes_a_link_to_the_service() {
        let json = serde_json::json!({
            "id": "1",
            "title": "動画",
            "body": {
                "blocks": [{ "type": "embed", "embedId": "e1" }],
                "embedMap": {
                    "e1": { "id": "e1", "serviceProvider": "youtube", "contentId": "dQw4w9WgXcQ" }
                }
            }
        });

        let html = parse_fanbox_value_to_html(&json, &[]);
        assert!(
            html.contains("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
            "{html}"
        );
        assert!(html.contains("YouTube"), "{html}");
        assert!(!html.contains("表示できません"), "{html}");
    }

    /// 知らない提供元でも、貼られていたことは残す。押せないだけ。
    #[test]
    fn an_unknown_service_embed_is_still_shown() {
        let json = serde_json::json!({
            "id": "1",
            "title": "埋め込み",
            "body": {
                "blocks": [{ "type": "embed", "embedId": "e1" }],
                "embedMap": { "e1": { "serviceProvider": "unknown_service", "contentId": "abc" } }
            }
        });

        let html = parse_fanbox_value_to_html(&json, &[]);
        assert!(html.contains("novel-link-card"), "{html}");
        assert!(html.contains("unknown service"), "{html}");
        assert!(
            !html.contains("<a "),
            "宛先を確かめずにリンクにしている: {html}"
        );
    }

    /// 埋め込みの id に経路を書き換える文字が混ざっていても、組み立てない。
    #[test]
    fn an_embed_id_cannot_escape_the_service_url() {
        assert_eq!(embed_service_url("youtube", "abc\" onmouseover=\"x"), None);
        assert_eq!(embed_service_url("youtube", "  "), None);
        assert_eq!(
            embed_service_url("youtube", "https://evil.example/x").as_deref(),
            Some("https://evil.example/x")
        );
    }

    /// FANBOX に貼られた pixiv の作品は、作品の住所ではなく **埋め込み枠**の
    /// 住所で保存されている。枠のままでは棚の作品と結び付かない。
    #[test]
    fn a_pixiv_embed_frame_becomes_the_work_it_shows() {
        let json = serde_json::json!({
            "id": "1",
            "title": "活動報告",
            "body": {
                "blocks": [{ "type": "url_embed", "urlEmbedId": "e" }],
                "urlEmbedMap": { "e": { "type": "html", "html":
                    "<div class=\"iframely-pixiv iframely-embed\"><div class=\"iframely-responsive\"><iframe src=\"https://embed.pixiv.net/oembed_iframe.php?type=novel&amp;id=90000005\" allowfullscreen></iframe></div></div>" } }
            }
        });
        let html = parse_fanbox_value_to_html(&json, &[]);
        assert!(
            html.contains("https://www.pixiv.net/novel/show.php?id=90000005"),
            "作品の住所になっていない: {html}"
        );
        assert!(
            !html.contains("oembed_iframe"),
            "枠の住所が残っている: {html}"
        );
    }

    #[test]
    fn a_pixiv_illustration_embed_points_at_the_artwork() {
        assert_eq!(
            pixiv_embed_target("https://embed.pixiv.net/oembed_iframe.php?type=illust&id=98765")
                .as_deref(),
            Some("https://www.pixiv.net/artworks/98765")
        );
        // 番号でないものは組み立てない。
        assert_eq!(
            pixiv_embed_target("https://embed.pixiv.net/oembed_iframe.php?type=novel&id=abc"),
            None
        );
        assert_eq!(
            pixiv_embed_target("https://example.com/?type=novel&id=1"),
            None
        );
    }

    /// 中継先しか無い埋め込みは、宛先を保存していない。それでも開けば元の
    /// カードには着くので、押せる形のまま「そう名乗る」。
    #[test]
    fn a_relay_only_embed_is_still_something_you_can_open() {
        let json = serde_json::json!({
            "id": "1",
            "title": "活動報告",
            "body": {
                "blocks": [{ "type": "url_embed", "urlEmbedId": "e" }],
                "urlEmbedMap": { "e": { "type": "html.card", "html":
                    "<div class=\"iframely-card\"><div><iframe src=\"https://cdn.iframe.ly/wM4miT8A?language=ja-JP&amp;app=1\"></iframe></div></div>" } }
            }
        });
        let html = parse_fanbox_value_to_html(&json, &[]);
        assert!(html.contains("https://cdn.iframe.ly/wM4miT8A"), "{html}");
        assert!(html.contains("外部サイトの埋め込み"), "{html}");
        // 押せる形であること（宛先を知っているふりはしない）。
        assert!(html.contains("<a href="), "{html}");
    }

    /// 中継先が元の住所を包んでいる形は、包みを解く。
    #[test]
    fn a_wrapped_relay_url_is_unwrapped() {
        assert_eq!(
            first_public_url_in_html(
                r#"<iframe src="https://cdn.embedly.com/widgets/media.html?url=https%3A%2F%2Fexample.com%2Farticle"></iframe>"#
            )
            .as_deref(),
            Some("https://example.com/article")
        );
    }

    /// 中身の無い `text` を持ったまま、本文は `body.blocks` にある形がある。
    /// そこで抜けてしまうと、投稿全体が空になる。
    #[test]
    fn an_empty_text_field_does_not_hide_the_blocks() {
        let json = serde_json::json!({
            "id": "1",
            "title": "投稿",
            "text": "",
            "body": { "blocks": [{ "type": "p", "text": "本文はこちらにある" }] }
        });
        let html = parse_fanbox_value_to_html(&json, &[]);
        assert!(html.contains("本文はこちらにある"), "{html}");
    }

    /// 作者を指す埋め込みも、辿れる住所にする。手元にその作者がいれば、
    /// 画面側がアプリの中の作者ページへ読み替える。
    #[test]
    fn a_creator_embed_points_at_the_creator_page() {
        let json = serde_json::json!({
            "id": "1",
            "title": "紹介",
            "body": {
                "blocks": [{ "type": "url_embed", "urlEmbedId": "c1" }],
                "urlEmbedMap": {
                    "c1": { "type": "fanbox.creator", "profile": { "creatorId": "mizu-atelier" } }
                }
            }
        });
        let html = parse_fanbox_value_to_html(&json, &[]);
        assert!(html.contains("https://mizu-atelier.fanbox.cc"), "{html}");
    }

    /// 取得元が種類を増やしても、文字を持つブロックは本文として読める。
    #[test]
    fn an_unknown_block_still_shows_the_text_it_carries() {
        let json = serde_json::json!({
            "id": "1",
            "title": "投稿",
            "body": {
                "blocks": [{ "type": "quote", "text": "引用された一文" }]
            }
        });

        let html = parse_fanbox_value_to_html(&json, &[]);
        assert!(html.contains("引用された一文"), "{html}");
        assert!(!html.contains("表示できません"), "{html}");
    }

    #[test]
    fn current_api_wrapper_is_unwrapped_for_reading() {
        let json = serde_json::json!({
            "body": { "post": {
                "id": "9000001",
                "title": "投稿",
                "body": { "text": "包まれた本文" }
            }}
        });
        assert!(parse_fanbox_value_to_html(&json, &[]).contains("包まれた本文"));
    }

    #[test]
    fn image_and_file_posts_keep_text_and_attachments() {
        let json = serde_json::json!({
            "id": "1",
            "title": "画像とファイル",
            "body": {
                "text": "説明文",
                "images": [{ "id": "image-1", "extension": "jpg" }],
                "files": [{
                    "id": "file-1", "name": "資料", "extension": "zip", "size": 2048
                }]
            }
        });
        let assets = vec![
            AssetEntry {
                id: 1,
                work_id: 1,
                asset_type: "illustration".to_string(),
                filename: "image-1.jpg".to_string(),
                local_path: "C:/library/image-1.jpg".to_string(),
                original_url: None,
                mime_type: Some("image/jpeg".to_string()),
                file_size_bytes: 1,
            },
            AssetEntry {
                id: 2,
                work_id: 1,
                asset_type: "file".to_string(),
                filename: "資料.zip".to_string(),
                local_path: "C:/library/資料.zip".to_string(),
                original_url: None,
                mime_type: Some("application/zip".to_string()),
                file_size_bytes: 2048,
            },
        ];
        let html = parse_fanbox_value_to_html(&json, &assets);
        assert!(html.contains("説明文"));
        assert!(html.contains("C:/library/image-1.jpg"));
        assert!(html.contains("資料.zip"));
    }
}
