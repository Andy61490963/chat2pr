import type { Task } from "./types.js";

/** 一般補充無法解決的等待原因；和 server/schema.sql 的檢查一致。 */
export const reviewHoldKinds = ["mode", "source", "branch", "attachment"] as const;
export type ReviewHold = (typeof reviewHoldKinds)[number];
/** 原因與開始未解決的需求版本。空物件是已知沒有原因；null 是升級前留下的「不知道」。 */
export type ReviewHolds = Partial<Record<ReviewHold, number>>;

/**
 * 每次升版都從這裡算出新版尚未解決的原因：舊原因一律保留，只移除 resolved 指定的那一項。
 * 「不知道」加上任何原因仍是「不知道」，否則解決新原因後會被當成沒有原因。
 */
export function nextReviewHolds(
  previous: ReviewHolds | null | undefined,
  version: number,
  raised: Partial<Record<ReviewHold, boolean | number>>,
  resolved?: ReviewHold,
): ReviewHolds | null {
  if (!previous) return null;
  const next: ReviewHolds = {};
  for (const hold of reviewHoldKinds) {
    const since =
      (hold === resolved ? undefined : previous[hold]) ??
      (raised[hold] ? version : undefined);
    if (since !== undefined) next[hold] = since;
  }
  return next;
}

/** 已知沒有未解決的原因；「不知道」不算。 */
export const reviewHoldsClear = (holds: ReviewHolds | null | undefined) =>
  !!holds && !reviewHoldKinds.some((hold) => holds[hold] !== undefined);

/** 本版有自動繼續許可。升級前的許可可能漏掉先前的原因，所以「不知道」時不採用。 */
export const hasContinuePermit = (
  task: Pick<Task, "version" | "auto_continue_version" | "review_holds">,
) => !!task.review_holds && task.auto_continue_version === task.version;
