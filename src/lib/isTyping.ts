/** 文字を入れている途中か。画面の鍵の割り当てより、入力を先にする。 */
export function isTyping(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  return Boolean(element) && (element!.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element!.tagName));
}
