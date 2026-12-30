//! PDF 一冊ぶんの取り出し。

use super::arrange::arrange;
use super::engine::{bindings, read_pdf_bytes};
use super::layout::{self, Glyph, Line, Metrics};
use super::recognize::{drawn_text, RecognizedLine, RecognizedPages};
use pdfium_render::prelude::*;
use std::collections::HashMap;
use std::path::Path;

// 圧縮後の PDF の大きさでは、展開した本文やページ数の上限にならない。
// これらの上限は、文字ごと・ページごとの作業領域を確保する前に掛ける。
pub(super) const MAX_EXTRACT_PAGES: usize = 5_000;
pub(super) const MAX_PAGE_CHARS: usize = 250_000;
const MAX_DOCUMENT_CHARS: usize = 8_000_000;

/// どの経路で組んだか。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExtractMethod {
    /// 構造ツリー。作者が書き残した段落の切れ目をそのまま使った。
    Tagged,
    /// 行の形から組み直した。段落の切れ目は推定である。
    Reflowed,
    /// ページによって経路が違う。
    Mixed,
    /// すべてのページを絵から読み取った。
    Recognized,
}

impl ExtractMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            ExtractMethod::Tagged => "tagged",
            ExtractMethod::Reflowed => "reflowed",
            ExtractMethod::Mixed => "mixed",
            ExtractMethod::Recognized => "recognized",
        }
    }
}

/// 取り出した本文。
#[derive(Debug, Clone)]
pub struct PdfDocumentText {
    /// 段落。空文字列は作者が空けた行を表す。
    pub paragraphs: Vec<String>,
    pub method: ExtractMethod,
    pub page_count: usize,
    /// 絵から読み取ったページ数。字の間違いがありうる。
    pub recognized_pages: usize,
    /// 文字が画像や図形になっていそうで、まだ読み取っていないか、読み取れなかったページ数。
    pub unread_pages: usize,
    /// 空白を除いた文字数。
    pub char_count: usize,
}

/// 一ページぶんの中間結果。
struct PageWork {
    lines: Vec<Line>,
    tagged: Option<Vec<String>>,
    /// 構造ツリーが説明すべき、空白を除く文字数。
    ///
    /// タグ付きのページでは印の中にある文字だけを数える。外にあるものは
    /// `/Artifact`（ヘッダー・フッター・ページ番号）であって本文ではない。
    ink: usize,
    /// 印の外にあった、空白を除く文字数。
    unmarked: usize,
    /// 印の中にある行。ページ跨ぎの判断に使う。タグの無いページでは空。
    ///
    /// **`lines` の最後ではいけない。** フッターのあるページでは、紙面で最後に
    /// 来る行はフッターであって本文の続きではない。
    body: Vec<Line>,
    char_count: usize,
    /// 絵から読み取った行を使ったか。
    recognized: bool,
}

/// 添付 PDF から本文を取り出す。`recognized` は [`super::recognize`] の結果（無ければ空）。
pub fn extract_text(path: &Path, recognized: &RecognizedPages) -> Result<PdfDocumentText, String> {
    let bindings = bindings()?;
    // 経路をファイル名に依存させない。pdfium の `FPDF_LoadDocument` が受け取る
    // のは C の文字列で、日本語を含む道の扱いが環境で変わる。読み込みはこちらで
    // 済ませ、pdfium には中身だけ渡す。
    let bytes = read_pdf_bytes(path)?;
    with_document(bindings, &bytes, |document| {
        read_document(bindings, document, recognized)
    })
}

/// 中身から文書を開き、使い終わったら閉じる。文書を閉じるまで、pdfium は `bytes` を読み続ける。
pub(super) fn with_document<T>(
    bindings: &dyn PdfiumLibraryBindings,
    bytes: &[u8],
    read: impl FnOnce(FPDF_DOCUMENT) -> Result<T, String>,
) -> Result<T, String> {
    let document = unsafe { bindings.FPDF_LoadMemDocument64(bytes, None) };
    if document.is_null() {
        return Err("PDF として開けません（壊れているか、鍵がかかっています）".to_string());
    }
    let result = read(document);
    unsafe { bindings.FPDF_CloseDocument(document) };
    result
}

