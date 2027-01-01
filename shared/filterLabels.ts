/** 絞り込みの条件の名前。選ぶときも、効いている条件を見せるときも、同じ名前で呼ぶ。 */
export const REVISION_LABEL = {
  revised: "改稿あり",
  pending_revision: "未保存の改稿あり",
  saved_revisions: "保存済みの改稿あり",
  first_version: "保存済みの改稿なし",
} as const;

export const EDIT_LABEL = { edited: "編集版あり", unedited: "編集版なし" } as const;
