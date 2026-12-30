import { useMemo } from "react";

/**
 * 組み立てた本文を、画面から分けたフレームに表示する。
 *
 * スタイルシートへのパスは完成した本の中でだけ使えるため、
 * プレビューではスタイルを本文に埋め込む。
 */
export function PreviewFrame({ html, css, label, className = "template-studio__frame", inert }: { html: string; css: string; label: string; className?: string; inert?: boolean }) {
  const source = useMemo(() => {
    const withoutLink = html.replace(/<link[^>]*rel="stylesheet"[^>]*\/>/g, "");
    return withoutLink.replace("</head>", () => `<style>${css}</style></head>`);
  }, [css, html]);
  return <iframe className={className} title={`${label}のプレビュー`} sandbox="" srcDoc={source} tabIndex={inert ? -1 : undefined} />;
}
