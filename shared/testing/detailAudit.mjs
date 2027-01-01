// 崩れてはいないが、雑に見える所を数える。ブラウザーの中で動かす一つの関数で、外の変数を使わない。
// layoutAudit（はみ出し・切れ・重なり）と一緒に、同じ画面で呼ぶ。
//   ORPHAN      折り返した最後の行に、一字か二字だけが残っている
//   SPLIT       数と単位・カタカナの語・英数字の途中で折れている、句読点や閉じ括弧で行が始まっている
//   TWO-LINE    ボタンやタブの字が二行になっている
//   ICON-OFF    ボタンの中の印が、真ん中からずれている
//   ICON-TEXT   印と横の字の、高さの真ん中が合っていない
//   TEXT-OFF    ボタンの字が、上下の真ん中からずれている
//   GREY-BOX    灰色の地に枠を付けた札、または灰色の塊になった押せないボタン（05-frontend.md の「押しボタンの形」）
/** @returns {string[]} */
export function detailAudit() {
  const found = [];
  const name = (el) => {
    const cls = typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/).filter((part) => !/^(m_|mantine-focus|css-)/.test(part)).slice(0, 2).join(".") : "";
    return `${el.tagName.toLowerCase()}${cls} "${(el.getAttribute("aria-label") || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 34)}"`;
  };
  const shown = (el) => {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || el.closest("[inert],.visually-hidden,.mantine-VisuallyHidden-root")) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.right > 0 && r.left < innerWidth && r.bottom > 0;
  };
  // 本文・題・概要・名前は行の端まで詰める決まりなので、折り返しに口を出さない。
  const prose = ".reader-paper,[class*=reader-content],[class*=editor-block],[class*=preview],.epub-target,.entity-head h1,.work-detail h1,.detail h1,.detail h2,.entity-hero h1,.work-hero h1,[class*=title],[class*=excerpt],[class*=__name],[class*=-name],[class*=description]:not(.setting-row__description,.settings-group__description,[class*=mantine-]),.work-cover,.recent-title,.recent-facts,.detail-neighbors,[class*=author],[class*=person],.job-next,.job-title,.entity-card,.selection-list,.diff-text,.revision-text,pre,code,textarea,.online-document,.reader-page,.reader-content,.mantine-TypographyStylesProvider-root,[data-prose]";
  /** 要素の中の字を、行ごとに分ける。飛び越えた要素（別の塊）の字は含めない。 */
  const lines = (el) => {
    const out = [];
    const walk = (node) => {
      if (node.nodeType === 3) {
        for (let i = 0; i < node.length; i += 1) {
          const range = document.createRange(); range.setStart(node, i); range.setEnd(node, i + 1);
          const r = [...range.getClientRects()].at(-1);
          if (/\s/.test(node.data[i])) { if (out.length) out.at(-1).text += " "; continue; }
          if (!r || !r.width || r.height < 2) continue;
          const last = out.at(-1);
          if (last && r.top < last.bottom - Math.min(r.height, last.bottom - last.top) / 2) { last.text += node.data[i]; last.top = Math.min(last.top, r.top); last.bottom = Math.max(last.bottom, r.bottom); last.right = Math.max(last.right, r.right); }
          else out.push({ text: node.data[i], top: r.top, bottom: r.bottom, left: r.left, right: r.right });
        }
      } else if (node.nodeType === 1 && !["SVG", "SCRIPT", "STYLE"].includes(node.tagName.toUpperCase()) && (node === el || /^inline$|^contents$/.test(getComputedStyle(node).display))) node.childNodes.forEach(walk);
    };
    walk(el);
    return out.filter((line) => line.text.trim());
  };
  const all = [...document.querySelectorAll("body *")].filter((el) => !(el instanceof SVGElement && el.tagName !== "svg") && shown(el));
  const own = (el) => [...el.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim());

  // 字を直に持つ要素と、そこから行内の要素をさかのぼった塊。折り返しは塊ごとに起きる。
  const block = (el) => { while (el.parentElement && getComputedStyle(el).display === "inline") el = el.parentElement; return el; };
  for (const el of new Set(all.filter((item) => own(item) && !item.closest(prose) && !item.closest("svg")).map(block))) {
    const style = getComputedStyle(el);
    if (style.writingMode !== "horizontal-tb") continue;
    const rows = lines(el);
    if (/^[A-Za-z]:\\|:\/\//.test(el.textContent.trim())) continue;
    if (rows.length < 2 || rows[0].bottom - rows[0].top < 6) continue;
    const clamp = Number(style.webkitLineClamp) || Infinity;
    const seen = rows.slice(0, clamp);
    const last = seen.at(-1).text.trim();
    if (seen.length > 1 && rows.length <= clamp && [...last].length <= 2 && !/^[一-龠]{2}$/.test(last) && el.textContent.trim().length > 6) found.push(`ORPHAN ${name(el)} …「${last}」`);
    for (let i = 0; i + 1 < seen.length; i += 1) {
      const a = seen[i].text.trimEnd().at(-1), b = seen[i + 1].text.trimStart()[0];
      const spaced = /\s$/.test(seen[i].text) || /^\s/.test(seen[i + 1].text);
      const word = (one, two) => one.test(a) && two.test(b) && !spaced;
      if (word(/[0-9０-９]/, /[0-9作品件話字版回日時分秒人台枚月年%]/) || word(/[A-Za-z]/, /[A-Za-z]/) || word(/[ァ-ヴー]/, /[ァ-ヴー]/) || /[、。，．）」』】！？ー]/.test(b)) found.push(`SPLIT ${name(el)} 「${seen[i].text.trim().slice(-6)}｜${seen[i + 1].text.trim().slice(0, 6)}」`);
    }
    if (el.closest("button,[role=tab],[role=button],label.mantine-SegmentedControl-label") && el.textContent.trim().length <= 12 && !el.closest("[class*=card],[class*=candidate],[class*=neighbor]")) found.push(`TWO-LINE ${name(el)}`);
  }

  const parts = (color) => { const [r = 0, g = 0, b = 0, a = 1] = (color.match(/[\d.]+/g) ?? []).map(Number); return { a, grey: a > 0.05 && Math.max(r, g, b) - Math.min(r, g, b) < 20, top: Math.max(r, g, b) }; };
  const surface = (el) => { for (let node = el.parentElement; node; node = node.parentElement) { const back = parts(getComputedStyle(node).backgroundColor); if (back.a > 0.9) return back; } return { a: 1, grey: true, top: 255 }; };
  for (const el of all) {
    // 札の集まり（タグ・見え方の切り替え）と一覧の行は、地の色で見分ける物なので数えない。
    if (!el.matches("button.mantine-Button-root,a.mantine-Button-root,button.mantine-ActionIcon-root,.secondary-button,.quiet-button,.icon-button") || el.matches(":hover,:active")) continue;
    const style = getComputedStyle(el), back = parts(style.backgroundColor);
    if (document.documentElement.dataset.mantineColorScheme !== "dark" && back.grey && back.top < 246 && surface(el).top > back.top + 4) found.push(`GREY-BOX ${name(el)} ${style.backgroundColor}`);
  }

  for (const icon of all) {
    if (icon.tagName !== "svg") continue;
    const box = icon.getBoundingClientRect();
    if (box.width > 34 || box.height > 34 || box.width < 8) continue;
    const middle = box.top + box.height / 2, centre = box.left + box.width / 2;
    const button = icon.closest("button,a,[role=button]");
    if (button && !lines2(button)) {
      const r = button.getBoundingClientRect();
      if (r.width <= 60 && r.height <= 60 && button.querySelectorAll("svg").length === 1 && (Math.abs(centre - r.left - r.width / 2) > 1 || Math.abs(middle - r.top - r.height / 2) > 1)) found.push(`ICON-OFF ${name(button)} dx=${(centre - r.left - r.width / 2).toFixed(1)} dy=${(middle - r.top - r.height / 2).toFixed(1)}`);
    }
    // 印のすぐ隣（同じ行の兄弟）の字。何行もある字は、一行目に合わせてあればよい。
    let cell = icon;
    while (cell.parentElement && cell.parentElement.children.length === 1 && !own(cell.parentElement)) cell = cell.parentElement;
    const row = cell.parentElement;
    if (!row || !/flex|grid/.test(getComputedStyle(row).display) || getComputedStyle(row).flexDirection.startsWith("column")) continue;
    let beside = null;
    for (const node of row.childNodes) {
      if (node === cell || (node.nodeType === 1 && (!shown(node) || node.matches("svg") || /absolute|fixed/.test(getComputedStyle(node).position)))) continue;
      const rects = textRects(node);
      if (!node.textContent.trim() || !rects.length || rects[0].top > box.bottom) continue;
      const top = Math.min(...rects.map((r) => r.top)), bottom = Math.max(...rects.map((r) => r.bottom));
      const gap = Math.min(Math.abs(rects[0].left - box.right), Math.abs(box.left - rects.at(-1).right));
      if (bottom > box.top && gap < 24 && (rects[0].left >= box.right - 2 || rects.at(-1).right <= box.left + 2) && (!beside || gap < beside.gap)) beside = { gap, top, bottom, middle: node.nodeType === 1 ? node.getBoundingClientRect().top + node.getBoundingClientRect().height / 2 : (top + bottom) / 2, first: rects.filter((r) => r.top < top + 6) };
    }
    if (!beside) continue;
    const first = beside.first.map((r) => (r.top + r.bottom) / 2).reduce((a, b) => Math.max(a, b), -Infinity);
    const off = Math.min(Math.abs(middle - (beside.top + beside.bottom) / 2), Math.abs(middle - first), Math.abs(middle - beside.middle), Math.abs(middle - row.getBoundingClientRect().top - row.getBoundingClientRect().height / 2));
    if (off > 1.6) found.push(`ICON-TEXT ${name(row)} ${(middle - first).toFixed(1)}`);
  }

  for (const el of all) {
    if (!el.matches("button,[role=tab]") || el.closest("[class*=card],[class*=row],nav")) continue;
    const r = el.getBoundingClientRect();
    if (r.height > 56) continue;
    const range = document.createRange(); range.selectNodeContents(el);
    const rects = [...range.getClientRects()].filter((x) => x.width > 1 && x.height > 8 && x.height < r.height + 6);
    const text = rects.length && el.textContent.trim() ? { top: Math.min(...rects.map((x) => x.top)), bottom: Math.max(...rects.map((x) => x.bottom)) } : null;
    if (text && Math.abs((text.top + text.bottom) / 2 - (r.top + r.bottom) / 2) > 1.6) found.push(`TEXT-OFF ${name(el)} ${((text.top + text.bottom) / 2 - (r.top + r.bottom) / 2).toFixed(1)}`);
  }
  return [...new Set(found)];

  /** 字だけの四角。範囲で取ると中の箱も混ざるので、字の節ごとに集める。 */
  function textRects(node) {
    const out = [];
    const walk = (item) => {
      if (item.nodeType === 1) { if (item.tagName !== "svg") item.childNodes.forEach(walk); return; }
      if (item.nodeType !== 3 || !item.textContent.trim()) return;
      const range = document.createRange(); range.selectNodeContents(item);
      out.push(...[...range.getClientRects()].filter((r) => r.width > 1 && r.height > 6));
    };
    walk(node);
    return out;
  }
  function lines2(el) { return [...el.querySelectorAll("*"), el].some((node) => own(node) && !node.closest("svg") && node.checkVisibility() && !node.closest(".visually-hidden,.mantine-VisuallyHidden-root")); }
}