/// ページを開き、使い終わったら閉じる。`index` は 0 から数える。
pub(super) fn with_page<T>(
    bindings: &dyn PdfiumLibraryBindings,
    document: FPDF_DOCUMENT,
    index: i32,
    read: impl FnOnce(FPDF_PAGE) -> Result<T, String>,
) -> Result<T, String> {
    let page = unsafe { bindings.FPDF_LoadPage(document, index) };
    if page.is_null() {
        return Err(format!("{} ページ目を開けません", index + 1));
    }
    let result = read(page);
    unsafe { bindings.FPDF_ClosePage(page) };
    result
}

fn read_document(
    bindings: &dyn PdfiumLibraryBindings,
    document: FPDF_DOCUMENT,
    recognized: &RecognizedPages,
) -> Result<PdfDocumentText, String> {
    let page_count = unsafe { bindings.FPDF_GetPageCount(document) };
    if page_count <= 0 {
        return Err("ページがありません".to_string());
    }
    if page_count as usize > MAX_EXTRACT_PAGES {
        return Err(format!(
            "PDF のページ数が多すぎます（上限 {MAX_EXTRACT_PAGES} ページ）"
        ));
    }
    let mut pages = Vec::with_capacity(page_count as usize);
    let mut remaining_chars = MAX_DOCUMENT_CHARS;
    let mut unread_pages = 0;
    for index in 0..page_count {
        let page = match recognized.get(&(index as usize)) {
            Some(page) if !page.lines.is_empty() => recognized_page(&page.lines),
            Some(page) => {
                unread_pages += usize::from(page.broken);
                read_page(bindings, document, index, remaining_chars)?
            }
            None => {
                let drawn = with_page(bindings, document, index, |page| {
                    Ok(drawn_text(bindings, page).is_some())
                })?;
                unread_pages += usize::from(drawn);
                read_page(bindings, document, index, remaining_chars)?
            }
        };
        remaining_chars = remaining_chars.saturating_sub(page.char_count);
        pages.push(page);
    }

    let mut every: Vec<&mut Vec<Line>> = pages
        .iter_mut()
        .filter(|page| !page.recognized)
        .flat_map(|page| [&mut page.lines, &mut page.body])
        .collect();
    layout::join_columns(&mut every);
    let mut untagged: Vec<&mut Vec<Line>> = pages
        .iter_mut()
        .filter(|page| page.tagged.is_none())
        .map(|page| &mut page.lines)
        .collect();
    layout::drop_page_numbers(&mut untagged);

    // 絵から読み取った枠は字の形に沿うので、文字の層の寸法と混ぜて測らない。
    let measure = |recognized: bool, grain: f64| {
        let lines: Vec<&[Line]> = pages
            .iter()
            .filter(|page| page.recognized == recognized)
            .map(|page| page.lines.as_slice())
            .collect();
        layout::measure(&lines, grain)
    };
    let layer = measure(false, 0.1);
    let drawn = measure(true, 1.0);
    let metrics = |page: &PageWork| if page.recognized { &drawn } else { &layer };

    let mut tagged_pages = 0usize;
    let mut reflowed_pages = 0usize;
    let mut per_page: Vec<Vec<String>> = Vec::with_capacity(pages.len());
    for page in &pages {
        // 構造ツリーが文字を取りこぼしたページは、行から組み直す。段落の精度を
        // 落としてでも、本文を欠けさせない。
        //
        // 印の外にある文字は落とす。ただし**落とす量が柱として説明できる大きさを
        // 超えたら、それは構造ツリーの取りこぼしである。** そのページはすべての
        // 文字を見る幾何経路へ回す。柱は題名とページ番号なので数十字に収まり、
        // 本文の1割に届くことはない。短いページのために絶対値も見る。
        let tagged = page.tagged.as_ref().filter(|paragraphs| {
            ink_count(paragraphs.iter().map(String::as_str)) == page.ink
                && (page.unmarked <= 40 || page.unmarked * 10 <= page.ink)
        });
        match tagged {
            Some(paragraphs) => {
                tagged_pages += 1;
                per_page.push(paragraphs.clone());
            }
            None => {
                reflowed_pages += 1;
                per_page.push(layout::reflow(&page.lines, metrics(page)));
            }
        }
    }

    let paragraphs = join_pages(&per_page, &pages, metrics);
    if reflowed_pages > 0 && layout::looks_scrambled(&paragraphs) {
        return Err(
            "行の並びから本文を組み直せません（まだ扱えない組みかもしれません）".to_string(),
        );
    }
    let recognized_pages = pages.iter().filter(|page| page.recognized).count();
    let method = match (tagged_pages, reflowed_pages) {
        _ if recognized_pages == pages.len() => ExtractMethod::Recognized,
        (_, 0) => ExtractMethod::Tagged,
        (0, _) => ExtractMethod::Reflowed,
        _ => ExtractMethod::Mixed,
    };
    let char_count = ink_count(paragraphs.iter().map(String::as_str));
    if char_count == 0 && unread_pages > 0 {
        return Err("文字が画像になっていて、読み取れていません".to_string());
    }
    if char_count == 0 {
        return Err("この PDF には文字が入っていません（画像だけかもしれません）".to_string());
    }
    Ok(PdfDocumentText {
        paragraphs,
        method,
        page_count: page_count as usize,
        recognized_pages,
        unread_pages,
        char_count,
    })
}

