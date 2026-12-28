//! 文字の位置から行と段落を組み直す。タグが無い PDF のための経路。

use pdfium_render::prelude::*;
use std::collections::HashMap;
use std::os::raw::c_double;

/// ページ上の一文字。
pub(super) struct Glyph {
    pub ch: char,
    /// 文字の原点（ベースライン）。
    ///
    /// **字形の外接矩形で行をまとめてはいけない。** `FPDFText_GetCharBox` は
    /// インクの矩形を返すので、「。」「、」「っ」が本文と違う高さに出る。実物で
    /// 試すと、37行のページが 206 行に割れた。
    pub origin_y: f64,
    pub left: f32,
    pub right: f32,
    pub bottom: f32,
    pub top: f32,
    /// この文字が属する marked content の番号。持たないときは負。
    pub mcid: i32,
}

/// 一行。縦書きでは一列。
#[derive(Debug, Clone)]
pub(super) struct Line {
    pub text: String,
    pub origin_y: f64,
    pub left: f32,
    pub right: f32,
    pub bottom: f32,
    pub top: f32,
    pub vertical: bool,
}

impl Line {
    pub(super) fn middle(&self) -> f32 {
        (self.left + self.right) / 2.0
    }

    /// 読み進むと小さくなる位置。横書きは上から下、縦書きは右から左。
    fn position(&self) -> f64 {
        if self.vertical {
            f64::from(self.middle())
        } else {
            self.origin_y
        }
    }

    /// 文字の大きさ。
    pub(super) fn size(&self) -> f32 {
        if self.vertical {
            self.right - self.left
        } else {
            (self.top - self.bottom).max(1.0)
        }
    }

    fn is_blank(&self) -> bool {
        self.text.trim().is_empty()
    }

    /// 縦書きの一字ぶんに見えるか。二桁の数字や「!?」は、横に並べて一字ぶんに収めてある。
    fn is_cell(&self) -> bool {
        !self.is_blank()
            && self.text.trim().chars().count() <= 3
            && self.right - self.left <= self.size() * 1.7
    }

    /// 数字だけの行なら、その番号。前後の飾りの線は見ない。
    fn page_number(&self) -> Option<u32> {
        let text = self
            .text
            .trim_matches(|ch: char| ch.is_whitespace() || "-‐–—―－".contains(ch));
        text.parse().ok()
    }
}

/// 組みの寸法。文書全体から一度だけ推定する。
///
/// ページごとに測ると、最後のページのように行数の少ないページで右端を見誤る。
pub(super) struct Metrics {
    /// 本文の行送り。最頻値を採る。
    pub pitch: f64,
    /// 本文の右端。
    pub right: f32,
    /// 縦書きの列の送り。
    pub column_pitch: f64,
    /// 縦書きのいちばん長い列の長さ。
    pub depth: f32,
}

impl Metrics {
    /// 行が右端まで届いたと見なす許容。
    ///
    /// **字幅ではなく行送りから採る。** 禁則処理で 1〜2 字ぶん手前で折り返す行が
    /// あり、字幅ちょうどで測ると、それを段落の終わりと読み違える。棚の実物で
    /// 両方を測ったところ、行送りから採るほうが作り手をまたいで安定していた
    /// （段落の一致率で 92〜99% 対 84〜100%）。
    pub fn tolerance(&self) -> f32 {
        if self.pitch > 0.0 {
            (self.pitch * 1.2) as f32
        } else {
            12.0
        }
    }
}

/// pdfium が返す一単位を文字にする。基本面の外の文字（𠮷 など）は UTF-16 の二単位に分かれて
/// 届くことがあるので、前半を `high` に覚えておき、後半とつないで一文字にする。
fn joined_char(high: &mut Option<u16>, code: u32) -> Option<char> {
    if let Some(ch) = char::from_u32(code) {
        *high = None;
        return Some(ch);
    }
    let unit = u16::try_from(code).ok()?;
    match high.take() {
        Some(first) => char::decode_utf16([first, unit]).next()?.ok(),
        None => {
            *high = Some(unit);
            None
        }
    }
}

