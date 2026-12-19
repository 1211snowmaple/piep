use url::Url;

/// 閲覧制限の案内画像は、作者が投稿した画像の代わりに使わない。
pub(crate) fn is_pixiv_placeholder_image(url: &str) -> bool {
    url.contains("/common/images/limit_")
}

pub(crate) const PIXIV_IMAGE_HOST: &str = "i.pximg.net";
pub(crate) const FANBOX_COVER_HOST: &str = "pixiv.pximg.net";
pub(crate) const FANBOX_DOWNLOAD_HOST: &str = "downloads.fanbox.cc";

/// 画像と添付の HTTP 要求を送る取得元の配信ホスト。
pub(crate) fn allows_asset_download(provider: &str, url: &Url) -> bool {
    #[cfg(test)]
    if url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_some_and(|port| {
            TEST_ASSET_ORIGINS
                .lock()
                .unwrap()
                .iter()
                .any(|&(source, allowed)| source == provider && allowed == port)
        })
    {
        return true;
    }
    match provider {
        "pixiv" => matches!(image_cdn_host(url), Some(PIXIV_IMAGE_HOST | "s.pximg.net")),
        "fanbox" => matches!(
            image_cdn_host(url),
            Some(FANBOX_COVER_HOST | FANBOX_DOWNLOAD_HOST)
        ),
        _ => false,
    }
}

