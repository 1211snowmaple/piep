/** 記録の種類。絞り込みと表で同じ言葉にする。 */
export const RECORD_KINDS = [
  { value: "library", label: "同期" },
  { value: "updates", label: "自動保存" },
  { value: "update", label: "更新" },
  { value: "login", label: "ログイン" },
  { value: "device", label: "端末" },
  { value: "system", label: "サーバー" },
];

export function recordKind(kind: string): string {
  return RECORD_KINDS.find((item) => item.value === kind)?.label ?? kind;
}