/// 縦書き用の字形で書かれた約物を、ふつうの約物へ直す。読む画面は組み方に合わせて字形を選ぶので、
/// 縦の字形のままだと横書きで寝てしまい、検索でも引けない。
fn upright(ch: char) -> char {
    match ch {
        '\u{FE10}' => '，',
        '\u{FE11}' => '、',
        '\u{FE12}' => '。',
        '\u{FE13}' => '：',
        '\u{FE14}' => '；',
        '\u{FE15}' => '！',
        '\u{FE16}' => '？',
        '\u{FE17}' => '〖',
        '\u{FE18}' => '〗',
        '\u{FE19}' => '…',
        '\u{FE30}' => '‥',
        '\u{FE31}' => '—',
        '\u{FE32}' => '–',
        '\u{FE33}' => '＿',
        '\u{FE35}' => '（',
        '\u{FE36}' => '）',
        '\u{FE37}' => '｛',
        '\u{FE38}' => '｝',
        '\u{FE39}' => '〔',
        '\u{FE3A}' => '〕',
        '\u{FE3B}' => '【',
        '\u{FE3C}' => '】',
        '\u{FE3D}' => '《',
        '\u{FE3E}' => '》',
        '\u{FE3F}' => '〈',
        '\u{FE40}' => '〉',
        '\u{FE41}' => '「',
        '\u{FE42}' => '」',
        '\u{FE43}' => '『',
        '\u{FE44}' => '』',
        other => other,
    }
}

/// 空白と制御文字を除く文字数。
pub(super) fn ink(bindings: &dyn PdfiumLibraryBindings, text_page: FPDF_TEXTPAGE) -> usize {
    let count = unsafe { bindings.FPDFText_CountChars(text_page) };
    (0..count)
        .filter(|index| {
            let code = unsafe { bindings.FPDFText_GetUnicode(text_page, *index) };
            char::from_u32(code).is_none_or(|ch| !ch.is_whitespace() && !ch.is_control())
        })
        .count()
}

/// ページの文字を、位置と marked content の番号付きで読む。
pub(super) fn read_glyphs(
    bindings: &dyn PdfiumLibraryBindings,
    text_page: FPDF_TEXTPAGE,
) -> Vec<Glyph> {
    let count = unsafe { bindings.FPDFText_CountChars(text_page) };
    let mut glyphs = Vec::with_capacity(count.max(0) as usize);
    // 同じ文字オブジェクトの番号を何度も引かない。ページ 1,300 文字に対して
    // オブジェクトは数十しかない。
    let mut object_mcid = HashMap::new();
    let mut high = None;
    for index in 0..count {
        let code = unsafe { bindings.FPDFText_GetUnicode(text_page, index) };
        let Some(ch) = joined_char(&mut high, code) else {
            continue;
        };
        let (mut x, mut y): (c_double, c_double) = (0.0, 0.0);
        unsafe {
            bindings.FPDFText_GetCharOrigin(text_page, index, &mut x, &mut y);
        }
        let mut rect = FS_RECTF {
            left: 0.0,
            top: 0.0,
            right: 0.0,
            bottom: 0.0,
        };
        unsafe {
            bindings.FPDFText_GetLooseCharBox(text_page, index, &mut rect);
        }
        let object = unsafe { bindings.FPDFText_GetTextObject(text_page, index) };
        let key = object as usize;
        let mcid = *object_mcid
            .entry(key)
            .or_insert_with(|| unsafe { bindings.FPDFPageObj_GetMarkedContentID(object) });
        glyphs.push(Glyph {
            ch: upright(ch),
            origin_y: y,
            left: rect.left,
            right: rect.right,
            bottom: rect.bottom,
            top: rect.top,
            mcid,
        });
    }
    glyphs
}

/// 原点の高さが変わったところで行を切る。縦書きでは一字ずつの行になるので、続けて
/// [`join_columns`] に通す。
pub(super) fn group_lines<'a>(glyphs: impl IntoIterator<Item = &'a Glyph>) -> Vec<Line> {
    let mut lines: Vec<Line> = Vec::new();
    for glyph in glyphs {
        if glyph.ch == '\r' || glyph.ch == '\n' {
            continue;
        }
        match lines.last_mut() {
            Some(line) if (line.origin_y - glyph.origin_y).abs() <= 1.0 => {
                line.text.push(glyph.ch);
                line.left = line.left.min(glyph.left);
                line.right = line.right.max(glyph.right);
                line.bottom = line.bottom.min(glyph.bottom);
                line.top = line.top.max(glyph.top);
            }
            _ => lines.push(Line {
                text: glyph.ch.to_string(),
                origin_y: glyph.origin_y,
                left: glyph.left,
                right: glyph.right,
                bottom: glyph.bottom,
                top: glyph.top,
                vertical: false,
            }),
        }
    }
    lines
}

