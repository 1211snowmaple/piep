//! 絵から読み取った行を、読む順に並べる。
//!
//! 認識は一行の中の字の順は正しく返すが、行どうしの順は縦書きで崩れ、一列が途中で分かれる
//! こともある。実物の縦書きの紙面では、返ってきた順のままだと三分の一しか合わなかった。
//! そこで、まず同じ列（行）の切れ端をつなぎ、紙面を余白で切り分けながら順を決める。

use super::layout::Line;
use super::recognize::RecognizedLine;

/// 切り分けの深さの上限。段組の中の枠までで、実物は 3 に収まる。
const DEPTH: usize = 12;

pub(super) fn arrange(found: &[RecognizedLine]) -> Vec<Line> {
    let mut lines: Vec<Line> = found.iter().map(RecognizedLine::line).collect();
    let size = usual_size(&lines);
    if size <= 0.0 {
        return Vec::new();
    }
    // ふりがな。本文の行の間に割り込むと文が切れるので除く。
    lines.retain(|line| line.size() > size * 0.65 || !line.text.chars().all(is_kana));
    let lines = join_pieces(lines, size);
    let vertical = lines.iter().filter(|line| line.vertical);
    let vertical: usize = vertical.map(|line| line.text.chars().count()).sum();
    let all: usize = lines.iter().map(|line| line.text.chars().count()).sum();
    let mut out = Vec::with_capacity(lines.len());
    split(lines, size, vertical * 2 > all, DEPTH, &mut out);
    out
}

/// 本文の字の大きさ。字数で重みを付けた中央値。
fn usual_size(lines: &[Line]) -> f32 {
    let mut sizes: Vec<(f32, usize)> = lines
        .iter()
        .map(|line| (line.size(), line.text.chars().count()))
        .collect();
    sizes.sort_by(|left, right| left.0.total_cmp(&right.0));
    let half = sizes.iter().map(|(_, count)| count).sum::<usize>() / 2;
    let mut seen = 0;
    sizes
        .iter()
        .find(|(_, count)| {
            seen += count;
            seen > half
        })
        .map_or(0.0, |(size, _)| *size)
}

fn is_kana(ch: char) -> bool {
    ('\u{3040}'..='\u{30FF}').contains(&ch)
}

/// 同じ列（行）で途中で分かれたものをつなぐ。
///
/// 段組の段の間も、二、三字ぶんしか空いていないことがある。**頭の位置がほかの列と揃っている
/// ものは、段の始まりと見てつながない。**
fn join_pieces(mut lines: Vec<Line>, size: f32) -> Vec<Line> {
    // 読み進む向きに並べておけば、つなぐ相手はいつも後ろにいる。
    lines.sort_by(|left, right| start(left).total_cmp(&start(right)));
    let heads: Vec<(bool, f32)> = lines
        .iter()
        .map(|line| (line.vertical, start(line)))
        .collect();
    let is_head = |line: &Line| {
        let same = |(vertical, head): &&(bool, f32)| {
            *vertical == line.vertical && (head - start(line)).abs() <= size * 0.7
        };
        heads.iter().filter(same).count() > 3
    };
    let mut out: Vec<Line> = Vec::with_capacity(lines.len());
    for line in lines {
        if is_head(&line) {
            out.push(line);
            continue;
        }
        let before = out.iter_mut().find(|before| {
            let gap = start(&line) - end(before);
            before.vertical == line.vertical
                && (across(before) - across(&line)).abs() <= size * 0.45
                && gap > -size * 0.5
                && gap <= size * 2.5
        });
        match before {
            Some(before) => {
                before.text.push_str(&line.text);
                before.left = before.left.min(line.left);
                before.right = before.right.max(line.right);
                before.bottom = before.bottom.min(line.bottom);
                before.top = before.top.max(line.top);
            }
            None => out.push(line),
        }
    }
    out
}

/// 読み進む向きの始まりと終わり、それと直交する向きの中心。
fn start(line: &Line) -> f32 {
    if line.vertical {
        -line.top
    } else {
        line.left
    }
}

fn end(line: &Line) -> f32 {
    if line.vertical {
        -line.bottom
    } else {
        line.right
    }
}

