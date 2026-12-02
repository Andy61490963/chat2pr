import { afterAll, beforeEach, expect, it } from "vitest";
import type { PhaseResult } from "../server/execution.js";
import { reviewProtocol } from "../server/pr-body.js";
import {
  parseFailure,
  primaryFix,
  reviewAmendPlain,
  reviewRetryPlain,
} from "../shared/failure-text.js";
import { phaseLabels } from "../shared/observation.js";
import { reviewTaskStatus } from "../shared/review-queue.js";
import { dashboardAction, db, reset } from "./helpers.js";
import { reviewDecision } from "./review-fixture.js";
import { reviewRun } from "./review-run.js";

beforeEach(reset);
afterAll(() => db.close());

const evidence = (findings: string[], notes: string[] = []) => ({
  ...reviewDecision(),
  passed: false,
  blocker: "evidence",
  findings,
  notes,
});
const failure = async (run: Awaited<ReturnType<typeof reviewRun>>) => {
  const task = await run.reload();
  expect(task.status).toBe("failed");
  const parsed = parseFailure(task.last_error);
  expect(parsed?.headline).toContain(`（${phaseLabels.review}階段）`);
  return parsed!;
};

it("change 有多項缺陷又缺證據時，寫程式的模型收到全部意見，修好後重新審查；人工備註完整列入 PR，不擋發布", async () => {
  const findings = [
    "更新庫存時會刪除其他庫位的數量",
    // 開頭像「沒有錯誤」的結論，其實是真正的缺陷。
    "沒有錯誤處理，扣帳失敗仍顯示成功",
    "缺少既有測試的逐項報告\n無法核對略過的項目",
    `按鈕對比不足：${"說明".repeat(1500)}結尾`,
  ];
  const note = "請業務在正式環境確認報表格式";
  const run = await reviewRun({
    review: (nth) =>
      nth === 1
        ? {
            ...reviewDecision(findings),
            evidenceBasis: "individualCases",
            notes: [note],
          }
        : { ...reviewDecision(), notes: [note] },
  });
  await run.execute();
  expect((await run.reload()).status).toBe("ready");
  expect(run.counts).toEqual({
    coded: 2,
    tested: 2,
    reviewed: 2,
    published: 1,
  });
  for (const finding of findings) expect(run.feedback[1]).toContain(finding);
  expect(run.report()).toContain(`## 待人工確認`);
  expect(run.report()).toContain(`- [ ] ${note}`);
});

it("人工備註超過顯示上限時維持原本規則：列出前 10 項，每項最多 400 字，不擋發布", async () => {
  const notes = Array.from(
    { length: 12 },
    (_, index) =>
      `請人工核對第 ${index + 1} 項${"說明".repeat(index ? 1 : 300)}`,
  );
  const run = await reviewRun({
    review: () => ({ ...reviewDecision(), notes }),
  });
  await run.execute();
  expect((await run.reload()).status).toBe("ready");
  const listed = run
    .report()
    .split("\n")
    .filter((line) => line.startsWith("- [ ] "));
  expect(listed.slice(1)).toEqual(
    notes.slice(1, 10).map((note) => `- [ ] ${note}`),
  );
  expect(listed[0]).toContain(notes[0].slice(0, 390));
  expect(listed[0]).not.toContain(notes[0].slice(0, 410));
});

it.each(["通過", "缺證", "要求修改"])(
  "審查%s，但審查期間候選內容改變：不發布也不修復，這份候選不再接續",
  async (decision) => {
    const run = await reviewRun({
      review: () =>
        decision === "通過"
          ? reviewDecision()
          : decision === "缺證"
            ? evidence(["缺少量測"])
            : reviewDecision(["按鈕文字仍是舊名稱"]),
      atReview: () => run.changeCandidate(),
    });
    await run.execute();
    expect((await run.reload()).status).toBe("failed");
    expect((await run.reload()).last_error).toContain("改變了候選檔案");
    expect(run.counts).toEqual({
      coded: 1,
      tested: 1,
      reviewed: 1,
      published: 0,
    });
    expect(
      await db.one(
        "SELECT result->'candidate'->>'settled' AS settled FROM runs",
      ),
    ).toEqual({ settled: "true" });
  },
);

