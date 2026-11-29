//! 保存された作品のデータから、読む画面の HTML とページを組み立てる。
//! デスクトップと携帯が同じものを使い、どちらで読んでもページの切れ目が変わらないようにする。

use serde::{Deserialize, Serialize};

pub mod blocks;
pub mod document;
pub mod fanbox_id;
pub mod fanbox_post;
pub mod image_reference;
pub mod mobile;
pub mod pages;
pub mod parser;

/// 添付ファイルの本文の前に置く、注意書きのブロックの種類。
pub const NOTICE_BLOCK_TYPE: &str = "piep_attachment_notice";

/// 読書・編集・書き出しなどで使うアセットの情報。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetEntry {
    /// 一覧の中で添付を指す 1 始まりの番号。
    pub id: i64,
    pub work_id: i64,
    pub asset_type: String,
    pub filename: String,
    pub local_path: String,
    pub original_url: Option<String>,
    pub mime_type: Option<String>,
    pub file_size_bytes: i64,
}

/// A block in the local editor document.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkBlock {
    pub id: i64,
    pub edit_revision_id: i64,
    pub order: i64,
    pub block_type: String,
    pub text: Option<String>,
    pub asset_id: Option<i64>,
    pub attrs_json: Option<String>,
}

#[cfg(test)]
mod filename_tests {
    use piep_storage::filename::sanitize_filename;

    #[test]
    fn filename_escapes_reserved_device_names() {
        for stem in ["CON", "prn", "Aux", "nUl", "com¹", "LPT²", "COM³"]
            .into_iter()
            .map(str::to_string)
            .chain((1..=9).flat_map(|n| [format!("COM{n}"), format!("lpt{n}")]))
        {
            for suffix in ["", ".txt", " .tar.gz"] {
                let name = format!("{stem}{suffix}");
                assert_eq!(sanitize_filename(&name), format!("_{name}"));
            }
        }
        for name in ["COM0.txt", "LPT10", "CONSOLE.txt", "資料.pdf", "test..jpg"] {
            let expected = if name == "test..jpg" {
                "test__jpg"
            } else {
                name
            };
            assert_eq!(sanitize_filename(name), expected);
        }
    }

    #[test]
    fn filename_strips_terminal_dots_and_spaces() {
        assert_eq!(sanitize_filename("  資料.txt . . "), "資料.txt");
    }

    #[test]
    fn filename_replaces_control_characters() {
        let controls: String = (0..=0x1f).chain([0x7f]).map(char::from).collect();
        assert_eq!(sanitize_filename(&controls), "_".repeat(33));
        assert_eq!(sanitize_filename("a\u{0000}b\u{007f}.txt"), "a_b_.txt");
    }

    #[test]
    fn filename_handles_empty_or_invalid_input() {
        for name in ["", "   ", ".", "..", " . . "] {
            assert_eq!(sanitize_filename(name), "asset_file");
        }
        assert_eq!(sanitize_filename(r#"<>:"/\|?*"#), "_________");
    }

    #[test]
    fn filename_limits_utf8_length_without_losing_attachment_identity() {
        let at_limit = "a".repeat(255);
        assert_eq!(sanitize_filename(&at_limit), at_limit);
        let title = "添📎".repeat(100);
        let first = sanitize_filename(&format!("{title}_first.pdf"));
        let second = sanitize_filename(&format!("{title}_second.pdf"));
        assert!(first.len() <= 255);
        assert!(second.len() <= 255);
        assert!(first.ends_with(".pdf"));
        assert!(second.ends_with(".pdf"));
        assert_ne!(first, second);
        assert_eq!(sanitize_filename(&first), first);
    }
}
