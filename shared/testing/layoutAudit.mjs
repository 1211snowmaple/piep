// 今出ている画面の崩れを数える。ブラウザーの中で動かす一つの関数で、外の変数を使わない。
//
// 携帯（android/tools/layout-audit.mjs が仮想端末の WebView へ送る）と、デスクトップ・管理画面・携帯の
// ブラウザーの試験（e2e/window-shapes.spec.ts）が、同じ物差しで見る。
//   OUT-X       画面の横からはみ出した要素（横に送る列の中は除く）
//   CLIP        はみ出しを隠す親に、ボタンや印が切られている
//   TEXT-CUT    ボタンの字が収まらず切れている（… で省く作りのものは除く）
//   SQUEEZED    字の列が細すぎて、数字ずつ縦に並んでいる
//   OVERLAP     押せる物どうしが重なっている
//   INTO-SAFE   ボタンや字が、端末の下の操作領域（ジェスチャーの線・3 ボタン）に入り込んでいる
//   OVER-NAV    浮かぶボタンが下メニューに重なっている
//   COVERED     字が別の要素の下に隠れている（高さが足りずにはみ出した中身など）
/** @returns {{ width: number, height: number, found: string[] }} */
export function layoutAudit() {
  const W = innerWidth, H = innerHeight;
  const found = [];
  const name = (el) => {
    const cls = typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
    const label = el.getAttribute("aria-label") || (el.textContent || "").trim().slice(0, 18);
    return `${el.tagName.toLowerCase()}${cls}${label ? ` "${label}"` : ""}`;
  };
  const shown = (el) => {
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) return false;
    // 閉じた折りたたみ（details）の中身は、大きさを持っていても描かれない。
    if (!el.checkVisibility()) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const scrollsX = (el) => { const s = getComputedStyle(el); return (s.overflowX === "auto" || s.overflowX === "scroll") && el.scrollWidth > el.clientWidth + 1; };
  const scrollsY = (el) => { const s = getComputedStyle(el); return (s.overflowY === "auto" || s.overflowY === "scroll") && el.scrollHeight > el.clientHeight + 1; };
  const within = (el, test) => { for (let p = el.parentElement; p; p = p.parentElement) if (test(p)) return true; return false; };
  // 画面の外へ退けてある面（閉じた引き出しなど）は、中身ごと数えない。
  const away = [...document.querySelectorAll("body *")].filter((el) => {
    if (getComputedStyle(el).position !== "fixed") return false;
    const r = el.getBoundingClientRect();
    return r.right <= 1 || r.left >= W - 1 || r.bottom <= 1 || r.top >= H - 1;
  });
  const all = [...document.querySelectorAll("body *")].filter((el) => shown(el) && !el.closest("[inert],[aria-hidden=true],.visually-hidden,.mantine-VisuallyHidden-root") && !(el instanceof SVGElement && el.tagName !== "svg") && !away.some((panel) => panel.contains(el)));
  const controls = all.filter((el) => el.matches("button,a,input,select,[role=button],[role=slider],svg"));
  const spills = (el) => { const r = el.getBoundingClientRect(); return r.right > W + 1 || r.left < -1; };
  for (const el of all) {
    const r = el.getBoundingClientRect();
    // 親がもうはみ出しているなら、その親だけを報告する。
    if (spills(el) && !(el.parentElement && spills(el.parentElement)) && !within(el, scrollsX)) found.push(`OUT-X ${name(el)} l=${r.left | 0} r=${r.right | 0} W=${W}`);
  }
  // 入り切る行まで見せて、続きを隠す作りの列。
  const measured = ".dashboard-tags,.work-card__status,.work-card__facts";
  for (const el of controls.filter((item) => !item.closest(measured))) {
    const r = el.getBoundingClientRect();
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.overflowX === "visible" && s.overflowY === "visible") continue;
      const pr = p.getBoundingClientRect();
      const sideways = r.right > pr.right + 1 || r.left < pr.left - 1;
      if (scrollsX(p) || scrollsY(p)) { if (sideways && s.overflowX !== "auto" && s.overflowX !== "scroll") found.push(`CLIP ${name(el)} in ${name(p)}`); break; }
      if (sideways || r.bottom > pr.bottom + 1 || r.top < pr.top - 1) { found.push(`CLIP ${name(el)} in ${name(p)}`); break; }
    }
  }
  for (const el of all.filter((e) => e.matches("button,a"))) {
    const s = getComputedStyle(el);
    const ellipsis = s.textOverflow === "ellipsis" || el.querySelector("*") && [...el.querySelectorAll("*")].some((child) => getComputedStyle(child).textOverflow === "ellipsis");
    // 中の飾りや余白でなく、字そのものがはみ出しているときだけ。
    const text = document.createRange(); text.selectNodeContents(el);
    if (text.getBoundingClientRect().right <= el.getBoundingClientRect().right + 1) continue;
    if (!ellipsis && el.scrollWidth > el.clientWidth + 1 && s.overflowX !== "visible") found.push(`TEXT-CUT ${name(el)} ${el.scrollWidth}>${el.clientWidth}`);
  }
  // 一行に数字しか入らない細い列。… で省く物と、縦書きの本文は数えない。
  for (const el of all) {
    if (![...el.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim().length > 5)) continue;
    const s = getComputedStyle(el);
    const size = parseFloat(s.fontSize);
    if (s.writingMode !== "horizontal-tb" || s.whiteSpace.startsWith("nowrap") || s.position === "absolute") continue;
    const r = el.getBoundingClientRect();
    if (r.width < size * 4 && r.height > size * 3.5) found.push(`SQUEEZED ${name(el)} ${r.width | 0}x${r.height | 0}`);
  }
  // 押せる物どうしの重なり。入れ子（カードの中のボタン）と、上に浮かせた面は意図した重なり。
  const pressable = all.filter((el) => el.matches("button,input,select,[role=button],[role=tab],[role=combobox]") && getComputedStyle(el).pointerEvents !== "none");
  const layered = (el) => { for (let p = el; p && p !== document.body; p = p.parentElement) { const v = getComputedStyle(p).position; if (v === "absolute" || v === "fixed" || v === "sticky") return true; } return false; };
  // 送る領域の外へ流れて見えていない所は、重なりに数えない。
  const visiblePart = (el) => {
    let { left, top, right, bottom } = el.getBoundingClientRect();
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.overflowX === "visible" && s.overflowY === "visible") continue;
      const pr = p.getBoundingClientRect();
      left = Math.max(left, pr.left); top = Math.max(top, pr.top); right = Math.min(right, pr.right); bottom = Math.min(bottom, pr.bottom);
    }
    return { left, top, right, bottom };
  };
  const flat = pressable.filter((el) => !layered(el)).map((el) => ({ el, r: visiblePart(el) })).filter(({ r }) => r.bottom > Math.max(r.top, 0) && r.top < H && r.right > r.left);
  for (let i = 0; i < flat.length; i += 1) for (let j = i + 1; j < flat.length; j += 1) {
    const a = flat[i], b = flat[j];
    if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
    const x = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left), y = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
    if (x > 3 && y > 3) found.push(`OVERLAP ${name(a.el)} × ${name(b.el)}`);
  }
  const inset = parseFloat(document.documentElement.style.getPropertyValue("--piep-android-bottom-inset")) || 0;
  if (inset > 0) {
    for (const el of all.filter((e) => e.matches("button,a,input,[role=slider],span,small,strong,svg,p,h1,h2,h3") && !e.matches("[class*=scrim]"))) {
      const r = el.getBoundingClientRect();
      if (r.bottom > H - inset + 1 && r.top < H && !within(el, scrollsY)) found.push(`INTO-SAFE ${name(el)} bottom=${r.bottom | 0} limit=${(H - inset) | 0}`);
    }
  }
  // 字が別の要素の下に隠れていないか。真ん中の点を一番上で描いているのが、その字の要素かどうかで見る。
  // スクロールして見出しやメニューの下へ流れた行と、意図して重ねる浮かぶ面は数えない。
  const floating = ".search-suggestions,.scroll-top,.app-toast,.reader-rail,.reader-toolbar,.reader-panel,.reader-toasts,.mobile-header,.bottom-nav,.mobile-sidebar-scrim,.sidebar.mobile-open,[role=dialog],.reader-sheet-layer,.filter-layer,.selection-bar,[class*='-overlay'],[role=menu],.mantine-Menu-dropdown,.mantine-Popover-dropdown,.mantine-Combobox-dropdown,.mantine-Notifications-root";
  // 絵のない透明な面（カード全体を押せるようにする覆いや、隠した入力欄）は、字を隠していない。
  const seeThrough = (el) => {
    const s = getComputedStyle(el);
    return Number(s.opacity) < 0.1 || el.matches("input[type=checkbox],input[type=radio]") || (el.tagName !== "svg" && !el.closest("svg") && !el.textContent.trim() && s.backgroundImage === "none" && /, 0\)$|^transparent$/.test(s.backgroundColor));
  };
  // 字を持つ面でも、その点に字も地も無ければ下が見える（題を押せる範囲だけ広げた透明な覆い）。
  const blankAt = (el, x, y) => {
    const s = getComputedStyle(el);
    if (el.closest("svg") || s.backgroundImage !== "none" || !/, 0\)$|^transparent$/.test(s.backgroundColor)) return false;
    const text = document.createRange(); text.selectNodeContents(el);
    return ![...text.getClientRects()].some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
  };
  const pinned = (el) => { for (let p = el; p && p !== document.body; p = p.parentElement) { const v = getComputedStyle(p).position; if (v === "sticky" || v === "fixed") return true; } return false; };
  const leaves = all.filter((el) => [...el.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim()));
  for (const el of leaves) {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x > W || y > H) continue;
    let clipped = false;
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.overflowX === "visible" && s.overflowY === "visible") continue;
      const pr = p.getBoundingClientRect();
      if (x < pr.left + 1 || x > pr.right - 1 || y < pr.top + 1 || y > pr.bottom - 1) { clipped = true; break; }
    }
    if (clipped) continue;
    const hit = document.elementFromPoint(x, y);
    if (!hit || el.contains(hit) || hit.contains(el)) continue;
    if (seeThrough(hit) || blankAt(hit, x, y) || (hit.closest(floating) && !el.closest(floating)) || (pinned(hit) && !pinned(el))) continue;
    found.push(`COVERED ${name(el)} under ${name(hit.closest("svg")?.parentElement ?? hit)}`);
  }
  const nav = document.querySelector(".bottom-nav");
  if (nav && shown(nav) && !nav.closest("[inert]")) {
    const n = nav.getBoundingClientRect();
    const floating = all.filter((e) => getComputedStyle(e).position === "fixed" || e.matches(".scroll-top"));
    for (const f of floating) {
      const r = f.getBoundingClientRect();
      const fullScreen = r.width >= W - 1 && r.height >= H - 1;
      if (!fullScreen && !f.contains(nav) && r.bottom > n.top + 1 && r.top < n.bottom && r.right > n.left + 1 && r.left < n.right - 1) found.push(`OVER-NAV ${name(f)} bottom=${r.bottom | 0} navTop=${n.top | 0}`);
    }
  }
  return { width: W, height: H, found: [...new Set(found)] };
}