/// 縦書きの列が無い文書で、列と見なす字数。横書きの短い行が偶然縦に並んだものを拾わない。
const COLUMN: usize = 8;
/// 縦書きの列がある文書で、列と見なす字数。見出しや人名だけの列がある。
const SHORT_COLUMN: usize = 3;

/// 縦に組まれた文字を、列ごとに一行へまとめる。
///
/// 書字方向は PDF のどこにも書かれておらず、一冊の中で縦と横が混ざる。そのため字の並びだけで
/// 見分ける。まとめる長さは文書全体で決める。
pub(super) fn join_columns(pages: &mut [&mut Vec<Line>]) {
    let has_columns = pages
        .iter()
        .any(|lines| (0..lines.len()).any(|start| column_end(lines, start, COLUMN).is_some()));
    if !has_columns {
        return;
    }
    for lines in pages {
        let mut out: Vec<Line> = Vec::with_capacity(lines.len());
        let mut index = 0;
        while index < lines.len() {
            let end = column_end(lines, index, SHORT_COLUMN).or_else(|| {
                // 段落の終わりの一字二字だけが次の列に送られたもの。
                let previous = out.last().filter(|line| line.vertical)?;
                let first = &lines[index];
                let step = previous.middle() - first.middle();
                let beside = first.is_cell()
                    && step > 0.0
                    && step <= first.size() * 2.5
                    && (previous.top - first.top).abs() <= first.size() * 1.5;
                beside.then(|| column_end(lines, index, 1).unwrap_or(index + 1))
            });
            let Some(end) = end else {
                out.push(lines[index].clone());
                index += 1;
                continue;
            };
            let mut column = lines[index].clone();
            column.vertical = true;
            for cell in &lines[index + 1..end] {
                column.text.push_str(&cell.text);
                if !cell.is_blank() {
                    column.left = column.left.min(cell.left);
                    column.right = column.right.max(cell.right);
                    column.bottom = column.bottom.min(cell.bottom);
                    column.top = column.top.max(cell.top);
                }
            }
            out.push(column);
            index = end;
        }
        **lines = out;
    }
}

/// `start` から下へ続く字の並びの終わり。空白を除いて `least` 字に満たなければ `None`。
fn column_end(lines: &[Line], start: usize, least: usize) -> Option<usize> {
    let mut previous = lines.get(start).filter(|line| line.is_cell())?;
    let mut count = 1;
    let mut end = start + 1;
    while let Some(line) = lines.get(end) {
        // 幅の無い空白が、列の途中に別の位置で挟まることがある。
        if line.is_blank() {
            end += 1;
            continue;
        }
        let size = previous.size().max(line.size());
        let step = (previous.origin_y - line.origin_y) as f32;
        let follows = line.is_cell()
            && step > 0.0
            && step <= size * 2.2
            && (previous.middle() - line.middle()).abs() <= size * 0.35;
        if !follows {
            break;
        }
        previous = line;
        count += 1;
        end += 1;
    }
    (count >= least).then_some(end)
}

/// 毎ページの同じ高さに置かれた、数字だけの行を除く。
///
/// タグの無い PDF では、ページ番号も本文と同じ文字として届く。残すと、ページをまたぐ段落が
/// 番号で切れる。三ページ以上で同じ高さにあり、番号が増えていくものだけを柱と見なす。
pub(super) fn drop_page_numbers(pages: &mut [&mut Vec<Line>]) {
    let found: Vec<(i64, u32)> = pages
        .iter()
        .flat_map(|lines| lines.iter())
        .filter_map(|line| Some((line.origin_y.round() as i64, line.page_number()?)))
        .collect();
    let is_folio = |line: &Line| {
        let Some(own) = line.page_number() else {
            return false;
        };
        let height = line.origin_y.round() as i64;
        let numbers: Vec<u32> = found
            .iter()
            .filter(|(other, _)| (other - height).abs() <= 1)
            .map(|(_, number)| *number)
            .collect();
        numbers.len() >= 3
            && numbers.contains(&own)
            && numbers.windows(2).all(|pair| pair[0] < pair[1])
    };
    for lines in pages {
        lines.retain(|line| !is_folio(line));
    }
}

