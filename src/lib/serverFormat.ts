/** サーバーの画面で使う書き方。デスクトップ版と管理画面で同じにする。 */
export function isNewer(candidate: string | null | undefined, current: string): boolean {
  if (!candidate) return false;
  const parts = (text: string) => text.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parts(candidate), parts(current)];
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) > (b[index] ?? 0);
  }
  return false;
}

/** `03:00-06:00` を「3:00〜6:00」にする。 */
export function windowLabel(window: string): string {
  const [start, end] = window.split("-");
  const short = (time: string | undefined) => (time ?? "").trim().replace(/^0(\d:)/, "$1");
  return `${short(start)}〜${short(end)}`;
}