fn ink_count<'a>(parts: impl Iterator<Item = &'a str>) -> usize {
    parts
        .flat_map(str::chars)
        .filter(|ch| !ch.is_whitespace())
        .count()
}

fn read_page(
    bindings: &dyn PdfiumLibraryBindings,
    document: FPDF_DOCUMENT,
    index: i32,
    remaining_chars: usize,
) -> Result<PageWork, String> {
    let page = unsafe { bindings.FPDF_LoadPage(document, index) };
    if page.is_null() {
        return Err(format!("{} ページ目を開けません", index + 1));
    }
    let text_page = unsafe { bindings.FPDFText_LoadPage(page) };
    if text_page.is_null() {
        unsafe { bindings.FPDF_ClosePage(page) };
        return Err(format!("{} ページ目の文字を読めません", index + 1));
    }

    let count = unsafe { bindings.FPDFText_CountChars(text_page) };
    if count < 0 || count as usize > MAX_PAGE_CHARS.min(remaining_chars) {
        unsafe {
            bindings.FPDFText_ClosePage(text_page);
            bindings.FPDF_ClosePage(page);
        }
        return Err(format!(
            "{} ページ目の文字数が取り込み上限を超えています",
            index + 1
        ));
    }
    let glyphs = layout::read_glyphs(bindings, text_page);
    // 幾何経路はすべての文字を見る。構造ツリーが取りこぼしたときの受け皿なので、
    // ここで印の有無を理由に落とすと、落ちた先でも同じものが欠ける。
    let lines = layout::group_lines(&glyphs);
    let tagged = read_tagged(bindings, page, &glyphs);
    let marked = || glyphs.iter().filter(|glyph| glyph.mcid >= 0);
    let (ink, unmarked) = match tagged {
        Some(_) => (
            marked().filter(|glyph| !glyph.ch.is_whitespace()).count(),
            glyphs
                .iter()
                .filter(|glyph| glyph.mcid < 0 && !glyph.ch.is_whitespace())
                .count(),
        ),
        None => (
            glyphs
                .iter()
                .filter(|glyph| !glyph.ch.is_whitespace())
                .count(),
            0,
        ),
    };
    let body = match tagged {
        Some(_) => layout::group_lines(marked()),
        None => Vec::new(),
    };

    unsafe { bindings.FPDFText_ClosePage(text_page) };
    unsafe { bindings.FPDF_ClosePage(page) };
    Ok(PageWork {
        lines,
        tagged,
        ink,
        unmarked,
        body,
        char_count: count as usize,
        recognized: false,
    })
}

