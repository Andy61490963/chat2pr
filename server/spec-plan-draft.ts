import { z } from "zod";
import type { DraftStep, PlanItem } from "../shared/spec-plan.js";
import { AppError, classifyRisk, redact } from "./policy.js";

const prose = z.string().trim().min(1).max(2000).transform(redact);
export const stepKey = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).refine(key => !["__proto__", "constructor", "prototype"].includes(key), "請使用其他步驟識別");
const proposal = z.strictObject({
  key: stepKey,
  title: prose,
  summary: prose,
  reason: prose,
  batch: z.number().int().min(1).max(20),
  itemIds: z.array(z.string()).min(1),
  covers: z.array(z.string()),
  risks: z.array(prose),
});
const result = z.strictObject({ steps: z.array(proposal).min(1).max(20) });
const unique = (values: string[]) => [...new Set(values)].sort();
const invalid = (why: string) =>
  new AppError(422, "規劃結果" + why + "，請重新規劃。");

export function checkBatches(steps: Pick<DraftStep, "batch">[]) {
  let last = 0,
    count = 0;
  for (const { batch } of steps) {
    if (batch !== last) {
      if (batch !== last + 1)
        throw invalid("的批次須由一開始連續排列，請調整步驟順序或批次");
      last = batch;
      count = 0;
    }
    if (++count > 5) throw new AppError(422, "規劃結果每批最多五步，請將多出的步驟移入下一批。");
  }
}

export function readDraft(
  raw: unknown,
  items: PlanItem[],
  prior: Record<string, string[]> = {},
) {
  if (typeof raw !== "string" || Buffer.byteLength(raw) > 64 * 1024)
    throw invalid("超過大小上限或缺少正文");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid("格式不完整");
  }
  const checked = result.safeParse(parsed);
  if (!checked.success) throw invalid("格式不符，請確認最多二十步且欄位完整");
  const { steps } = checked.data;
  if (new Set(steps.map((s) => s.key)).size !== steps.length)
    throw invalid("有重複的步驟識別");
  checkBatches(steps);
  const byId = new Map(items.map((i) => [i.id, i]));
  const risksByItem = Object.fromEntries(
    items.map((item) => [
      item.id,
      unique([...item.risks, ...(Object.hasOwn(prior,item.id) ? prior[item.id] : [])]),
    ]),
  );
  const validated = steps.map((step) => {
    const selected = unique(step.itemIds).map((id) => {
      const item = byId.get(id);
      if (!item) throw invalid("引用了不存在的來源項目");
      return item;
    });
    const allowed = new Set(
      selected.flatMap((i) => i.acceptance.map((a) => a.id)),
    );
    if (step.covers.some((id) => !allowed.has(id)))
      throw invalid("引用了其他項目的驗收條件");
    const risk = classifyRisk(
      [step.title, step.summary, step.reason].join("\n"),
      [],
    );
    for (const item of selected)
      risksByItem[item.id] = unique([
        ...risksByItem[item.id],
        ...step.risks,
        ...(risk ? [risk] : []),
      ]);
    return {
      ...step,
      itemIds: selected.map((i) => i.id),
      covers: unique(step.covers),
      sourceIds: unique(selected.flatMap((i) => i.sourceIds)),
    };
  });
  return {
    hasModelRisk: steps.some(step => step.risks.length > 0),
    risksByItem,
    steps: validated.map((step) => ({
      ...step,
      risks: unique(step.itemIds.flatMap((id) => risksByItem[id])),
    })),
  };
}

export function coverage(
  items: PlanItem[],
  steps: DraftStep[],
  exclusions: Record<string, string>,
) {
  const assigned = new Set(steps.flatMap((s) => s.itemIds));
  const covered = new Set(steps.flatMap((s) => s.covers));
  return items.filter(i => assigned.has(i.id) || !Object.hasOwn(exclusions, i.id) || !exclusions[i.id].trim()).flatMap((i) => [
    ...(!assigned.has(i.id)
      ? ["未安排項目：" + i.title]
      : []),
    ...i.acceptance
      .filter((a) => !covered.has(a.id))
      .map((a) => "未對應驗收：" + a.text),
    ...i.missing,
  ]);
}