/// 文書全体の行から、行送りと右端を推定する。
///
/// `grain` は行送りをそろえる細かさ。文字の層なら 0.1pt で最頻値が立つ（丸めないと一致しない）。
/// 絵から読み取った枠は 1pt ほど揺れるので、粗くそろえる。
pub(super) fn measure(pages: &[&[Line]], grain: f64) -> Metrics {
    let mut gaps: Vec<i64> = Vec::new();
    let mut column_gaps: Vec<i64> = Vec::new();
    let mut right = 0.0f32;
    let mut depth = 0.0f32;
    for lines in pages {
        for pair in lines.windows(2) {
            let gap = pair[0].position() - pair[1].position();
            if pair[0].vertical == pair[1].vertical && gap > 0.5 {
                let rounded = (gap / grain).round() as i64;
                if pair[0].vertical {
                    column_gaps.push(rounded);
                } else {
                    gaps.push(rounded);
                }
            }
        }
        for line in lines.iter() {
            if line.vertical {
                depth = depth.max(line.top - line.bottom);
            } else {
                right = right.max(line.right);
            }
        }
    }
    let pitch = |gaps: &[i64]| mode(gaps).map(|value| value as f64 * grain).unwrap_or(0.0);
    Metrics {
        pitch: pitch(&gaps),
        right,
        column_pitch: pitch(&column_gaps),
        depth,
    }
}

fn mode(values: &[i64]) -> Option<i64> {
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    let mut best = None;
    let mut best_count = 0usize;
    let mut index = 0usize;
    while index < sorted.len() {
        let value = sorted[index];
        let mut end = index;
        while end < sorted.len() && sorted[end] == value {
            end += 1;
        }
        if end - index > best_count {
            best_count = end - index;
            best = Some(value);
        }
        index = end;
    }
    best
}

/// 各行が、行の終わりまで届いているか。届いた行の次は、折り返した続きである。
pub(super) fn reaches(lines: &[Line], metrics: &Metrics) -> Vec<bool> {
    let mut out = Vec::with_capacity(lines.len());
    let mut start = 0;
    while start < lines.len() {
        let end = frame_end(lines, start, metrics);
        let limit = frame_right(&lines[start..end], metrics);
        for line in &lines[start..end] {
            out.push(if line.vertical {
                column_reaches(line, lines, metrics)
            } else {
                line.right >= limit - metrics.tolerance()
            });
        }
        start = end;
    }
    out
}

/// 行送りが続いている、ひとまとまりの行の終わり。
fn frame_end(lines: &[Line], start: usize, metrics: &Metrics) -> usize {
    let mut end = start + 1;
    while end < lines.len() {
        let (previous, line) = (&lines[end - 1], &lines[end]);
        let gap = previous.origin_y - line.origin_y;
        if line.vertical || previous.vertical || gap <= 0.0 || gap > metrics.pitch * 1.5 {
            break;
        }
        end += 1;
    }
    end
}

/// まとまりの右端。
///
/// 挿絵の脇などの細い枠では、折り返しの位置が本文と違う。**同じ位置で折り返した行が
/// 三行以上並ぶときだけ**枠の右端を採る。会話だけの短い行の並びを、枠と取り違えない。
fn frame_right(frame: &[Line], metrics: &Metrics) -> f32 {
    let right = frame.iter().map(|line| line.right).fold(0.0, f32::max);
    let full = frame
        .iter()
        .filter(|line| (line.right - right).abs() <= 2.0)
        .count();
    if full >= 3 && full * 3 >= frame.len() {
        right
    } else {
        metrics.right
    }
}

/// 列が、同じ段のいちばん長い列の下端まで届いているか。
///
/// 段は上端の高さで見分ける。どの列も短い段には折り返しが無いので、文書でいちばん長い列とも
/// 比べる。
fn column_reaches(column: &Line, lines: &[Line], metrics: &Metrics) -> bool {
    let tier = || {
        lines
            .iter()
            .filter(|line| line.vertical && (line.top - column.top).abs() <= column.size() * 1.5)
    };
    let bottom = tier().map(|line| line.bottom).fold(f32::MAX, f32::min);
    let top = tier().map(|line| line.top).fold(f32::MIN, f32::max);
    top - bottom >= metrics.depth * 0.5 && column.bottom <= bottom + column.size() * 1.6
}

