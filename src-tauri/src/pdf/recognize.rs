//! 文字が画像や図形になっているページの、文字の読み取り。
//!
//! 読み取るのは Windows に入っている文字認識（`Windows.Media.Ocr`）で、手元だけで終わる。
//! 日本語の認識が入っていない環境や Windows 以外では使えないので、[`available`] が偽になる。
//!
//! **一ページに 0.3〜0.5 秒かかるので、作品を開く経路では走らせない。** 索引を合わせるときに
//! 一度だけ読み、行と枠を棚に控える。控えるのは段落ではなく行なので、並べ方や段落の組み方を
//! 直しても読み直さなくてよい。

use super::engine::bindings;
use super::extract::{with_document, with_page};
use super::layout::{self, Line};
use super::render::draw_page;
use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// 読み取り方の版。上げると、控えた結果を捨てて読み直す。
pub const RECIPE: i64 = 1;

/// 一冊で読み取るページの上限。これで約 3 分かかる。残りは読めていないページとして伝える。
const MAX_PAGES: usize = 500;

/// 認識に渡す絵の幅。実物では 700 から 2400 まで読める字数が変わらず、時間だけが伸びた。
/// 段組の小さな字のために、少し余らせてある。
const WIDTH: u32 = 1300;

/// 字の並びが揃っていると見なす割合。実物の正常な紙面は 0.93 以上、字が重なって刷られた
/// PDF は 0.85 以下だった。
const EVEN: f32 = 0.9;

/// 読み取った一行（縦書きでは一列か、その切れ端）と、紙面の上の枠（PDF の単位。左下が原点）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecognizedLine {
    pub text: String,
    pub left: f32,
    pub right: f32,
    pub bottom: f32,
    pub top: f32,
    pub vertical: bool,
}

impl RecognizedLine {
    pub(super) fn line(&self) -> Line {
        Line {
            text: self.text.clone(),
            origin_y: f64::from(self.bottom),
            left: self.left,
            right: self.right,
            bottom: self.bottom,
            top: self.top,
            vertical: self.vertical,
        }
    }
}

/// 一ページを読み取った結果。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RecognizedPage {
    /// 本文に使う行。挿絵だけのページや、文字の層のほうが確かなページでは空。
    pub lines: Vec<RecognizedLine>,
    /// 字が重なっているなど、読み取っても文にならないページ。
    pub broken: bool,
}

/// 読み取りを終えたページ（0 から数える）。候補でないページは入らない。
pub type RecognizedPages = BTreeMap<usize, RecognizedPage>;

/// この環境で読み取れるか。
pub fn available() -> bool {
    platform::available()
}

/// 文字が画像や図形になっていそうなページがあるか。
pub fn needs_recognition(bytes: &[u8]) -> Result<bool, String> {
    let bindings = bindings()?;
    with_document(bindings, bytes, |document| {
        for index in 0..unsafe { bindings.FPDF_GetPageCount(document) } {
            if with_page(bindings, document, index, |page| {
                Ok(drawn_text(bindings, page).is_some())
            })? {
                return Ok(true);
            }
        }
        Ok(false)
    })
}

/// 文字が画像や図形になっていそうなページを読み取る。無ければ空を返す。
pub fn recognize(bytes: &[u8]) -> Result<RecognizedPages, String> {
    let bindings = bindings()?;
    with_document(bindings, bytes, |document| {
        let mut pages = RecognizedPages::new();
        for index in 0..unsafe { bindings.FPDF_GetPageCount(document) } {
            if pages.len() >= MAX_PAGES {
                break;
            }
            let page = with_page(bindings, document, index, |page| {
                drawn_text(bindings, page)
                    .map(|ink| read_page(bindings, page, ink))
                    .transpose()
            })?;
            if let Some(page) = page {
                pages.insert(index as usize, page);
            }
        }
        Ok(pages)
    })
}