fn across(line: &Line) -> f32 {
    if line.vertical {
        line.middle()
    } else {
        (line.top + line.bottom) / 2.0
    }
}

/// 端から端まで何も無い帯で紙面を分け、分けたものを読む順に並べる。上下の帯を先に見る。
fn split(mut lines: Vec<Line>, size: f32, vertical: bool, depth: usize, out: &mut Vec<Line>) {
    if depth > 0 && lines.len() > 1 {
        let down = |line: &Line| (-line.top, -line.bottom);
        let sideways = |line: &Line| {
            if vertical {
                (-line.right, -line.left)
            } else {
                (line.left, line.right)
            }
        };
        for parts in [cut(&lines, size, down), cut(&lines, size * 1.5, sideways)] {
            if parts.len() > 1 {
                for part in parts {
                    split(part, size, vertical, depth - 1, out);
                }
                return;
            }
        }
    }
    lines.sort_by(|left, right| {
        // 縦と横が混ざっていても、比べ方は一つにする。組ごとに変えると順が定まらない。
        if vertical {
            right.middle().total_cmp(&left.middle())
        } else {
            right.top.total_cmp(&left.top)
        }
    });
    out.append(&mut lines);
}

/// `span` の向きに `gap` 以上の空きがあるところで分ける。
fn cut(lines: &[Line], gap: f32, span: impl Fn(&Line) -> (f32, f32)) -> Vec<Vec<Line>> {
    let mut sorted = lines.to_vec();
    sorted.sort_by(|left, right| span(left).0.total_cmp(&span(right).0));
    let mut parts: Vec<Vec<Line>> = Vec::new();
    let mut reached = f32::MIN;
    for line in sorted {
        let (from, to) = span(&line);
        match parts.last_mut() {
            Some(part) if from - reached < gap => part.push(line),
            _ => parts.push(vec![line]),
        }
        reached = reached.max(to);
    }
    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(text: &str, left: f32, top: f32, vertical: bool) -> RecognizedLine {
        let long = 10.0 * text.chars().count() as f32;
        let (wide, high) = if vertical { (10.0, long) } else { (long, 10.0) };
        RecognizedLine {
            text: text.into(),
            left,
            right: left + wide,
            bottom: top - high,
            top,
            vertical,
        }
    }

    fn texts(lines: &[Line]) -> Vec<&str> {
        lines.iter().map(|line| line.text.as_str()).collect()
    }

    /// 上下二段の縦書き。上の段を右から左へ読み終えてから、下の段へ移る。
    #[test]
    fn columns_are_read_tier_by_tier_from_the_right() {
        let lines = arrange(&[
            found("上の左の列", 100.0, 300.0, true),
            found("下の右の列", 120.0, 200.0, true),
            found("上の右の列", 120.0, 300.0, true),
            found("下の左の列", 100.0, 200.0, true),
        ]);
        assert_eq!(
            texts(&lines),
            ["上の右の列", "上の左の列", "下の右の列", "下の左の列"]
        );
    }

    /// 途中で分かれた一列はつなぎ、間に挟まったふりがなは落とす。
    #[test]
    fn split_columns_are_joined_and_ruby_is_dropped() {
        let mut ruby = found("ふり", 131.0, 300.0, true);
        ruby.right = ruby.left + 5.0;
        let lines = arrange(&[
            found("列の後ろ", 120.0, 245.0, true),
            ruby,
            found("列の前半分", 120.5, 300.0, true),
            found("次の列になる", 100.0, 300.0, true),
        ]);
        assert_eq!(texts(&lines), ["列の前半分列の後ろ", "次の列になる"]);
    }

    /// 横書きの段組は左の段から読む。
    #[test]
    fn rows_are_read_from_the_left_column() {
        let lines = arrange(&[
            found("左の一行目", 0.0, 300.0, false),
            found("右の一行目", 100.0, 300.0, false),
            found("左の二行目", 0.0, 285.0, false),
            found("右の二行目", 100.0, 285.0, false),
        ]);
        assert_eq!(
            texts(&lines),
            ["左の一行目", "左の二行目", "右の一行目", "右の二行目"]
        );
    }
}
