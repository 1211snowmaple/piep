use crate::Fingerprint;

const MAX_COMPONENT_BYTES: usize = 255;

/// 禁止文字と制御文字を置き換え、末尾の点と空白、Windows の予約名を避ける。
/// 代替名は呼び出し側が固定の安全な名前を渡す。長さは用途に合わせて呼び出し側で制限する。
pub fn clean_filename_component(name: &str, fallback: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned
        .trim_start()
        .trim_end_matches(|c: char| c == '.' || c.is_whitespace());
    if cleaned.is_empty() {
        return fallback.to_owned();
    }

    // 最初の点より前で判定するので、複数の拡張子が付いていても予約名を避けられる。
    let stem = cleaned
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ');
    let stem = stem.to_ascii_uppercase();
    let device = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|number| {
            matches!(
                number,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        });
    if device {
        format!("_{cleaned}")
    } else {
        cleaned.to_owned()
    }
}

/// 資産名を Windows と Android で使える一つのファイル名にする。
pub fn sanitize_filename(name: &str) -> String {
    let cleaned = clean_filename_component(name, "asset_file").replace("..", "__");
    if cleaned.len() <= MAX_COMPONENT_BYTES {
        return cleaned;
    }

    // 長い添付名でも切り詰めた部分に含まれる識別子で区別し、通常の拡張子を残す。
    let extension = cleaned
        .rfind('.')
        .filter(|&dot| dot > 0 && cleaned.len() - dot <= 32)
        .map_or("", |dot| &cleaned[dot..]);
    let digest = Fingerprint::of(cleaned.as_bytes());
    let suffix = format!("_{digest}{extension}");
    let end = cleaned.floor_char_boundary(MAX_COMPONENT_BYTES - suffix.len());
    format!("{}{suffix}", &cleaned[..end])
}