/// 文字が画像や図形になっていそうなページなら、文字の層にある字数。
///
/// 層が空のページだけを見ると足りない。輪郭を図形にした PDF には、記号や数字だけが文字として
/// 残っているページがある。図や罫線の多いページも候補になるが、読んだ結果を層と比べて決める。
pub(super) fn drawn_text(bindings: &dyn PdfiumLibraryBindings, page: FPDF_PAGE) -> Option<usize> {
    const FEW: usize = 40;
    const SHAPES: usize = 100;
    let objects = unsafe { bindings.FPDFPage_CountObjects(page) };
    let (mut shapes, mut pictures) = (0usize, 0usize);
    for index in 0..objects {
        let object = unsafe { bindings.FPDFPage_GetObject(page, index) };
        match unsafe { bindings.FPDFPageObj_GetType(object) } as u32 {
            FPDF_PAGEOBJ_PATH => shapes += 1,
            // 紙面を一つにまとめた PDF では、画像も図形もこの中にある。
            FPDF_PAGEOBJ_IMAGE | FPDF_PAGEOBJ_FORM | FPDF_PAGEOBJ_SHADING => pictures += 1,
            _ => {}
        }
    }
    if shapes + pictures == 0 {
        return None;
    }
    let text_page = unsafe { bindings.FPDFText_LoadPage(page) };
    if text_page.is_null() {
        return None;
    }
    let ink = layout::ink(bindings, text_page);
    unsafe { bindings.FPDFText_ClosePage(text_page) };
    (ink <= FEW || (shapes >= SHAPES && shapes * 4 >= ink)).then_some(ink)
}

/// 読み取った文字を、文字の層の代わりに使うか。
///
/// 層の字は正しく、読み取った字は間違うことがある。はっきり多く読めたときだけ使う。表紙の
/// 飾り文字や挿絵の書き文字は、本文にするほどの量にならない。
fn worth_using(read: usize, ink: usize) -> bool {
    read >= ink + ink / 5 + 20
}

/// 一ページを読み取る。`ink` は文字の層にある字数。
fn read_page(
    bindings: &dyn PdfiumLibraryBindings,
    page: FPDF_PAGE,
    ink: usize,
) -> Result<RecognizedPage, String> {
    let high = unsafe { bindings.FPDF_GetPageHeightF(page) };
    let wide = unsafe { bindings.FPDF_GetPageWidthF(page) };
    let (rgb, width, height) = draw_page(bindings, page, WIDTH)?;
    let (across, down) = (wide / width as f32, high / height as f32);
    let lines = platform::read(&rgb, width, height)?;
    let read = lines.iter().flatten().map(|word| word.text.chars().count());
    if !worth_using(read.sum(), ink) {
        return Ok(RecognizedPage::default());
    }
    if !is_even(&lines) {
        return Ok(RecognizedPage {
            broken: true,
            ..Default::default()
        });
    }
    let mut out = Vec::new();
    for words in &lines {
        for words in pieces(words) {
            let least = |value: fn(&Found) -> f32| words.iter().map(value).fold(f32::MAX, f32::min);
            let most = |value: fn(&Found) -> f32| words.iter().map(value).fold(f32::MIN, f32::max);
            let mut text = String::new();
            for word in words {
                if layout::needs_space(text.chars().last(), word.text.chars().next()) {
                    text.push(' ');
                }
                text.push_str(&word.text);
            }
            out.push(RecognizedLine {
                text,
                left: least(|word| word.x) * across,
                right: most(|word| word.x + word.width) * across,
                bottom: high - most(|word| word.y + word.height) * down,
                top: high - least(|word| word.y) * down,
                vertical: is_vertical(words),
            });
        }
    }
    Ok(RecognizedPage {
        lines: out,
        broken: false,
    })
}

/// 字がほぼ同じ間隔で並んでいるか。
///
/// 字が重なって刷られた PDF が実物にある。認識は重なりを飛ばして読むので、字は出てくるのに
/// 文にならない。欧文は語の間が字の間より広いので、和文の字どうしだけを見る。
fn is_even(lines: &[Vec<Found>]) -> bool {
    let (mut even, mut all) = (0usize, 0usize);
    for words in lines {
        let size = thickness(words);
        let vertical = is_vertical(words);
        let japanese = |word: &Found| word.text.chars().all(|ch| !ch.is_ascii());
        for pair in words.windows(2) {
            if !pair.iter().all(japanese) {
                continue;
            }
            let gap = space(&pair[0], &pair[1], vertical);
            all += 1;
            even += usize::from((-0.3..=0.8).contains(&(gap / size)));
        }
    }
    even as f32 >= all as f32 * EVEN
}

/// 一行の太さ。横書きでは字の高さ、縦書きでは字の幅。
fn thickness(words: &[Found]) -> f32 {
    let vertical = is_vertical(words);
    words
        .iter()
        .map(|word| if vertical { word.width } else { word.height })
        .fold(1.0, f32::max)
}

/// 続く二語の間の空き。
fn space(before: &Found, after: &Found, vertical: bool) -> f32 {
    if vertical {
        after.y - before.y - before.height
    } else {
        after.x - before.x - before.width
    }
}

fn is_vertical(words: &[Found]) -> bool {
    match words {
        [first, .., last] => (last.y - first.y).abs() > (last.x - first.x).abs(),
        _ => false,
    }
}