#[cfg(test)]
static TEST_ASSET_ORIGINS: std::sync::Mutex<Vec<(&'static str, u16)>> =
    std::sync::Mutex::new(Vec::new());

#[cfg(test)]
pub(crate) struct AssetOriginFixture((&'static str, u16));

#[cfg(test)]
impl AssetOriginFixture {
    pub(crate) fn allow(provider: &'static str, port: u16) -> Self {
        let origin = (provider, port);
        TEST_ASSET_ORIGINS.lock().unwrap().push(origin);
        Self(origin)
    }
}

#[cfg(test)]
impl Drop for AssetOriginFixture {
    fn drop(&mut self) {
        TEST_ASSET_ORIGINS
            .lock()
            .unwrap()
            .retain(|&origin| origin != self.0);
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageQuality {
    Original,
    Reduced(Reduction),
    Unknown,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Reduction {
    Cropped,
    Master,
}

#[derive(Clone, Copy)]
pub(crate) enum PixivImageDirectory {
    NovelCoverOriginal,
    NovelCoverMaster,
    IllustrationOriginal,
    IllustrationMaster,
    Other,
}

pub(crate) struct PixivImagePath<'a> {
    pub(crate) cropped: bool,
    pub(crate) directory: PixivImageDirectory,
    pub(crate) asset: &'a str,
}

impl PixivImagePath<'_> {
    pub(crate) fn quality(&self) -> ImageQuality {
        use PixivImageDirectory::*;
        if self.cropped {
            return ImageQuality::Reduced(Reduction::Cropped);
        }
        match self.directory {
            NovelCoverOriginal | IllustrationOriginal => ImageQuality::Original,
            NovelCoverMaster | IllustrationMaster => ImageQuality::Reduced(Reduction::Master),
            Other => ImageQuality::Unknown,
        }
    }
}

/// 試験だけで使う、pixiv の画像配信の代わりの手元のサーバー（`127.0.0.1:port`）。
/// 本物の配信ホストへは通信しないので、取り寄せを確かめる試験はこの番地を配信ホストと見る。
#[cfg(test)]
pub(crate) static TEST_PIXIV_IMAGE_ORIGIN: std::sync::Mutex<Option<String>> =
    std::sync::Mutex::new(None);

fn image_cdn_host(url: &Url) -> Option<&str> {
    #[cfg(test)]
    if let Some(origin) = TEST_PIXIV_IMAGE_ORIGIN.lock().unwrap().as_deref() {
        if url.scheme() == "http"
            && url
                .host_str()
                .zip(url.port())
                .map(|(h, p)| format!("{h}:{p}"))
                .as_deref()
                == Some(origin)
        {
            return Some(PIXIV_IMAGE_HOST);
        }
    }
    (url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none())
    .then(|| url.host_str())
    .flatten()
}

fn crop_path(path: &str) -> Option<&str> {
    let (options, rest) = path.strip_prefix("/c/")?.split_once('/')?;
    (!options.is_empty() && !rest.is_empty()).then_some(rest)
}

pub(crate) fn pixiv_image_path(url: &Url) -> Option<PixivImagePath<'_>> {
    if image_cdn_host(url) != Some(PIXIV_IMAGE_HOST) {
        return None;
    }
    let path = url.path();
    let cropped = crop_path(path);
    let (directory, asset) = cropped
        .unwrap_or_else(|| path.strip_prefix('/').unwrap_or(path))
        .split_once('/')
        .unwrap_or_default();
    let directory = match (directory, asset.is_empty()) {
        ("novel-cover-original", false) => PixivImageDirectory::NovelCoverOriginal,
        ("novel-cover-master", false) => PixivImageDirectory::NovelCoverMaster,
        ("img-original", false) => PixivImageDirectory::IllustrationOriginal,
        ("img-master", false) => PixivImageDirectory::IllustrationMaster,
        _ => PixivImageDirectory::Other,
    };
    Some(PixivImagePath {
        cropped: cropped.is_some(),
        directory,
        asset,
    })
}

pub(crate) fn fanbox_cover_path(url: &Url) -> Option<(bool, &str)> {
    if image_cdn_host(url) != Some(FANBOX_COVER_HOST) {
        return None;
    }
    let path = url.path();
    let cropped = crop_path(path);
    let asset = cropped.unwrap_or_else(|| path.strip_prefix('/').unwrap_or(path));
    asset
        .starts_with("fanbox/public/")
        .then_some((cropped.is_some(), asset))
}

/// 配信ホストとパスの区切りで画質を判定する。クエリやフラグメントは画質に含めない。
pub(crate) fn image_quality(url: &str) -> ImageQuality {
    let Ok(url) = Url::parse(url.trim()) else {
        return ImageQuality::Unknown;
    };
    if let Some(path) = pixiv_image_path(&url) {
        return path.quality();
    }
    match fanbox_cover_path(&url) {
        Some((true, _)) => ImageQuality::Reduced(Reduction::Cropped),
        Some((false, _)) => ImageQuality::Original,
        None if image_cdn_host(&url) == Some(FANBOX_DOWNLOAD_HOST) => ImageQuality::Original,
        None => ImageQuality::Unknown,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    #[test]
    fn asset_requests_only_use_the_providers_image_and_download_hosts() {
        use super::*;
        let allowed =
            |provider, location| allows_asset_download(provider, &Url::parse(location).unwrap());
        assert!(allowed("pixiv", "https://i.pximg.net/cover.png"));
        assert!(allowed("pixiv", "https://s.pximg.net/profile.png"));
        assert!(allowed("fanbox", "https://pixiv.pximg.net/cover.png"));
        assert!(allowed(
            "fanbox",
            "https://downloads.fanbox.cc/attachment.zip"
        ));
        assert!(!allowed("fanbox", "https://i.pximg.net/cover.png"));
        assert!(!allowed("pixiv", "https://downloads.fanbox.cc/cover.png"));
        assert!(!allowed("pixiv", "http://i.pximg.net/cover.png"));
        assert!(!allowed("pixiv", "https://i.pximg.net:444/cover.png"));
        assert!(!allowed("pixiv", "https://example.invalid/cover.png"));
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let fixture = &format!("http://{address}/item");
        {
            let _destination = AssetOriginFixture::allow("fanbox", address.port());
            assert!(allowed("fanbox", fixture));
            assert!(!allowed("pixiv", fixture));
        }
        assert!(!allowed("fanbox", fixture));
    }

    // URL、棚での画質、原寸候補の先頭。
    pub(crate) const PIXIV_IMAGE_CASES: &[(&str, &str, Option<&str>)] = &[
        (
            "https://i.pximg.net/c/600x600/img-original/img/2024/01/02/03/04/05/123_p0.png",
            "thumbnail",
            Some("https://i.pximg.net/img-original/img/2024/01/02/03/04/05/123_p0.png"),
        ),
        (
            "https://elsewhere.invalid/img-original/img/2024/01/02/03/04/05/123_p0.png",
            "unknown",
            None,
        ),
        (
            "https://i.pximg.net.example/img-master/img/2024/01/02/03/04/05/123_p0_master1200.jpg",
            "unknown",
            None,
        ),
        (
            "https://i.pximg.net/img-original/img/2024/01/02/03/04/05/123_p0.png?next=/c/example",
            "original",
            None,
        ),
        (
            "https://i.pximg.net/img-master/img/2024/01/02/03/04/05/123_p0_master1200.jpg",
            "master",
            Some("https://i.pximg.net/img-original/img/2024/01/02/03/04/05/123_p0.png"),
        ),
        (
            "https://i.pximg.net/c/240x480/novel-cover-master/img/2024/01/02/03/04/05/ci1_x_master1200.jpg",
            "thumbnail",
            Some("https://i.pximg.net/novel-cover-original/img/2024/01/02/03/04/05/ci1_x.png"),
        ),
        (
            "https://i.pximg.net/other/img-original/123_p0.png",
            "unknown",
            None,
        ),
        (
            "https://i.pximg.net/other.png?next=/img-original/example",
            "unknown",
            None,
        ),
        (
            "https://s.pximg.net/common/images/limit_r18_100.png",
            "unknown",
            None,
        ),
    ];
}
