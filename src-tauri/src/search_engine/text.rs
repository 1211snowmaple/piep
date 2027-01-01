use std::borrow::Cow;
use std::collections::{BTreeSet, HashSet};

use serde_json::Value;

use super::normalization::{
    find_token_match_span, normalize_for_search, query_variants, reading_kana_text,
    reading_romaji_text, search_index_text, synonym_variants,
};
use crate::models::{SearchHighlight, SearchHighlightSegment};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchTerm {
    pub raw: String,
    pub normalized: String,
    pub variants: Vec<String>,
    pub synonyms: Vec<String>,
    pub is_phrase: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedSearchQuery {
    pub include: Vec<SearchTerm>,
    pub exclude: Vec<SearchTerm>,
}

#[derive(Debug, Clone, Default)]
pub struct SearchDocument {
    pub title: String,
    pub author_name: String,
    pub tags: String,
    pub series_title: String,
    pub excerpt: String,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SearchScoreReason {
    pub field: String,
    pub match_type: String,
    pub term: String,
    pub contribution: f64,
    pub detail: Option<String>,
}

impl SearchDocument {
    pub fn fields(&self) -> [(&'static str, &str, f64); 6] {
        [
            ("title", self.title.as_str(), 8.0),
            ("author_name", self.author_name.as_str(), 7.0),
            ("tags", self.tags.as_str(), 6.0),
            ("series_title", self.series_title.as_str(), 5.0),
            ("excerpt", self.excerpt.as_str(), 3.0),
            ("body", self.body.as_str(), 1.0),
        ]
    }
}

/// 除く語の前に付ける印。日本語入力のまま打てる全角のマイナスも同じに読む。長音「ー」は語に使う。
fn is_exclusion_mark(c: char) -> bool {
    matches!(c, '-' | '－' | '−')
}

/// 除く語の印を `-` にそろえ、題の副題を囲む印（`夏 -海辺の話-`）を外す。
///
/// 副題を `-` で囲む題は多い。印を除く語と読むと、題をそのまま貼って探した作品が出なくなる。
/// 引用符の中は触らない。結果にもう一度掛けても変わらない。
pub(crate) fn settle_exclusion_marks(query: &str) -> String {
    let chars: Vec<char> = query.chars().collect();
    let mut openers = Vec::new();
    let mut closers = Vec::new();
    let mut quoted = false;
    for (index, &c) in chars.iter().enumerate() {
        if c == '"' {
            quoted = !quoted;
        }
        if quoted || !is_exclusion_mark(c) {
            continue;
        }
        let word = |at: Option<usize>| {
            at.and_then(|at| chars.get(at))
                .is_some_and(|&c| !c.is_whitespace() && !is_exclusion_mark(c))
        };
        let space = |at: Option<usize>| {
            at.and_then(|at| chars.get(at))
                .is_none_or(|c| c.is_whitespace())
        };
        let (before, after) = (index.checked_sub(1), Some(index + 1));
        if space(before) && word(after) {
            openers.push(index);
        } else if word(before) && space(after) {
            closers.push(index);
        }
    }
    let mut settled: Vec<Option<char>> = chars.iter().copied().map(Some).collect();
    for (order, &opener) in openers.iter().enumerate() {
        let until = openers.get(order + 1).copied().unwrap_or(chars.len());
        match closers.iter().find(|&&at| at > opener && at < until) {
            Some(&closer) => {
                settled[opener] = None;
                settled[closer] = None;
            }
            None => settled[opener] = Some('-'),
        }
    }
    settled.into_iter().flatten().collect()
}

/// 作者・シリーズの名前を、検索欄の語で照らすときの条件。除く語は、名前に含まないことを見る。
pub(crate) struct NameQuery {
    whole: String,
    include: String,
    exclude: Vec<String>,
}

impl NameQuery {
    pub fn new(query: &str) -> Self {
        let settled = settle_exclusion_marks(query.trim());
        let (exclude, include): (Vec<&str>, Vec<&str>) = settled
            .split_whitespace()
            .partition(|term| term.len() > 1 && term.starts_with('-'));
        Self {
            whole: query.trim().to_ascii_lowercase(),
            include: if exclude.is_empty() {
                settled.trim().to_ascii_lowercase()
            } else {
                include.join(" ").to_ascii_lowercase()
            },
            exclude: exclude
                .iter()
                .map(|term| term[1..].to_ascii_lowercase())
                .collect(),
        }
    }

    /// 名前か説明のどちらかが一致するか。打ったとおりの字を含む名前は、除く語があっても一致とする。
    pub fn matches(&self, name: &str, description: Option<&str>) -> bool {
        let texts: Vec<String> = std::iter::once(name)
            .chain(description)
            .map(str::to_ascii_lowercase)
            .collect();
        texts.iter().any(|text| text.contains(&self.whole))
            || (texts.iter().any(|text| text.contains(&self.include))
                && !self
                    .exclude
                    .iter()
                    .any(|word| texts.iter().any(|text| text.contains(word))))
    }
}

pub fn parse_search_query(query: &str) -> ParsedSearchQuery {
    let mut parsed = ParsedSearchQuery::default();
    let query = settle_exclusion_marks(query);
    let mut chars = query.trim().chars().peekable();

    while chars.peek().is_some() {
        while matches!(chars.peek(), Some(c) if c.is_whitespace()) {
            chars.next();
        }
        if chars.peek().is_none() {
            break;
        }

        let mut excluded = false;
        if chars.peek() == Some(&'-') {
            excluded = true;
            chars.next();
        }

        let mut is_phrase = false;
        let mut raw = String::new();
        if chars.peek() == Some(&'"') {
            is_phrase = true;
            chars.next();
            for c in chars.by_ref() {
                if c == '"' {
                    break;
                }
                raw.push(c);
            }
        } else {
            while let Some(&c) = chars.peek() {
                if c.is_whitespace() {
                    break;
                }
                raw.push(c);
                chars.next();
            }
        }

        let normalized = normalize_search_text(&raw);
        if normalized.is_empty() {
            continue;
        }

        let term = SearchTerm {
            raw: raw.trim().to_string(),
            normalized,
            variants: query_variants(raw.trim()),
            synonyms: synonym_variants(raw.trim()),
            is_phrase,
        };
        if excluded {
            parsed.exclude.push(term);
        } else {
            parsed.include.push(term);
        }
    }

    parsed
}

pub fn normalize_search_text(input: &str) -> String {
    normalize_for_search(input)
}

pub fn extract_search_body(data: &Value, source: &str) -> String {
    if source == "pixiv" {
        return data
            .get("text")
            .or_else(|| data.get("detail").and_then(|d| d.get("text")))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
    }

    if source == "fanbox" {
        let post = crate::fanbox_api::payload::post_or_self(data);
        if let Some(body) = post.get("body") {
            if let Some(blocks) = body.get("blocks").and_then(|b| b.as_array()) {
                return blocks
                    .iter()
                    .filter_map(|block| {
                        let block_type = block.get("type").and_then(|t| t.as_str());
                        if matches!(block_type, Some("p" | "paragraph" | "header")) {
                            block.get("text").and_then(|t| t.as_str())
                        } else {
                            None
                        }
                    })
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<&str>>()
                    .join("\n\n");
            }
            if let Some(text) = body.get("text").and_then(|t| t.as_str()) {
                return text.to_string();
            }
        }
    }

    String::new()
}

pub fn generate_ngrams_limited(text: &str, max_terms: usize) -> Vec<String> {
    let normalized = search_index_text(text);
    let mut grams = BTreeSet::new();

    for word in normalized.split_whitespace() {
        if !word.is_empty() {
            grams.insert(word.to_string());
        }
        if grams.len() >= max_terms {
            return grams.into_iter().collect();
        }
    }

    let compact: Vec<char> = normalized.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() {
        return grams.into_iter().collect();
    }
    if compact.len() == 1 {
        grams.insert(compact[0].to_string());
        return grams.into_iter().take(max_terms).collect();
    }

    for size in [2usize, 3usize] {
        if compact.len() < size {
            continue;
        }
        for window in compact.windows(size) {
            grams.insert(window.iter().collect::<String>());
            if grams.len() >= max_terms {
                return grams.into_iter().collect();
            }
        }
    }

    grams.into_iter().collect()
}

pub fn query_ngrams(term: &str) -> Vec<String> {
    generate_ngrams_limited(term, 64)
}

pub fn match_fields_and_score(
    doc: &SearchDocument,
    parsed: &ParsedSearchQuery,
) -> (Vec<String>, Vec<SearchScoreReason>, f64) {
    let mut fields = Vec::new();
    let mut reasons = Vec::new();
    let mut score = 0.0;
    let document_fields = doc.fields();
    let normalized_fields = document_fields
        .iter()
        .map(|(_, text, _)| normalize_search_text(text))
        .collect::<Vec<_>>();
    // 読みやローマ字の解析は日本語の形態素解析器を呼び、直接の比較より桁違いに
    // 重い。検索語の完全一致の表記が文書のどこかにあれば、Tantivy が順位を付け
    // 終えた結果を飾るためだけに、他の欄ごとにその代替を走らせる必要は無い。
    let term_has_direct_match = parsed
        .include
        .iter()
        .map(|term| {
            document_fields.iter().zip(&normalized_fields).any(
                |((_, field_text, _), normalized)| {
                    term.variants.iter().any(|variant| {
                        !variant.is_empty()
                            && (normalized.contains(variant) || field_text.contains(variant))
                    })
                },
            )
        })
        .collect::<Vec<_>>();

    for ((field_name, field_text, weight), field_normalized) in
        document_fields.into_iter().zip(normalized_fields)
    {
        if field_text.is_empty() {
            continue;
        }

        let allow_expensive_analysis = field_name != "body";
        let mut field_reading_kana = None;
        let mut field_reading_romaji = None;
        let mut field_grams = None;
        let mut field_score = 0.0;

        for (term_index, term) in parsed.include.iter().enumerate() {
            let direct_match = term.variants.iter().any(|variant| {
                !variant.is_empty()
                    && (field_normalized.contains(variant) || field_text.contains(variant))
            });
            if direct_match {
                let boost = if term.is_phrase { 12.0 } else { 10.0 };
                let amount = weight * boost;
                field_score += amount;
                reasons.push(SearchScoreReason {
                    field: field_name.to_string(),
                    match_type: if term.is_phrase {
                        "phrase".to_string()
                    } else {
                        "exact".to_string()
                    },
                    term: term.raw.clone(),
                    contribution: amount,
                    detail: None,
                });
                continue;
            }

            if term_has_direct_match[term_index] || !allow_expensive_analysis {
                continue;
            }

            let field_reading_kana =
                field_reading_kana.get_or_insert_with(|| reading_kana_text(field_text));

            let reading_match = term.variants.iter().any(|variant| {
                !variant.is_empty()
                    && !field_reading_kana.is_empty()
                    && field_reading_kana.contains(variant)
            });
            if reading_match {
                let amount = weight * 6.0;
                field_score += amount;
                reasons.push(SearchScoreReason {
                    field: field_name.to_string(),
                    match_type: "reading".to_string(),
                    term: term.raw.clone(),
                    contribution: amount,
                    detail: Some(field_reading_kana.clone()),
                });
                continue;
            }

            let field_reading_romaji =
                field_reading_romaji.get_or_insert_with(|| reading_romaji_text(field_text));
            let romaji_match = term.variants.iter().any(|variant| {
                !variant.is_empty()
                    && variant.is_ascii()
                    && !field_reading_romaji.is_empty()
                    && field_reading_romaji.contains(variant)
            });
            if romaji_match {
                let amount = weight * 5.5;
                field_score += amount;
                reasons.push(SearchScoreReason {
                    field: field_name.to_string(),
                    match_type: "romaji".to_string(),
                    term: term.raw.clone(),
                    contribution: amount,
                    detail: Some(field_reading_romaji.clone()),
                });
                continue;
            }

            let synonym_match = term.synonyms.iter().any(|synonym| {
                let variants = query_variants(synonym);
                variants
                    .iter()
                    .any(|variant| !variant.is_empty() && field_normalized.contains(variant))
            });
            if synonym_match {
                let amount = weight * 4.8;
                field_score += amount;
                reasons.push(SearchScoreReason {
                    field: field_name.to_string(),
                    match_type: "synonym".to_string(),
                    term: term.raw.clone(),
                    contribution: amount,
                    detail: Some(term.synonyms.join(", ")),
                });
                continue;
            }

            let grams = query_ngrams(&term.normalized);
            if grams.is_empty() {
                continue;
            }
            let field_grams = field_grams.get_or_insert_with(|| {
                generate_ngrams_limited(field_text, 4096)
                    .into_iter()
                    .collect::<HashSet<_>>()
            });
            let overlap = grams.iter().filter(|g| field_grams.contains(*g)).count();
            let ratio = overlap as f64 / grams.len() as f64;
            if ratio >= 0.45 {
                let amount = weight * ratio * 4.0;
                field_score += amount;
                reasons.push(SearchScoreReason {
                    field: field_name.to_string(),
                    match_type: "ngram".to_string(),
                    term: term.raw.clone(),
                    contribution: amount,
                    detail: Some(format!("{:.0}% gram overlap", ratio * 100.0)),
                });
            } else if weight >= 5.0 && fuzzy_close(&field_normalized, &term.normalized) {
                let amount = weight * 2.0;
                field_score += amount;
                reasons.push(SearchScoreReason {
                    field: field_name.to_string(),
                    match_type: "fuzzy".to_string(),
                    term: term.raw.clone(),
                    contribution: amount,
                    detail: None,
                });
            }
        }

        if field_score > 0.0 {
            fields.push(field_name.to_string());
            score += field_score;
        }
    }

    (fields, reasons, score)
}

pub fn make_match_highlights(
    doc: &SearchDocument,
    parsed: &ParsedSearchQuery,
) -> Vec<SearchHighlight> {
    let mut highlights = Vec::new();
    // 概要は取得元の HTML のまま入っている。印が抜粋に出ないよう、外してから切り出す。
    let fields = doc.fields().map(|(field, text, _)| {
        let text = if field == "excerpt" && text.contains('<') {
            Cow::Owned(crate::epub::xhtml::strip_tags(text))
        } else {
            Cow::Borrowed(text)
        };
        (field, text)
    });
    // 形態素の分割を呼ぶ前に、安い文字通り・同義語の範囲を文書全体から探す。
    // 以前は、本文やタグの直接の一致がこのループの少し後の欄にあっても、題・
    // 作者・抜粋を結果ごとに分割していた。
    for (field, text) in &fields {
        let text = text.as_ref();
        if text.is_empty() {
            continue;
        }
        for term in &parsed.include {
            let needles = [term.raw.as_str(), term.normalized.as_str()];
            if let Some((byte_idx, byte_len)) = needles
                .iter()
                .filter(|needle| !needle.is_empty())
                .find_map(|needle| find_case_insensitive(text, needle))
            {
                highlights.push(SearchHighlight {
                    field: field.to_string(),
                    text: text.to_string(),
                    segments: highlight_segments(text, byte_idx, byte_len),
                    source_chunk_id: None,
                    match_type: Some(if term.is_phrase { "phrase" } else { "exact" }.to_string()),
                });
                break;
            }
            if let Some((byte_idx, byte_len)) = term
                .synonyms
                .iter()
                .find_map(|synonym| find_case_insensitive(text, synonym))
            {
                highlights.push(SearchHighlight {
                    field: field.to_string(),
                    text: text.to_string(),
                    segments: highlight_segments(text, byte_idx, byte_len),
                    source_chunk_id: None,
                    match_type: Some("synonym".to_string()),
                });
                break;
            }
        }
        if highlights.len() >= 3 {
            break;
        }
    }
    if !highlights.is_empty() {
        return highlights;
    }

    // 文字通りの範囲が無いので、結果は Tantivy のかな・ローマ字の読みの欄から
    // 来たと考えられる。語の解析の費用を払うのはこの場合だけ。
    for (field, text) in &fields {
        let text = text.as_ref();
        if text.is_empty() || *field == "body" {
            continue;
        }
        for term in &parsed.include {
            if let Some((byte_idx, byte_len, _surface)) =
                find_token_match_span(text, &term.variants)
            {
                highlights.push(SearchHighlight {
                    field: field.to_string(),
                    text: text.to_string(),
                    segments: highlight_segments(text, byte_idx, byte_len),
                    source_chunk_id: None,
                    match_type: Some("reading".to_string()),
                });
                break;
            }
        }
        if highlights.len() >= 3 {
            break;
        }
    }
    highlights
}

fn find_case_insensitive(haystack: &str, needle: &str) -> Option<(usize, usize)> {
    if let Some(idx) = haystack.find(needle) {
        return Some((idx, needle.len()));
    }
    let needle = needle.to_lowercase();
    if needle.is_empty() {
        return None;
    }
    // 小文字にすると長さの変わる文字がある。小文字の各バイトから元の文字の位置へ戻す。
    let mut lower = String::with_capacity(haystack.len());
    let mut origins = Vec::with_capacity(haystack.len());
    for (start, ch) in haystack.char_indices() {
        for folded in ch.to_lowercase() {
            lower.push(folded);
        }
        origins.resize(lower.len(), (start, start + ch.len_utf8()));
    }
    let found = lower.find(&needle)?;
    let start = origins[found].0;
    let end = origins[found + needle.len() - 1].1;
    Some((start, end - start))
}

fn highlight_segments(
    text: &str,
    byte_idx: usize,
    needle_len: usize,
) -> Vec<SearchHighlightSegment> {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let center = chars
        .iter()
        .position(|(idx, _)| *idx >= byte_idx)
        .unwrap_or(chars.len());
    let start = center.saturating_sub(40);
    let match_end_byte = byte_idx.saturating_add(needle_len);
    let match_end = chars
        .iter()
        .position(|(idx, _)| *idx >= match_end_byte)
        .unwrap_or(chars.len());
    let end = (match_end + 80).min(chars.len());
    let mut segments = Vec::new();
    if start > 0 {
        segments.push(SearchHighlightSegment {
            text: "...".to_string(),
            matched: false,
        });
    }
    let prefix: String = chars[start..center].iter().map(|(_, c)| *c).collect();
    if !prefix.is_empty() {
        segments.push(SearchHighlightSegment {
            text: prefix,
            matched: false,
        });
    }
    let matched: String = chars[center..match_end.max(center + 1).min(chars.len())]
        .iter()
        .map(|(_, c)| *c)
        .collect();
    if !matched.is_empty() {
        segments.push(SearchHighlightSegment {
            text: matched,
            matched: true,
        });
    }
    let suffix: String = chars[match_end.max(center + 1).min(chars.len())..end]
        .iter()
        .map(|(_, c)| *c)
        .collect();
    if !suffix.is_empty() {
        segments.push(SearchHighlightSegment {
            text: suffix,
            matched: false,
        });
    }
    if end < chars.len() {
        segments.push(SearchHighlightSegment {
            text: "...".to_string(),
            matched: false,
        });
    }
    segments
}

fn fuzzy_close(field_text: &str, term: &str) -> bool {
    if term.chars().count() < 4 {
        return false;
    }
    field_text
        .split_whitespace()
        .any(|word| normalized_levenshtein(word, term) >= 0.78)
}

pub fn normalized_levenshtein(a: &str, b: &str) -> f64 {
    let ac: Vec<char> = a.chars().collect();
    let bc: Vec<char> = b.chars().collect();
    let max_len = ac.len().max(bc.len());
    if max_len == 0 {
        return 1.0;
    }
    let dist = levenshtein_chars(&ac, &bc);
    1.0 - (dist as f64 / max_len as f64)
}

fn levenshtein_chars(a: &[char], b: &[char]) -> usize {
    if a.is_empty() {
        return b.len();
    }
    if b.is_empty() {
        return a.len();
    }

    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut curr = vec![0; b.len() + 1];

    for (i, ca) in a.iter().enumerate() {
        curr[0] = i + 1;
        for (j, cb) in b.iter().enumerate() {
            let cost = if ca == cb { 0 } else { 1 };
            curr[j + 1] = (curr[j] + 1).min(prev[j + 1] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }

    prev[b.len()]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn case_folding_keeps_the_original_positions() {
        let text = "İİ Alice";
        let (start, length) = find_case_insensitive(text, "alice").unwrap();
        assert_eq!(&text[start..start + length], "Alice");
    }
    use serde_json::json;

    #[test]
    fn exclusion_marks_are_read_in_any_width_but_not_around_a_subtitle() {
        for (typed, settled) in [
            ("－催眠", "-催眠"),
            ("海 −空", "海 -空"),
            ("夏 -海辺の話-", "夏 海辺の話"),
            ("夏 －海辺 の話－ -冬", "夏 海辺 の話 -冬"),
            ("-催眠 -海辺-", "-催眠 海辺"),
            ("ラーメン A-B - \"-海 空-\"", "ラーメン A-B - \"-海 空-\""),
        ] {
            assert_eq!(settle_exclusion_marks(typed), settled);
            assert_eq!(settle_exclusion_marks(settled), settled);
        }
    }

    #[test]
    fn names_are_matched_without_the_excluded_words() {
        let query = NameQuery::new("海 －冬");
        assert!(query.matches("海の話", None));
        assert!(!query.matches("海の話", Some("冬に書いた")));
        assert!(!query.matches("山の話", None));
        assert!(NameQuery::new("-冬").matches("海の話", None));
        assert!(NameQuery::new("夏 -冬").matches("夏 -冬", None));
    }

    #[test]
    fn an_excerpt_never_shows_the_markup_it_was_stored_with() {
        let document = SearchDocument {
            title: "題".into(),
            author_name: String::new(),
            tags: String::new(),
            series_title: String::new(),
            excerpt: "前置き<br /><br />硝子の街 &amp; 雨".into(),
            body: String::new(),
        };
        let found = make_match_highlights(&document, &parse_search_query("硝子"));
        let shown: String = found[0].segments.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(shown, "前置き 硝子の街 & 雨");
    }

    #[test]
    fn normalizes_width_case_and_symbols() {
        assert_eq!(normalize_search_text("ＡＢＣ　テスト!!"), "abc てすと");
    }

    #[test]
    fn parses_terms_phrases_and_excludes() {
        let parsed = parse_search_query(r#"alpha "beta gamma" -delta"#);
        assert_eq!(parsed.include.len(), 2);
        assert_eq!(parsed.exclude.len(), 1);
        assert!(parsed.include[1].is_phrase);
        assert_eq!(parsed.exclude[0].normalized, "delta");
    }

    #[test]
    fn extracts_pixiv_and_fanbox_body() {
        assert_eq!(
            extract_search_body(&json!({"text": "pixiv body"}), "pixiv"),
            "pixiv body"
        );
        assert_eq!(
            extract_search_body(
                &json!({"body": {"blocks": [
                    {"type": "header", "text": "見出し"},
                    {"type": "p", "text": "本文"},
                    {"type": "image", "text": "ignore"}
                ]}}),
                "fanbox"
            ),
            "見出し\n\n本文"
        );
        assert_eq!(
            extract_search_body(
                &json!({ "body": { "post": {
                    "id": "1", "title": "投稿", "body": { "text": "包まれた本文" }
                }}}),
                "fanbox"
            ),
            "包まれた本文"
        );
    }

    #[test]
    fn generates_japanese_ngrams() {
        let grams = generate_ngrams_limited("検索能力", 64);
        assert!(grams.contains(&"検索".to_string()));
        assert!(grams.contains(&"検索能".to_string()));
    }
}
