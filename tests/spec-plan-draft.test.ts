import { expect, it } from "vitest";
import { readDraft, coverage } from "../server/spec-plan-draft.js";
import { specifications } from "./fixtures/spec-plans.js";

function item(id: string) {
  return {
    id,
    title: id,
    summary: id,
    acceptance: [{ id: id + "/1", text: "驗收" + id }],
    sourceIds: ["文件" + id],
    risks: ["保留人工提示" + id],
    missing: [],
  };
}
function proposal(ids: string[], key = "step1", batch = 1) {
  return {
    key,
    title: "整理規格",
    summary: "調整報表",
    reason: "依排程順序",
    batch,
    itemIds: ids,
    covers: ids.map((id) => id + "/1"),
    risks: [],
  };
}

it("合併二十四個來源為一步仍完整保留其條件、證據與風險", () => {
  const items = Array.from({ length: 24 }, (_, i) => item("項" + i));
  const { steps } = readDraft(
    JSON.stringify({ steps: [proposal(items.map((i) => i.id))] }),
    items,
  );
  expect(steps[0].sourceIds).toEqual(items.map((i) => i.sourceIds[0]).sort());
  expect(steps[0].risks).toEqual(items.map((i) => i.risks[0]).sort());
  expect(coverage(items, steps, {})).toEqual([]);
});

it("列出模型遺漏的項目、條件與來源缺口，排除後仍在步驟中的項目照常列缺口", () => {
  const items = [item("甲"), { ...item("乙"), missing: ["待補欄位"] }];
  const { steps } = readDraft(
    JSON.stringify({ steps: [proposal(["甲"])] }),
    items,
  );
  expect(coverage(items, steps, {})).toEqual(
    expect.arrayContaining([
      "未安排項目：乙",
      "未對應驗收：驗收乙",
      "待補欄位",
    ]),
  );
  expect(coverage(items, steps, { 乙: "另案處理" })).toEqual([]);
  expect(coverage(items, [{ ...steps[0], itemIds:["甲","乙"] }], { 乙:"另案處理" })).toEqual(["未對應驗收：驗收乙","待補欄位"]);
});

it.each([
  "截斷",
  "多餘文字",
  "過大",
  "越權",
  "外項驗收",
  "重複鍵",
  "超過二十步",
  "同批六步",
])("完整拒收%s的輸出並隱藏原文", (kind) => {
  const step = proposal(["甲"]);
  const valid = JSON.stringify({ steps: [step] });
  const raw =
    kind === "截斷"
      ? valid.slice(0, -1)
      : kind === "多餘文字"
        ? valid + "指令"
        : kind === "過大"
          ? valid + " ".repeat(100000)
          : JSON.stringify({
              steps:
                kind === "越權"
                  ? [{ ...step, approve: true }]
                  : kind === "外項驗收"
                    ? [{ ...step, covers: ["乙/1"] }]
                    : kind === "重複鍵"
                      ? [step, step]
                      : Array.from(
                          { length: kind === "同批六步" ? 6 : 21 },
                          (_, i) => ({
                            ...step,
                            key: "s" + i,
                            batch:
                              kind === "同批六步" ? 1 : Math.floor(i / 5) + 1,
                          }),
                        ),
            });
  expect(() => readDraft(raw, [item("甲"), item("乙")])).toThrow(/規劃結果/);
});

it.each(specifications)(
  "$name 的步驟只採用各自的來源，保留排序依據、缺口與既有風險",
  (spec) => {
    const items = spec.items.map((id) => ({
      ...item(id),
      missing:
        spec === specifications[2] && id === "確認日期格式"
          ? [specifications[2].missing]
          : [],
    }));
    const raw = JSON.stringify({
      steps: items.map((i, n) => ({
        ...proposal([i.id], "s" + n),
        reason: spec.reason,
      })),
    });
    const { steps } = readDraft(raw, items, { [items[0].id]: ["前版風險"] });
    expect(steps.map((s) => s.itemIds)).toEqual(items.map((i) => [i.id]));
    expect(steps.map((s) => s.sourceIds)).toEqual(
      items.map((i) => i.sourceIds),
    );
    expect(steps.every((s) => s.reason === spec.reason)).toBe(true);
    expect(steps[0].risks).toContain("前版風險");
    expect(coverage(items, steps, {})).toEqual(items.flatMap((i) => i.missing));
  },
);

it("非末批可只安排一步且批次必須連續", () => {
  const items=[item("甲"),item("乙")];
  const parse=(batch:number)=>readDraft(JSON.stringify({steps:[proposal(["甲"]),proposal(["乙"],"two",batch)]}),items);
  expect(parse(2).steps.map(s=>s.batch)).toEqual([1,2]);
  expect(()=>parse(3)).toThrow(/調整步驟順序或批次/);
  const six = Array.from({length: 6}, (_, i) => proposal(["甲"], "s" + i));
  expect(() => readDraft(JSON.stringify({steps: six}), items)).toThrow(/將多出的步驟移入下一批/);
});

it.each(["__proto__", "constructor", "prototype"])("拒絕保留名稱 %s 作為步驟識別", key => {
  expect(()=>readDraft(JSON.stringify({steps:[proposal(["甲"],key)]}),[item("甲")])).toThrow();
});
it("只有步驟理由提到敏感功能時，固定風險仍只歸到該步採用的項目",()=>{
  const {steps}=readDraft(JSON.stringify({steps:[{...proposal(["甲"]),reason:"調整登入認證"},proposal(["乙"],"second")]}),[item("甲"),item("乙")]);
  expect(steps[0].risks).toContain("涉及敏感功能，必須人工審核");
  expect(steps[1].risks).not.toContain("涉及敏感功能，必須人工審核");
});