/// 絵から読み取った行を一ページにする。文字の層は使わない（同じ字が二度出る）。
fn recognized_page(lines: &[RecognizedLine]) -> PageWork {
    PageWork {
        lines: arrange(lines),
        tagged: None,
        ink: 0,
        unmarked: 0,
        body: Vec::new(),
        char_count: lines.iter().map(|line| line.text.chars().count()).sum(),
        recognized: true,
    }
}

/// 構造ツリーから段落を取り出す。タグが無ければ `None`。
fn read_tagged(
    bindings: &dyn PdfiumLibraryBindings,
    page: FPDF_PAGE,
    glyphs: &[Glyph],
) -> Option<Vec<String>> {
    let tree = unsafe { bindings.FPDF_StructTree_GetForPage(page) };
    if tree.is_null() {
        return None;
    }
    let mut runs = runs_by_mcid(glyphs);
    let mut left = runs.clone();
    let mut paragraphs = walk_tree(bindings, tree, &mut left);
    if paragraphs.is_some() && restore_unreferenced(&mut runs, &left) {
        paragraphs = walk_tree(bindings, tree, &mut runs);
    }
    unsafe { bindings.FPDF_StructTree_Close(tree) };
    Some(
        paragraphs?
            .iter()
            .flat_map(|text| text.split(APART))
            .map(tidy)
            .collect(),
    )
}

/// 木を一度辿る。使った印は `runs` から抜けるので、残ったものがどこからも指されない文字になる。
fn walk_tree(
    bindings: &dyn PdfiumLibraryBindings,
    tree: FPDF_STRUCTTREE,
    runs: &mut HashMap<i32, String>,
) -> Option<Vec<String>> {
    let mut paragraphs = Vec::new();
    let children = unsafe { bindings.FPDF_StructTree_CountChildren(tree) };
    let mut budget = TaggedBudget {
        visits: 100_000,
        bytes: 4_000_000,
    };
    for index in 0..children {
        if !budget.visit() {
            return None;
        }
        let element = unsafe { bindings.FPDF_StructTree_GetChildAtIndex(tree, index) };
        if !element.is_null() {
            walk(bindings, element, runs, 0, &mut paragraphs, &mut budget).ok()?;
        }
    }
    Some(paragraphs)
}

/// 段落の途中に、別の段落として読む文字を挟んだ印。
const APART: char = '\u{2029}';

/// 印はあるのにツリーのどこからも指されない文字を、直前の印の後ろへ戻す。戻したら真。
///
/// 句点だけ、見出しだけが指されていないページが実物にある。数文字のためにページごと行から
/// 組み直すと、作者の段落をすべて失う。約物は前の文の続き、それ以外は独立した段落とする。
/// 戻す量が多いときは構造ツリーそのものを疑い、何もしない（行の経路へ回る）。
fn restore_unreferenced(runs: &mut HashMap<i32, String>, left: &HashMap<i32, String>) -> bool {
    let ink = |text: &String| ink_count(std::iter::once(text.as_str()));
    let mut lost: Vec<i32> = left
        .iter()
        .filter(|(_, text)| ink(text) > 0)
        .map(|(mcid, _)| *mcid)
        .collect();
    let amount: usize = lost.iter().map(|mcid| ink(&left[mcid])).sum();
    if amount == 0 || amount > 40 || amount * 10 > runs.values().map(ink).sum() {
        return false;
    }
    lost.sort_unstable();
    for mcid in lost {
        let Some(before) = runs
            .keys()
            .copied()
            .filter(|other| *other < mcid && !left.contains_key(other))
            .max()
        else {
            continue;
        };
        let text = &left[&mcid];
        let target = runs.entry(before).or_default();
        if text.chars().any(char::is_alphanumeric) {
            target.push(APART);
            target.push_str(text);
            target.push(APART);
        } else {
            target.push_str(text);
        }
    }
    true
}

