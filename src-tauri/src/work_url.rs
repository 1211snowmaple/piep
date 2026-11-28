use url::Url;

pub(crate) enum WorkUrl {
    PixivNovel(String),
    FanboxPost(String),
}

pub(crate) fn is_source_host(host: &str, domain: &str) -> bool {
    host == domain
        || host
            .strip_suffix(domain)
            .is_some_and(|prefix| prefix.ends_with('.'))
}

/// 対応する言語の接頭辞と末尾のスラッシュを除いた URL のパス。
pub(crate) fn source_path_segments(url: &Url) -> Option<Vec<&str>> {
    let mut segments: Vec<&str> = url.path_segments()?.collect();
    if segments.len() > 1
        && matches!(
            segments.first(),
            Some(&("ja" | "en" | "ko" | "zh-cn" | "zh-tw"))
        )
    {
        segments.remove(0);
    }
    if segments.last() == Some(&"") {
        segments.pop();
    }
    Some(segments)
}

pub(crate) fn is_source_id(id: &str) -> bool {
    id.len() <= 20 && !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit())
}

/// 取得元の作品ページを判定し、作品 ID を文字列で返す。
pub(crate) fn classify_work_url(href: &str) -> Option<WorkUrl> {
    let url = Url::parse(href).ok()?;
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let host = url.host_str()?;
    let segments = source_path_segments(&url)?;
    if is_source_host(host, "pixiv.net") {
        let id = match segments.as_slice() {
            ["novel", "show.php"] => url.query_pairs().find(|(key, _)| key == "id")?.1,
            ["novels", id] => (*id).into(),
            _ => return None,
        };
        return is_source_id(&id).then(|| WorkUrl::PixivNovel(id.into_owned()));
    }
    if is_source_host(host, "fanbox.cc") {
        let id = match segments.as_slice() {
            ["posts", id] => *id,
            [creator, "posts", id] if creator.starts_with('@') && creator.len() > 1 => *id,
            _ => return None,
        };
        return is_source_id(id).then(|| WorkUrl::FanboxPost(id.to_owned()));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn work_url_fixtures() {
        type Expected = Option<(String, String, String)>;
        let cases: Vec<(String, Expected)> =
            serde_json::from_str(include_str!("../../shared/workUrls.test.json")).unwrap();
        let mut failures = Vec::new();
        for (url, expected) in cases {
            let actual = classify_work_url(&url).map(|work| match work {
                WorkUrl::PixivNovel(id) => ("pixiv".to_owned(), "novel".to_owned(), id),
                WorkUrl::FanboxPost(id) => ("fanbox".to_owned(), "post".to_owned(), id),
            });
            if actual != expected {
                failures.push(format!("{url}: {actual:?} != {expected:?}"));
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }
}