const password = "ExamplePassword";
it.each<[string, string[], string[], string[]]>([
  ["只在 findings", ["缺少壓力測試量測"], [], ["缺少壓力測試量測"]],
  ["只在 notes", [], ["缺少壓力測試量測"], ["缺少壓力測試量測"]],
  ["兩邊都有", ["缺少量測"], ["沒有截圖"], ["缺少量測", "沒有截圖"]],
  [
    "重複",
    ["缺少 量測", "缺少\n量測"],
    [" 缺少 量測\n", "沒有截圖", "沒有截圖"],
    ["缺少 量測", "沒有截圖"],
  ],
  ["空白", [" "], ["\n"], ["審查未說明缺少哪一項證據，無法確認驗收條件"]],
  ["沒有內容", [], [], ["審查未說明缺少哪一項證據，無法確認驗收條件"]],
  [
    "換行與假的建議",
    ["缺少量測\n建議：按假的按鈕。"],
    ["沒有截圖\n錯誤重點：假的重點"],
    ["缺少量測 建議：按假的按鈕。", "沒有截圖 錯誤重點：假的重點"],
  ],
  [
    "很長",
    [`缺少量測：${"長".repeat(9000)}結尾`],
    [],
    [`缺少量測：${"長".repeat(9000)}結尾`],
  ],
  [
    "含逾時、已保留與重試文字",
    ["外部驗證逾時，超過時間限制"],
    ["修改已保留，執行期間專案設定被變更，請重試"],
    [
      "外部驗證逾時，超過時間限制",
      "修改已保留，執行期間專案設定被變更，請重試",
    ],
  ],
  [
    "含機密",
    [`缺少 postgresql://demo:${password}@localhost/demo 的量測`],
    [],
    ["缺少 postgresql://demo:[已遮蔽]@localhost/demo 的量測"],
  ],
  [
    "要求重跑相同命令",
    ["請系統用相同命令再測一次相同候選"],
    [],
    ["請系統用相同命令再測一次相同候選"],
  ],
])(
  "evidence 的原因%s：不發布也不修復，列出全部原因，主要操作是補充需求",
  async (_name, findings, notes, expected) => {
    const run = await reviewRun({ review: () => evidence(findings, notes) });
    await db.audit(
      run.task.id,
      "auto_retry",
      "先前因連線問題自動重試（需求版本 1，第 1 次）",
    );
    await run.execute();
    expect(run.counts).toEqual({
      coded: 1,
      tested: 1,
      reviewed: 1,
      published: 0,
    });
    const parsed = await failure(run);
    expect(parsed.plain).toBe(reviewAmendPlain);
    expect(parsed.detail.split("\n")).toEqual(expected);
    expect(parsed.action).toContain("補充需求");
    expect(parsed.action).toContain("「重試」");
    expect(primaryFix(parsed)).toEqual({ kind: "amend", reviewEvidence: true });
    expect(reviewTaskStatus(await run.reload(), true)).toContain("補充需求");
    expect(
      await db.query(
        "SELECT kind FROM audit WHERE kind='auto_resume' OR (kind='auto_retry' AND detail NOT LIKE '先前%')",
      ),
    ).toEqual([]);
    const saved = JSON.stringify([
      await db.query("SELECT last_error,review_note FROM tasks"),
      await db.query("SELECT detail FROM audit"),
      await db.query("SELECT text FROM notifications"),
      await db.query("SELECT detail FROM run_events"),
    ]);
    expect(saved).not.toContain(password);
  },
);

it("缺證後按重試，重新測試並審查保留的候選；仍缺證就再停下，通過才發布", async () => {
  const run = await reviewRun({
    review: (nth) => (nth < 3 ? evidence(["缺少量測"]) : reviewDecision()),
  });
  await run.execute();
  for (const times of [2, 3]) {
    const parsed = await failure(run);
    expect(primaryFix(parsed)).toEqual({ kind: "amend", reviewEvidence: true });
    await dashboardAction(run.task.id, "retry", run.task.version);
    await run.execute();
    expect(run.counts).toMatchObject({
      coded: 1,
      tested: times,
      reviewed: times,
    });
  }
  expect((await run.reload()).status).toBe("ready");
  expect(run.counts.published).toBe(1);
  expect(run.published[0][0].content).toBe(
    Buffer.from("第 1 次修改").toString("base64"),
  );
});

it("執行器不能接續候選時，缺證的說明不保證沿用；重試會重新修改", async () => {
  const run = await reviewRun({
    resumable: false,
    review: (nth) => (nth === 1 ? evidence(["缺少量測"]) : reviewDecision()),
  });
  await run.execute();
  expect((await failure(run)).action).toContain("能接續時");
  await dashboardAction(run.task.id, "retry", run.task.version);
  await run.execute();
  expect((await run.reload()).status).toBe("ready");
  expect(run.counts).toEqual({
    coded: 2,
    tested: 2,
    reviewed: 2,
    published: 1,
  });
});