/// marked content の番号ごとに文字を集める。
///
/// **番号を持たない空白は、直前の番号へ付ける。** Word は語の切れ目に置く空白を
/// 別の断片として出すことがあり、落とすと「思った？ 残念ながら」の空白が消える。
///
/// **番号を持たない文字のほうは落とす。** タグ付きの PDF で印の外にあるものは
/// `/Artifact`、すなわちヘッダー・フッター・ページ番号である。直前の段落へ
/// 付けると、ページ番号が本文の末尾に貼り付く。
fn runs_by_mcid(glyphs: &[Glyph]) -> HashMap<i32, String> {
    let mut runs: HashMap<i32, String> = HashMap::new();
    let mut last: Option<i32> = None;
    for glyph in glyphs {
        let target = if glyph.mcid >= 0 {
            last = Some(glyph.mcid);
            Some(glyph.mcid)
        } else if glyph.ch.is_whitespace() {
            last
        } else {
            None
        };
        let Some(target) = target else {
            continue;
        };
        runs.entry(target).or_default().push(glyph.ch);
    }
    runs
}

// 深さだけでは、循環や枝の多い構造木を抑えられない。予算を使い切ったら
// タグ付きの結果を捨て、上限のある字形の経路を使う。
struct TaggedBudget {
    visits: usize,
    bytes: usize,
}

impl TaggedBudget {
    fn visit(&mut self) -> bool {
        let Some(remaining) = self.visits.checked_sub(1) else {
            return false;
        };
        self.visits = remaining;
        true
    }

    fn append(&mut self, target: &mut String, text: &str) -> Result<(), ()> {
        self.bytes = self.bytes.checked_sub(text.len()).ok_or(())?;
        target.push_str(text);
        Ok(())
    }
}

/// 段落になる型の要素で切り出しながら、木を深さ優先で辿る。
///
/// 深さに上限を置くのは、壊れた PDF が作る循環から戻ってこなくならないため。
fn walk(
    bindings: &dyn PdfiumLibraryBindings,
    element: FPDF_STRUCTELEMENT,
    runs: &mut HashMap<i32, String>,
    depth: usize,
    out: &mut Vec<String>,
    budget: &mut TaggedBudget,
) -> Result<String, ()> {
    if depth > 32 {
        return Err(());
    }
    let kind = element_type(bindings, element);
    let children = unsafe { bindings.FPDF_StructElement_CountChildren(element) };
    let mut collected = String::new();
    for index in 0..children {
        if !budget.visit() {
            return Err(());
        }
        let child = unsafe { bindings.FPDF_StructElement_GetChildAtIndex(element, index) };
        if !child.is_null() {
            let text = walk(bindings, child, runs, depth + 1, out, budget)?;
            budget.append(&mut collected, &text)?;
            continue;
        }
        let mcid = unsafe { bindings.FPDF_StructElement_GetChildMarkedContentID(element, index) };
        if mcid >= 0 {
            // **一つの印は一度しか使わない。** Word の縦書きの PDF は、ページの頭の要素が同じ印を
            // 続けて何度も参照していることがあり、そのまま足すと文が繰り返される。
            if let Some(text) = runs.remove(&mcid) {
                budget.append(&mut collected, &text)?;
            }
        }
    }
    if is_block(&kind) {
        out.push(collected);
        return Ok(String::new());
    }
    Ok(collected)
}

fn is_block(kind: &str) -> bool {
    matches!(
        kind,
        "P" | "H1" | "H2" | "H3" | "H4" | "H5" | "H6" | "LI" | "LBody" | "Lbl" | "Figure"
    )
}

