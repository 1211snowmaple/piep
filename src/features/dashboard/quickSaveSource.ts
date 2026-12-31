type QuickSaveSource = "pixiv" | "fanbox";

export function quickSaveSource(value: string): QuickSaveSource | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const host = url.hostname.toLowerCase();
    if (host === "pixiv.net" || host.endsWith(".pixiv.net")) return "pixiv";
    if (host === "fanbox.cc" || host.endsWith(".fanbox.cc")) return "fanbox";
    return null;
  } catch {
    return null;
  }
}