/// 一行を、大きく空いたところで切る。
///
/// 認識は、段組の上の段の列と下の段の列を一行につなげて返す。離れた切れ端が本当に続きかどうかは、
/// 紙面全体を見て決める（[`super::arrange`]）。
fn pieces(words: &[Found]) -> impl Iterator<Item = &[Found]> {
    let vertical = is_vertical(words);
    let size = thickness(words);
    words.chunk_by(move |before, after| space(before, after, vertical) <= size * 1.5)
}

/// 認識が返す一語（日本語では一字）と、絵の上の枠（画素。左上が原点）。
struct Found {
    text: String,
    x: f32,
    y: f32,
    width: f32,
    height: f32,
}

#[cfg(windows)]
mod platform {
    use super::Found;
    use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::DataWriter;

    /// 日本語の認識。**使える言語の一覧から取る。** 言語の名前から作ると、入っていても断られる。
    fn engine() -> windows::core::Result<Option<OcrEngine>> {
        for language in OcrEngine::AvailableRecognizerLanguages()? {
            if language.LanguageTag()?.to_string().starts_with("ja") {
                return OcrEngine::TryCreateFromLanguage(&language).map(Some);
            }
        }
        Ok(None)
    }

    pub(super) fn available() -> bool {
        matches!(engine(), Ok(Some(_)))
    }

    pub(super) fn read(rgb: &[u8], width: u32, height: u32) -> Result<Vec<Vec<Found>>, String> {
        read_bitmap(rgb, width, height).map_err(|error| format!("文字を読み取れません: {error}"))
    }

    fn read_bitmap(rgb: &[u8], width: u32, height: u32) -> windows::core::Result<Vec<Vec<Found>>> {
        let Some(engine) = engine()? else {
            return Ok(Vec::new());
        };
        let bgra: Vec<u8> = rgb
            .as_chunks::<3>()
            .0
            .iter()
            .flat_map(|[red, green, blue]| [*blue, *green, *red, 255])
            .collect();
        let writer = DataWriter::new()?;
        writer.WriteBytes(&bgra)?;
        let bitmap = SoftwareBitmap::CreateCopyFromBuffer(
            &writer.DetachBuffer()?,
            BitmapPixelFormat::Bgra8,
            width as i32,
            height as i32,
        )?;
        let result = engine.RecognizeAsync(&bitmap)?.join()?;
        let mut found = Vec::new();
        for line in result.Lines()? {
            let mut words = Vec::new();
            for word in line.Words()? {
                let area = word.BoundingRect()?;
                words.push(Found {
                    text: word.Text()?.to_string(),
                    x: area.X,
                    y: area.Y,
                    width: area.Width,
                    height: area.Height,
                });
            }
            found.push(words);
        }
        Ok(found)
    }
}

#[cfg(not(windows))]
mod platform {
    use super::Found;

    pub(super) fn available() -> bool {
        false
    }

    pub(super) fn read(_: &[u8], _: u32, _: u32) -> Result<Vec<Vec<Found>>, String> {
        Err("この環境では文字を読み取れません".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(gaps: &[f32]) -> Vec<Found> {
        let mut x = 0.0;
        let mut words = Vec::new();
        for gap in gaps {
            x += gap;
            words.push(Found {
                text: "字".into(),
                x,
                y: 0.0,
                width: 10.0,
                height: 10.0,
            });
            x += 10.0;
        }
        words
    }

    /// 字が重なって刷られた紙面は、読み取った字が飛び飛びになる。
    #[test]
    fn a_page_with_scattered_characters_is_not_used() {
        assert!(is_even(&[row(&[1.0; 20])]));
        assert!(!is_even(&[row(&[
            1.0, 15.0, 1.0, 25.0, 1.0, 12.0, 1.0, 1.0
        ])]));
    }

    /// 大きく空いた行は切り、後で紙面全体を見て並べる。
    #[test]
    fn a_line_is_cut_at_a_wide_gap() {
        let words = row(&[0.0, 1.0, 1.0, 22.0, 1.0]);
        let lengths: Vec<usize> = pieces(&words).map(<[Found]>::len).collect();
        assert_eq!(lengths, [3, 2]);
    }

    /// 文字の層を、少し多いだけの読み取りで置き換えない。
    #[test]
    fn the_text_layer_wins_unless_clearly_more_is_read() {
        assert!(!worth_using(15, 0));
        assert!(worth_using(300, 0));
        assert!(!worth_using(420, 400));
        assert!(worth_using(500, 400));
    }
}