/// 行を段落へ組み直す。空文字列は空行を表す。
///
/// 判定は三つ。行送りが本文の 1.5 倍を超えたら空行、前の行が行の終わりまで届いて
/// いれば折り返し、届いていなければ段落の終わり。縦書きの列も、送る向きが違うだけで
/// 同じ決まりで組める。
pub(super) fn reflow(lines: &[Line], metrics: &Metrics) -> Vec<String> {
    let Some(first) = lines.first() else {
        return Vec::new();
    };
    let reaches = reaches(lines, metrics);
    let mut out = Vec::new();
    let mut current = first.text.clone();
    for (index, pair) in lines.windows(2).enumerate() {
        let (previous, line) = (&pair[0], &pair[1]);
        let turned = previous.vertical != line.vertical;
        let gap = previous.position() - line.position();
        let pitch = if line.vertical {
            metrics.column_pitch
        } else {
            metrics.pitch
        };
        if turned || (pitch > 0.0 && gap > pitch * 1.5) {
            out.push(std::mem::take(&mut current));
            out.push(String::new());
        } else if reaches[index] {
            if needs_space(current.chars().last(), line.text.chars().next()) {
                current.push(' ');
            }
            current.push_str(&line.text);
            continue;
        } else {
            out.push(std::mem::take(&mut current));
        }
        current = line.text.clone();
    }
    out.push(current);
    out
}

/// 折り返しを繋ぐとき、間に空白が要るか。
///
/// 日本語は語を空白で分けないので、折り返した行はそのまま繋ぐ。**欧文は繋ぐと
/// 語が潰れる。** 行末で切れた単語は PDF に空白として残らないため、字の種類で
/// 判断するしかない。
pub(super) fn needs_space(previous: Option<char>, next: Option<char>) -> bool {
    let (Some(previous), Some(next)) = (previous, next) else {
        return false;
    };
    previous.is_ascii_alphanumeric() && next.is_ascii_alphanumeric()
}

/// 組み直した結果が、文章として読めているか。
///
/// 字の並びから向きを見分けられないと、一文字ずつが別の行になる。**文字は一つも
/// 落ちないので、欠落の検査では気づけない。** 段落あたりの字数で見張る。
pub(super) fn looks_scrambled(paragraphs: &[String]) -> bool {
    let filled: Vec<usize> = paragraphs
        .iter()
        .map(|text| text.chars().count())
        .filter(|count| *count > 0)
        .collect();
    if filled.len() < 8 {
        return false;
    }
    let short = filled.iter().filter(|count| **count <= 2).count();
    short * 2 > filled.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(text: &str, origin_y: f64, left: f32, right: f32) -> Line {
        Line {
            text: text.into(),
            origin_y,
            left,
            right,
            bottom: origin_y as f32 - 2.0,
            top: origin_y as f32 + 8.0,
            vertical: false,
        }
    }

    /// 挿絵の脇の細い枠では、本文より手前で折り返す。長さのまちまちな行は枠と見なさない。
    #[test]
    fn a_narrow_frame_wraps_at_its_own_edge() {
        let page = [
            line("本文の長い行一", 180.0, 20.0, 400.0),
            line("本文の終わり。", 166.0, 20.0, 90.0),
            line("枠の一行目", 100.0, 20.0, 200.0),
            line("枠の二行目", 86.0, 20.0, 200.0),
            line("枠の三行目", 72.0, 20.0, 200.0),
            line("終わり。", 58.0, 20.0, 80.0),
        ];
        let paragraphs = reflow(&page, &measure(&[&page], 0.1));
        assert_eq!(
            paragraphs,
            [
                "本文の長い行一本文の終わり。",
                "",
                "枠の一行目枠の二行目枠の三行目終わり。"
            ]
        );
        let talk = [
            line("本文の長い行一", 180.0, 20.0, 400.0),
            line("「はい」", 166.0, 20.0, 60.0),
            line("「いいえ」", 152.0, 20.0, 70.0),
            line("「そうですか」", 138.0, 20.0, 90.0),
        ];
        assert_eq!(reflow(&talk, &measure(&[&talk], 0.1)).len(), 3);
    }

    #[test]
    fn a_character_split_into_two_units_is_joined() {
        let mut high = None;
        let read = [0x5409, 0xD842, 0xDFB7, 0x91CE, 0xD842, 0x91CE, 0xDFB7]
            .into_iter()
            .filter_map(|code| joined_char(&mut high, code))
            .collect::<String>();
        assert_eq!(read, "吉𠮷野野");
    }
}