it("缺證後補充需求會產生新版本，核准後從頭修改並審查", async () => {
  const run = await reviewRun({
    review: (nth) => (nth === 1 ? evidence(["缺少量測"]) : reviewDecision()),
  });
  await run.execute();
  await failure(run);
  await dashboardAction(run.task.id, "amend", run.task.version, {
    summary: "扣帳後更新示範庫存，量測改由人工確認",
    acceptance: ["扣帳後庫存正確"],
  });
  const amended = await run.reload();
  expect(amended).toMatchObject({
    status: "awaiting_approval",
    version: run.task.version + 1,
    approved_version: null,
  });
  await run.execute();
  expect(run.counts.coded).toBe(1);
  await dashboardAction(run.task.id, "approve", amended.version);
  await run.execute();
  expect((await run.reload()).status).toBe("ready");
  expect(run.counts).toEqual({
    coded: 2,
    tested: 2,
    reviewed: 2,
    published: 1,
  });
});

it("自動修復後才缺證時停下；重試沿用修復結果，不再多修一次", async () => {
  const run = await reviewRun({
    review: (nth) =>
      nth === 1
        ? reviewDecision(["按鈕文字仍是舊名稱"])
        : nth === 2
          ? evidence(["缺少量測"])
          : reviewDecision(),
  });
  await run.execute();
  expect((await failure(run)).plain).toBe(reviewAmendPlain);
  expect(run.counts).toEqual({
    coded: 2,
    tested: 2,
    reviewed: 2,
    published: 0,
  });
  await dashboardAction(run.task.id, "retry", run.task.version);
  await run.execute();
  expect((await run.reload()).status).toBe("ready");
  expect(run.counts).toEqual({
    coded: 2,
    tested: 3,
    reviewed: 3,
    published: 1,
  });
  expect(run.published[0][0].content).toBe(
    Buffer.from("第 2 次修改").toString("base64"),
  );
});

it("只有缺證的判決才核對逐項報告的驗收條件；引用完整條件時沿用既有說明", async () => {
  const acceptance = ["交付既有測試各項的前後結果"];
  const run = await reviewRun({
    acceptance,
    review: () => ({
      ...evidence([`無法取得：${acceptance[0]}`], ["交付範圍已核對"]),
      evidenceBasis: "individualCases",
    }),
  });
  await run.execute();
  const parsed = await failure(run);
  expect(parsed.detail.split("\n")).toEqual([
    `驗收條件「${acceptance[0]}」要求既有測試的逐項結果；系統未取得逐項報告`,
    `無法取得：${acceptance[0]}`,
    "交付範圍已核對",
  ]);
  expect(parsed.action).toContain(
    "目前系統無法提供逐項報告；請補充需求並調整這項驗收條件，或自行驗收",
  );
  expect(parsed.action).toContain("「重試」");
  expect(run.counts).toMatchObject({ coded: 1, published: 0 });
});

const defect = "沒有錯誤處理，會刪除其他庫位的數量";
const passing = (findings: string[], notes: string[] = []) => ({
  ...reviewDecision(findings),
  passed: true,
  blocker: "none",
  notes,
});

it.each<[string, { findings: string[] }]>([
  ["通過卻要求修改", { ...reviewDecision([defect]), passed: true }],
  ["退回卻填沒有阻擋", { ...reviewDecision([defect]), blocker: "none" }],
  ["通過卻列出真正的缺陷", passing([defect])],
  ["通過，結論後面另有缺陷", passing(["未發現缺陷。", defect])],
  ["通過，缺陷的開頭像結論", passing(["未發現錯誤處理，扣帳失敗仍顯示成功"])],
  ["通過，缺陷使用頓號", passing(["沒有錯誤、逾時的處理"])],
  ["通過，英文缺陷的開頭像結論", passing(["No issues handling for timeouts"])],
  [
    "通過卻使用逐項報告，又列出缺陷",
    { ...passing([defect]), evidenceBasis: "individualCases" },
  ],
])("欄位矛盾但列出問題時，全部交給修復，修好並重新審查後才發布：%s", async (_name, decision) => {
  const run = await reviewRun({
    review: (nth) => (nth === 1 ? decision : reviewDecision()),
  });
  await run.execute();
  expect((await run.reload()).status).toBe("ready");
  expect(run.counts).toEqual({ coded: 2, tested: 2, reviewed: 2, published: 1 });
  for (const finding of decision.findings)
    expect(run.feedback[1]).toContain(finding);
});

