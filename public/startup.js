// 最初の描画の前に配色を決める。Mantine も同じことをするが React が動き出してからなので、
// 読み込み中の画面には間に合わない。
(function () {
  var stored = null;
  try {
    stored = window.localStorage.getItem("mantine-color-scheme-value");
  } catch (_error) {
    // ストレージが使えないことがある。その場合も OS の設定から正しい色になる。
  }
  var dark = stored === "dark"
    || (stored !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.setAttribute("data-mantine-color-scheme", dark ? "dark" : "light");
})();