/// 段落の中の改行を畳む。
///
/// この改行は折り返しであって、作者が入れた行送りではない。棚の実物 4 冊の
/// 1,123 か所を、行が右端まで届いているかで調べたところ、折り返し以外の改行は
/// 一つも無かった。作者が行を空けるときは段落そのものが変わる。
fn tidy(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\r' && ch != '\n' {
            out.push(ch);
            continue;
        }
        // 続く改行をまとめて食べてから、繋ぎ目を見る。
        while chars
            .peek()
            .is_some_and(|next| *next == '\r' || *next == '\n')
        {
            chars.next();
        }
        if layout::needs_space(out.chars().last(), chars.peek().copied()) {
            out.push(' ');
        }
    }
    out.trim().to_string()
}

fn element_type(bindings: &dyn PdfiumLibraryBindings, element: FPDF_STRUCTELEMENT) -> String {
    let length = unsafe { bindings.FPDF_StructElement_GetType(element, std::ptr::null_mut(), 0) };
    if !(3..=256).contains(&length) {
        return String::new();
    }
    let mut buffer = vec![0u8; length as usize];
    unsafe {
        bindings.FPDF_StructElement_GetType(
            element,
            buffer.as_mut_ptr() as *mut std::ffi::c_void,
            length,
        )
    };
    decode_utf16(&buffer)
}

fn decode_utf16(buffer: &[u8]) -> String {
    let units: Vec<u16> = buffer
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| u16::from_le_bytes(*pair))
        .take_while(|unit| *unit != 0)
        .collect();
    String::from_utf16_lossy(&units)
}

/// ページごとの段落を一本に繋ぐ。
///
/// **ページの最後の行が行の終わりまで届いていれば、その段落は次のページへ続いている。**
/// 文末の約物で見分ける方法もあるが、段落の途中の改ページが句点の直後に来ると
/// 切り違える。棚の実物 63 か所では、二つの判定は完全に一致した。
fn join_pages<'a>(
    per_page: &[Vec<String>],
    pages: &'a [PageWork],
    metrics: impl Fn(&'a PageWork) -> &'a Metrics,
) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (index, paragraphs) in per_page.iter().enumerate() {
        let continues = index > 0 && {
            let previous = &pages[index - 1];
            let body = match previous.tagged {
                Some(_) => &previous.body,
                None => &previous.lines,
            };
            layout::reaches(body, metrics(previous)).last() == Some(&true)
        };
        for (position, paragraph) in paragraphs.iter().enumerate() {
            let merge = position == 0
                && continues
                && !paragraph.is_empty()
                && out.last().is_some_and(|last| !last.is_empty());
            if merge {
                if let Some(last) = out.last_mut() {
                    if layout::needs_space(last.chars().last(), paragraph.chars().next()) {
                        last.push(' ');
                    }
                    last.push_str(paragraph);
                }
                continue;
            }
            push_paragraph(&mut out, paragraph);
        }
    }
    while out.last().is_some_and(String::is_empty) {
        out.pop();
    }
    out
}

/// 空行が続いても一つにまとめる。先頭の空行は落とす。
fn push_paragraph(out: &mut Vec<String>, paragraph: &str) {
    if paragraph.is_empty() && (out.is_empty() || out.last().is_some_and(String::is_empty)) {
        return;
    }
    out.push(paragraph.to_string());
}

#[cfg(test)]
mod tests {
    use super::*;

    /// どこからも指されない句点は前の文へ、見出しは独立した段落へ戻す。多ければ触らない。
    #[test]
    fn unreferenced_marks_go_back_after_the_mark_before_them() {
        let body = "本文".repeat(20);
        let all = HashMap::from([
            (0, body.clone()),
            (1, "。".to_string()),
            (2, body.clone()),
            (3, "見出し".to_string()),
        ]);
        let left = HashMap::from([(1, "。".to_string()), (3, "見出し".to_string())]);
        let mut runs = all.clone();
        assert!(restore_unreferenced(&mut runs, &left));
        assert_eq!(runs[&0], format!("{body}。"));
        assert_eq!(runs[&2], format!("{body}{APART}見出し{APART}"));

        let mut runs = all.clone();
        assert!(!restore_unreferenced(
            &mut runs,
            &HashMap::from([(2, body)])
        ));
        assert_eq!(runs, all);
    }
}