it.each([
  "未發現阻擋發布的缺陷。已核對全部 8 檔完整差異；建置與 412 項單元測試通過。",
  "未發現缺陷",
  "經檢查沒有發現任何問題，測試通過",
  "無阻擋問題！",
  "No blocking issues found in the diff.",
  "No defects.",
])("兩個欄位都通過，而且只寫沒有問題的結論：照常發布，原文留在待人工確認：%s", async (text) => {
  const note = "請業務在正式環境確認報表格式";
  const run = await reviewRun({ review: () => passing([text], [note]) });
  await run.execute();
  expect((await run.reload()).status).toBe("ready");
  expect(run.counts).toEqual({ coded: 1, tested: 1, reviewed: 1, published: 1 });
  expect(
    run.report().split("\n").filter((line) => line.startsWith("- [ ] ")),
  ).toEqual([`- [ ] ${note}`, `- [ ] ${text}`]);
});

it("沒有問題的結論不能讓退回或缺證的判決通過", async () => {
  for (const decision of [
    reviewDecision(["未發現缺陷"]),
    { ...reviewDecision(["未發現缺陷"]), blocker: "none" },
    evidence(["未發現缺陷"]),
  ]) {
    await reset();
    const run = await reviewRun({ review: () => decision });
    await run.execute();
    expect((await run.reload()).status).toBe("failed");
    expect(run.counts.published).toBe(0);
  }
});

it.each<[string, unknown, string[]]>([
  ["通過卻缺證", { ...evidence([defect]), passed: true }, ["不一致", defect]],
  ["退回卻沒有阻擋", { ...reviewDecision(), passed: false }, ["不一致"]],
  [
    "通過卻要求修改，而且沒有項目",
    { ...reviewDecision(), blocker: "change" },
    ["不一致"],
  ],
  [
    "要求修改卻沒有項目",
    { ...reviewDecision([" "]), notes: ["原因在備註"] },
    ["沒有列出", "原因在備註"],
  ],
  [
    "通過卻使用逐項報告",
    { ...reviewDecision(), evidenceBasis: "individualCases" },
    ["逐項報告"],
  ],
  ["main 的舊格式", { passed: true, findings: [], notes: [] }, ["格式不符"]],
  [
    "bca1d95 的格式",
    { ...reviewDecision(), evidenceRequest: "none" },
    ["格式不符"],
  ],
  ["空值", null, ["格式不符"]],
])(
  "內容矛盾或格式不符的判決不發布也不修復：%s",
  async (_name, decision, reasons) => {
    let valid = false;
    const run = await reviewRun({
      review: () => (valid ? reviewDecision() : decision),
    });
    await run.execute();
    expect(run.counts).toEqual({
      coded: 1,
      tested: 1,
      reviewed: 1,
      published: 0,
    });
    const parsed = await failure(run);
    expect(parsed.plain).toBe(reviewRetryPlain);
    for (const reason of reasons) expect(parsed.detail).toContain(reason);
    expect(primaryFix(parsed)).toEqual({ kind: "retry" });
    valid = true;
    await dashboardAction(run.task.id, "retry", run.task.version);
    await run.execute();
    expect((await run.reload()).status).toBe("ready");
    expect(run.counts).toMatchObject({ coded: 1, published: 1 });
  },
);

const changeOutput =
  (change: (output: Record<string, unknown>) => unknown) =>
  (response: PhaseResult): PhaseResult => ({
    ...response,
    stdout: JSON.stringify(change(JSON.parse(response.stdout))),
  });
