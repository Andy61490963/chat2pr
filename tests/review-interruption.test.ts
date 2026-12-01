import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { Budget } from "../server/budget.js";
import { recoverInterrupted } from "../server/jobs.js";
import { Line } from "../server/line.js";
import { AppError } from "../server/policy.js";
import { subscriptionGateName } from "../server/subscription-gate.js";
import { dashboardAction, db, reset } from "./helpers.js";
import { reviewDecision } from "./review-fixture.js";
import { reviewRun } from "./review-run.js";

beforeEach(reset);
afterEach(() => vi.restoreAllMocks());
afterAll(() => db.close());

const interruptions = [
  "系統暫停",
  "額度用完",
  "審查逾時",
  "連線中斷",
  "審查非零退出",
  "執行器重啟",
  "服務重啟",
] as const;
type Interruption = (typeof interruptions)[number];
const cases = ["沒有中斷", ...interruptions] as const;

/** 第一次審查中斷，依這種中斷的正式流程恢復；decisions 是恢復後各次審查的判決。 */
async function interrupted(kind: (typeof cases)[number], decisions: unknown[]) {
  const run = await reviewRun({
    review: (nth) =>
      decisions[kind === "沒有中斷" ? nth - 1 : nth - 2] ?? reviewDecision(),
    atReview: async (nth) => {
      if (nth !== 1) return;
      const disconnect = () =>
        new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
      if (kind === "系統暫停") {
        await db.query(
          "UPDATE settings SET value=jsonb_set(value,'{paused}','true')",
        );
        throw new AppError(409, "工作已取消");
      }
      if (kind === "額度用完")
        throw new AppError(429, "Codex 訂閱額度已達上限");
      if (kind === "審查逾時") {
        const { deadline } = await db.one<{ deadline: Date }>(
          "SELECT deadline FROM runs ORDER BY started_at DESC LIMIT 1",
        );
        vi.spyOn(Date, "now").mockReturnValue(deadline.getTime() + 1000);
        throw new AppError(408, "執行超過時間限制");
      }
      if (kind === "執行器重啟") run.online(false);
      if (kind === "連線中斷" || kind === "執行器重啟" || kind === "服務重啟")
        throw disconnect();
    },
    reply: (response, nth) =>
      kind === "審查非零退出" && nth === 1
        ? { exitCode: 1, stdout: "", stderr: "stream disconnected" }
        : response,
  });
  await run.execute();
  if (kind === "沒有中斷") return run;
  expect(run.counts).toEqual({
    coded: 1,
    tested: 1,
    reviewed: 1,
    published: 0,
  });
  await resume(run, kind);
  return run;
}

async function resume(
  run: Awaited<ReturnType<typeof reviewRun>>,
  kind: Interruption,
) {
  const recover = () =>
    recoverInterrupted(db, run.runner, new Budget(db), new Line(db));
  if (kind === "額度用完") {
    expect((await run.reload()).status).toBe("budget_wait");
    await db.query("DELETE FROM service_health WHERE name=$1", [
      subscriptionGateName,
    ]);
    // 額度恢復後，排程器用同一句把工作放回排隊。
    await db.query("UPDATE tasks SET status='queued',last_error=NULL");
  } else if (kind === "服務重啟") {
    // 程序結束時不會執行收尾，所以把收尾寫入還原成審查進行中。
    await db.query("UPDATE runs SET completed_at=NULL,outcome=NULL");
    await db.query("DELETE FROM audit WHERE kind='auto_retry'");
    await db.query("UPDATE tasks SET status='reviewing',retry_at=NULL");
    await recover();
    expect((await run.reload()).status).toBe("failed");
    await dashboardAction(run.task.id, "retry", run.task.version);
  } else {
    expect((await run.reload()).status).toBe("queued");
    vi.restoreAllMocks();
    if (kind === "系統暫停")
      await db.query(
        "UPDATE settings SET value=jsonb_set(value,'{paused}','false')",
      );
    if (kind === "執行器重啟") {
      // 收尾時連不上執行器，執行紀錄要等執行器恢復後才能回收。
      expect(
        await db.query("SELECT id FROM runs WHERE completed_at IS NULL"),
      ).toHaveLength(1);
      run.online(true);
      await recover();
    }
    await db.query("UPDATE tasks SET retry_at=NULL");
  }
  await run.execute();
}

it.each(cases)(
  "審查遇到「%s」：接續後審查通過就發布，不重寫程式",
  async (kind) => {
    const run = await interrupted(kind, [reviewDecision()]);
    expect((await run.reload()).status).toBe("ready");
    const times = kind === "沒有中斷" ? 1 : 2;
    expect(run.counts).toEqual({
      coded: 1,
      tested: times,
      reviewed: times,
      published: 1,
    });
  },
);

it.each(cases)(
  "審查遇到「%s」：接續後審查要求修改，所有意見都交給修復，再審通過才發布",
  async (kind) => {
    const findings = ["更新庫存時會刪除其他庫位的數量", "按鈕文字仍是舊名稱"];
    const run = await interrupted(kind, [
      reviewDecision(findings),
      reviewDecision(),
    ]);
    expect((await run.reload()).status).toBe("ready");
    const times = kind === "沒有中斷" ? 2 : 3;
    expect(run.counts).toEqual({
      coded: 2,
      tested: times,
      reviewed: times,
      published: 1,
    });
    for (const finding of findings)
      expect(run.feedback.at(-1)).toContain(finding);
  },
);
