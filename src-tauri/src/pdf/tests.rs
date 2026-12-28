//! 取り出しの試験。材料は [`super::fixture`] が組み立てる。

use super::fixture::*;
use super::*;

#[test]
fn courier_lines_reach_the_measure_we_designed_for() {
    // 試験の前提そのものを確かめる。ここが崩れると、下の試験は
    // 「折り返しを繋いだ」ではなく「たまたま繋がった」になる。
    let full = LEFT + GLYPH * FULL as f32;
    assert_eq!(page_one_lines()[0].text.len(), FULL);
    assert_eq!(page_one_lines()[3].text.len(), FULL);
    assert!(full < 300.0, "紙面に収まっていること");
    assert!(
        LEFT + GLYPH * page_one_lines()[1].text.len() as f32 + GLYPH * 2.0 < full,
        "段落の終わりの行は、許容を超えて右端に届かないこと"
    );
}

#[test]
fn tagged_pdf_keeps_the_authors_paragraphs() {
    let dir = temp_dir();
    let path = write_pdf(&dir, true);
    let text = extract_text(&path, &RecognizedPages::new()).expect("取り出せること");

    assert_eq!(text.method, ExtractMethod::Tagged);
    assert_eq!(text.page_count, 2);
    assert_eq!(
        text.paragraphs,
        vec![
            // 折り返した二行が一つの段落に戻る。欧文なので繋ぎ目に空白が入る。
            "Alpha beta gamma delta epsilon zetaX etatheta".to_string(),
            "SecondPara.".to_string(),
            // ページをまたいだ段落が繋がる。
            "Third paragraph reaches the far edge and continues here.".to_string(),
            "Final line.".to_string(),
        ]
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn page_numbers_stay_out_of_the_body() {
    // 柱とページ番号は `/Artifact` で、印を持たない。**印の外にある文字を
    // 直前の段落へ付けると、ページ番号が本文の末尾に貼り付く。** また、それを
    // 本文の一部として数えると、毎ページで文字数が合わずに幾何経路へ落ちる。
    let dir = temp_dir();
    let path = write_pdf(&dir, true);
    let text = extract_text(&path, &RecognizedPages::new()).expect("取り出せること");

    assert_eq!(
        text.method,
        ExtractMethod::Tagged,
        "ページ番号があっても構造ツリーの経路から落ちないこと"
    );
    for paragraph in &text.paragraphs {
        assert!(
            !paragraph.contains(FOOTER),
            "ページ番号が本文に混ざっている: {paragraph}"
        );
    }
    assert!(
        !text.paragraphs.is_empty()
            && text.paragraphs[2] == "Third paragraph reaches the far edge and continues here.",
        "フッターを本文の最後の行と読み違えると、ページをまたぐ段落が切れる: {:?}",
        text.paragraphs
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn untagged_pdf_falls_back_to_the_line_shape() {
    let dir = temp_dir();
    let path = write_pdf(&dir, false);
    let text = extract_text(&path, &RecognizedPages::new()).expect("取り出せること");

    assert_eq!(text.method, ExtractMethod::Reflowed);
    assert_eq!(
        text.paragraphs,
        vec![
            "Alpha beta gamma delta epsilon zetaX etatheta".to_string(),
            // タグが無いほうは行送りの開きから空行を拾う。タグ付きは空の `/P`
            // が無ければ拾わない。**同じ紙面でも経路によって空行の扱いが違う。**
            String::new(),
            "SecondPara.".to_string(),
            "Third paragraph reaches the far edge and continues here.".to_string(),
            "Final line.".to_string(),
        ]
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_pdf_without_text_is_refused_rather_than_returned_empty() {
    let dir = temp_dir();
    let mut pdf = Pdf::new();
    let catalog = pdf.reserve();
    let pages = pdf.reserve();
    let page = pdf.reserve();
    let content = pdf.stream("");
    pdf.set(
        page,
        &format!(
            "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 300 200] /Contents {content} 0 R >>"
        ),
    );
    pdf.set(
        pages,
        &format!("<< /Type /Pages /Kids [{page} 0 R] /Count 1 >>"),
    );
    pdf.set(catalog, &format!("<< /Type /Catalog /Pages {pages} 0 R >>"));
    let path = write(&dir, "empty.pdf", pdf.finish(catalog));

    let error =
        extract_text(&path, &RecognizedPages::new()).expect_err("文字が無いことを伝えること");
    assert!(error.contains("文字が入っていません"), "{error}");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_file_that_is_not_a_pdf_reports_that_it_cannot_be_opened() {
    let dir = temp_dir();
    let path = write(&dir, "not.pdf", b"this is not a pdf".to_vec());
    let error = extract_text(&path, &RecognizedPages::new()).expect_err("開けないことを伝えること");
    assert!(error.contains("開けません"), "{error}");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn oversized_pdf_is_refused_by_extraction_and_rendering_before_reading_it() {
    let dir = temp_dir();
    let path = dir.join("oversized.pdf");
    std::fs::File::create(&path)
        .unwrap()
        .set_len(super::engine::MAX_PDF_BYTES + 1)
        .unwrap();
    assert!(extract_text(&path, &RecognizedPages::new())
        .unwrap_err()
        .contains("大きすぎ"));
    assert!(render_page(&path, 0, 600).unwrap_err().contains("大きすぎ"));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn extraction_bounds_page_count_and_expanded_text() {
    let dir = temp_dir();
    let mut pdf = Pdf::new();
    let catalog = pdf.reserve();
    let pages = pdf.reserve();
    let mut children = Vec::new();
    for _ in 0..=super::extract::MAX_EXTRACT_PAGES {
        children.push(pdf.add(&format!(
            "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 300 200] >>"
        )));
    }
    let kids = children
        .iter()
        .map(|page| format!("{page} 0 R"))
        .collect::<Vec<_>>()
        .join(" ");
    pdf.set(
        pages,
        &format!(
            "<< /Type /Pages /Kids [{kids}] /Count {} >>",
            children.len()
        ),
    );
    pdf.set(catalog, &format!("<< /Type /Catalog /Pages {pages} 0 R >>"));
    let path = write(&dir, "many-pages.pdf", pdf.finish(catalog));
    assert!(extract_text(&path, &RecognizedPages::new())
        .unwrap_err()
        .contains("ページ数が多すぎ"));

    let mut pdf = Pdf::new();
    let catalog = pdf.reserve();
    let pages = pdf.reserve();
    let page = pdf.reserve();
    let font = pdf.add("<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>");
    // Pdfium は1つのテキストオブジェクトの文字数を 32,767 までにする。その
    // 無関係な解析器の上限ではなくページの予算を試すため、オブジェクトを分ける。
    let text = "x".repeat(30_000);
    let content = pdf.stream(
        &(0..=super::extract::MAX_PAGE_CHARS / text.len())
            .map(|index| format!("BT /F1 12 Tf 20 {} Td ({text}) Tj ET\n", 20 + index * 20))
            .collect::<String>(),
    );
    pdf.set(page, &format!("<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 {font} 0 R >> >> /Contents {content} 0 R >>"));
    pdf.set(
        pages,
        &format!("<< /Type /Pages /Kids [{page} 0 R] /Count 1 >>"),
    );
    pdf.set(catalog, &format!("<< /Type /Catalog /Pages {pages} 0 R >>"));
    let path = write(&dir, "expanded-text.pdf", pdf.finish(catalog));
    let error = extract_text(&path, &RecognizedPages::new())
        .expect_err("expanded page text must be bounded");
    assert!(error.contains("文字数が取り込み上限"), "{error}");
    let _ = std::fs::remove_dir_all(dir);
}

/// 文字も図も無い、同じ大きさの紙。描いたものを比べる相手に使う。
fn blank_pdf(dir: &std::path::Path) -> std::path::PathBuf {
    let mut pdf = Pdf::new();
    let catalog = pdf.reserve();
    let pages = pdf.reserve();
    let page = pdf.reserve();
    let content = pdf.stream("");
    pdf.set(
        page,
        &format!(
            "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 300 200] /Contents {content} 0 R >>"
        ),
    );
    pdf.set(
        pages,
        &format!("<< /Type /Pages /Kids [{page} 0 R] /Count 1 >>"),
    );
    pdf.set(catalog, &format!("<< /Type /Catalog /Pages {pages} 0 R >>"));
    write(dir, "blank.pdf", pdf.finish(catalog))
}

#[test]
fn a_page_is_drawn_at_the_asked_width_with_the_papers_proportions() {
    let dir = temp_dir();
    let path = write_pdf(&dir, true);
    let drawn = render_page(&path, 0, 600).expect("描けること");

    assert_eq!(drawn.page_count, 2);
    assert_eq!(drawn.width, 600);
    // 紙は 300×200。縦横の比を保つ。
    assert_eq!(drawn.height, 400);
    assert_eq!(&drawn.webp[..4], b"RIFF", "WebP として書き出されていること");
    assert_eq!(&drawn.webp[8..12], b"WEBP");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn what_is_printed_on_the_page_reaches_the_image() {
    // 白いままの紙を返していないことを、復号器を持たずに確かめる。同じ大きさ・
    // 同じ設定で、文字のある紙は無地の紙より必ず大きく符号化される。
    let dir = temp_dir();
    let printed = render_page(&write_pdf(&dir, true), 0, 600).expect("描けること");
    let blank = render_page(&blank_pdf(&dir), 0, 600).expect("描けること");

    assert_eq!(printed.height, blank.height);
    assert!(
        printed.webp.len() > blank.webp.len() * 2,
        "文字が紙に載っていない: 印刷あり {} バイト、無地 {} バイト",
        printed.webp.len(),
        blank.webp.len()
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn an_absurd_width_is_brought_back_into_range_and_a_missing_page_is_refused() {
    let dir = temp_dir();
    let path = write_pdf(&dir, true);
    // 画面の幅ではなく拡大率から来る要求があるので、上下とも丸める。
    assert_eq!(render_page(&path, 0, 1).expect("描けること").width, 320);
    assert_eq!(
        render_page(&path, 0, 100_000).expect("描けること").width,
        2400
    );

    let error = render_page(&path, 9, 600).expect_err("無いページを断ること");
    assert!(error.contains("全 2 ページ"), "{error}");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn wrapped_lines_join_without_a_space_in_japanese() {
    // 日本語は語を空白で分けない。欧文と同じ規則で繋ぐと、本文に無い空白が入る。
    assert!(!super::layout::needs_space(Some('端'), Some('の')));
    assert!(super::layout::needs_space(Some('e'), Some('a')));
    assert!(!super::layout::needs_space(Some('。'), Some('あ')));
    assert!(!super::layout::needs_space(Some('e'), Some('。')));
}

#[test]
fn one_character_per_line_is_reported_instead_of_returned_as_prose() {
    // 縦書きをこの経路に通すと一字ずつが別の段落になる。文字は一つも落ちないので、
    // 欠落の検査では気づけない。
    let scrambled: Vec<String> = "縦書きの本文である".chars().map(String::from).collect();
    assert!(super::layout::looks_scrambled(&scrambled));

    let prose: Vec<String> = (0..10)
        .map(|_| "ふつうの段落である。".to_string())
        .collect();
    assert!(!super::layout::looks_scrambled(&prose));
}

/// 縦書きは一字ずつ置かれるので、列を組み、右から左へ読む。列の下端まで届いた段落は、
/// 次の列にもページをまたいだ先にも続く。ページ番号は本文に入れない。
#[test]
fn vertical_columns_are_read_from_right_to_left() {
    let dir = temp_dir();
    let path = write_vertical_pdf(
        &dir,
        &[
            &["Abcdefghijk,", "lmn.", "Opq.", "Rstuvwxyzab,"],
            &["cdefg.", "Hijklmnopqr,", "st."],
            &["Uvwxyzabcde,", "fgh."],
        ],
    );
    let text = extract_text(&path, &RecognizedPages::new()).unwrap();
    assert_eq!(text.method, ExtractMethod::Reflowed);
    assert_eq!(
        text.paragraphs,
        [
            "Abcdefghijk,lmn.",
            "Opq.",
            "Rstuvwxyzab,cdefg.",
            "Hijklmnopqr,st.",
            "Uvwxyzabcde,fgh.",
        ]
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// 文字の層が無いページは、読み取った行から組む。読み取る前は、本文が無いとは言わない。
#[test]
fn a_scanned_page_uses_the_recognized_lines() {
    let dir = temp_dir();
    let path = write_scanned_pdf(&dir);
    assert!(needs_recognition(&std::fs::read(&path).unwrap()).unwrap());
    let error = extract_text(&path, &RecognizedPages::new()).unwrap_err();
    assert!(error.contains("読み取れていません"), "{error}");

    let line = |text: &str, left: f32, top: f32| RecognizedLine {
        text: text.into(),
        left,
        right: left + 10.0,
        bottom: top - 10.0 * text.chars().count() as f32,
        top,
        vertical: true,
    };
    let page = |lines| RecognizedPage {
        lines,
        broken: false,
    };
    let mut pages = RecognizedPages::from([(
        0,
        page(vec![
            line("短い段落。", 230.0, 190.0),
            line("右端の列は下まで届いて", 270.0, 190.0),
            line("次の列へ続く。", 250.0, 190.0),
        ]),
    )]);
    let text = extract_text(&path, &pages).unwrap();
    assert_eq!(
        text.paragraphs,
        ["右端の列は下まで届いて次の列へ続く。", "短い段落。"]
    );
    assert_eq!((text.recognized_pages, text.unread_pages), (1, 1));

    // 絵だけのページは、読み終えていれば「読めていない」と言わない。壊れたページは言う。
    pages.insert(1, RecognizedPage::default());
    assert_eq!(extract_text(&path, &pages).unwrap().unread_pages, 0);
    pages.insert(
        1,
        RecognizedPage {
            broken: true,
            ..Default::default()
        },
    );
    assert_eq!(extract_text(&path, &pages).unwrap().unread_pages, 1);
}

/// 日本語の文字認識が入っている Windows では、実際に絵から読む。
#[test]
fn a_scanned_page_is_read_where_recognition_is_installed() {
    let dir = temp_dir();
    let path = write_scanned_pdf(&dir);
    let pages = recognize(&std::fs::read(&path).unwrap());
    if !can_recognize() {
        return;
    }
    let text = extract_text(&path, &pages.unwrap()).unwrap();
    assert_eq!(text.method, ExtractMethod::Recognized);
    assert!(
        text.paragraphs.concat().contains("paragraph"),
        "{:?}",
        text.paragraphs
    );
    // 文字の層がある PDF は、読み取りに回さない。
    let layered = std::fs::read(write_pdf(&dir, true)).unwrap();
    assert!(recognize(&layered).unwrap().is_empty());
}