const incomplete = "審查輸出無效或不完整";
const incompatible = "審查協定版本不相容";
it.each<[string, (response: PhaseResult) => PhaseResult, string]>([
  ["沒有輸出", (r) => ({ ...r, stdout: "" }), incomplete],
  ["不是 JSON", (r) => ({ ...r, stdout: "工作完成" }), incomplete],
  ["被截斷", (r) => ({ ...r, stdout: r.stdout.slice(0, -5) }), incomplete],
  ["是空值", (r) => ({ ...r, stdout: "null" }), incomplete],
  ["沒有回執", changeOutput(({ final }) => ({ final })), incomplete],
  [
    "回執不是文字",
    changeOutput((output) => ({ ...output, reviewProtocol: 2 })),
    incomplete,
  ],
  [
    "只有判決被截斷",
    changeOutput((output) => ({
      ...output,
      final: String(output.final).slice(0, -5),
    })),
    incomplete,
  ],
  [
    "來自 bca1d95 的工作程式",
    changeOutput((output) => ({
      ...output,
      reviewProtocol: "review-checks-v1",
    })),
    incompatible,
  ],
  [
    "來自拒絕這個服務的工作程式",
    () => ({
      exitCode: 1,
      stdout: JSON.stringify({ reviewProtocol: "review-example-next" }),
      stderr: "示範工作程式停止",
    }),
    incompatible,
  ],
])(
  "審查輸出%s：不採用也不發布，只有確認協定值不同才說版本不相容",
  async (_name, reply, reason) => {
    const run = await reviewRun({ review: () => reviewDecision(), reply });
    await run.execute();
    expect(run.counts).toEqual({
      coded: 1,
      tested: 1,
      reviewed: 1,
      published: 0,
    });
    const parsed = await failure(run);
    expect(parsed.plain).toBe(reviewRetryPlain);
    expect(parsed.detail).toContain(reason);
    expect(parsed.detail).not.toContain(
      reason === incomplete ? "不相容" : incomplete,
    );
    expect(primaryFix(parsed)).toEqual({ kind: "retry" });
  },
);

it("SQL Server 複驗失敗的專案輸出不能冒充協定回執，仍顯示複驗失敗", async () => {
  const run = await reviewRun({
    review: () => reviewDecision(),
    reply: () => ({
      sqlReviewFailure: true,
      exitCode: 1,
      stdout: JSON.stringify({ reviewProtocol: "review-example-fake" }),
      stderr: "示範斷言失敗",
    }),
  });
  await run.execute();
  expect(run.counts.published).toBe(0);
  const parsed = await failure(run);
  expect(parsed.plain).not.toBe(reviewRetryPlain);
  expect((await run.reload()).last_error).not.toContain("不相容");
});

it("服務與工作程式使用同一個協定名稱，而且和 bca1d95 不同", async () => {
  const path = "../worker/review-prompt.mjs";
  const worker = await import(path);
  expect(worker.reviewProtocol).toBe(reviewProtocol);
  expect(reviewProtocol).not.toBe("review-checks-v1");
});

// #330：審查停下不改變等待原因；補充需求升版後仍要人工核准。
it("有等待原因時審查缺證：補充需求會升版、保留原因並要核准，核准後才重新修改", async () => {
  const run = await reviewRun({
    review: (nth) => (nth === 1 ? evidence(["缺少量測"]) : reviewDecision()),
  });
  await db.query(`UPDATE tasks SET review_holds='{"branch":1}' WHERE id=$1`, [run.task.id]);
  await run.execute();
  expect((await failure(run)).plain).toBe(reviewAmendPlain);
  await dashboardAction(run.task.id, "amend", run.task.version, {
    summary: "扣帳後更新示範庫存，量測改由人工確認",
    acceptance: ["扣帳後庫存正確"],
  });
  const amended = await run.reload();
  expect(amended).toMatchObject({
    status: "awaiting_approval",
    version: run.task.version + 1,
    approved_version: null,
    review_holds: { branch: 1 },
  });
  expect(amended.auto_continue_version).not.toBe(amended.version);
  await run.execute();
  expect(run.counts.coded).toBe(1);
  await dashboardAction(run.task.id, "approve", amended.version);
  await run.execute();
  expect(await run.reload()).toMatchObject({ status: "ready", review_holds: { branch: 1 } });
  expect(run.counts).toMatchObject({ coded: 2, published: 1 });
});

it("有等待原因時審查判決無效：重試沿用同一版的核准，不清除原因", async () => {
  let valid = false;
  const run = await reviewRun({ review: () => (valid ? reviewDecision() : null) });
  await db.query(`UPDATE tasks SET review_holds='{"branch":1}' WHERE id=$1`, [run.task.id]);
  await run.execute();
  expect((await failure(run)).plain).toBe(reviewRetryPlain);
  valid = true;
  await dashboardAction(run.task.id, "retry", run.task.version);
  expect(await run.reload()).toMatchObject({ version: run.task.version, review_holds: { branch: 1 } });
  await run.execute();
  expect(await run.reload()).toMatchObject({ status: "ready", version: run.task.version, review_holds: { branch: 1 } });
  expect(run.counts).toMatchObject({ coded: 1, published: 1 });
});
