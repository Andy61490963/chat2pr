import { PgBoss, type JobWithMetadata } from "pg-boss";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../server/app.js";
import { Budget } from "../server/budget.js";
import { Execution, type Runner } from "../server/execution.js";
import { GitHub } from "../server/github.js";
import { Line } from "../server/line.js";
import { NeedsProjectInput } from "../server/project-context.js";
import { safeQueueHandler } from "../server/queue-error.js";
import { markRepoMissing, repoFound } from "../server/repo-missing.js";
import { SubscriptionBlocked } from "../server/subscription-gate.js";
import { validationKind } from "../shared/project-setup.js";
import { reservedQuotaHold } from "../shared/subscription-quota.js";
import type { Project } from "../shared/types.js";
import { db, fixture, reset, session } from "./helpers.js";
import {
  ValidationQueue,
  type ValidationJob,
} from "../server/validation-queue.js";

// 用真的 pg-boss 與資料表核對 ValidationQueue 的 SQL：去重、進度、等鎖交接。
let boss: PgBoss;
beforeEach(async () => {
  await reset();
  await db.query("DROP SCHEMA IF EXISTS pgboss CASCADE");
  boss = new PgBoss(db.pool.options.connectionString!);
  await boss.start();
  await boss.createQueue("validate", {
    retryLimit: 2,
    retryDelay: 30,
    retryBackoff: true,
    expireInSeconds: 2400,
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await boss.stop({ graceful: false });
});
afterAll(() => db.close());

const live = (id: string) =>
  db.query<{ state: string; progress: string | null; version: string }>(
    "SELECT state,data->>'progress' AS progress,data->>'version' AS version FROM pgboss.job WHERE name='validate' AND data->>'id'=$1 AND state IN ('created','retry','active') ORDER BY created_on",
    [id],
  );

it("儲存庫仍遺失時重新排入驗證，保留管理者看得到的原因", async () => {
  const id = await fixture();
  await db.query(
    "UPDATE projects SET repo_missing_at=now(),enabled=false,validated_at=NULL,validation_error='範例儲存庫已移除存取權' WHERE id=$1",
    [id],
  );
  expect(await new ValidationQueue(db, boss).enqueue(id)).toBe(true);
  expect(await live(id)).toHaveLength(1);
  expect(
    await db.one("SELECT validation_error FROM projects WHERE id=$1", [id]),
  ).toEqual({ validation_error: "範例儲存庫已移除存取權" });
});

it("同一版設定重複按驗證只排一次，改版後可以再排", async () => {
  const id = await fixture();
  const queue = new ValidationQueue(db, boss);
  expect(await queue.enqueue(id)).toBe(true);
  expect(await queue.enqueue(id)).toBe(false);
  expect(await live(id)).toHaveLength(1);
  expect(await queue.progress()).toEqual([
    { id, version: 1, progress: "你的專案正在排隊等待執行器。" },
  ]);

  await db.query("UPDATE projects SET config_version=2 WHERE id=$1", [id]);
  expect(await queue.enqueue(id)).toBe(true);
  expect((await live(id)).map((j) => j.version)).toEqual(["1", "2"]);
  expect(await queue.progress()).toEqual([
    { id, version: 2, progress: "你的專案正在排隊等待執行器。" },
  ]);
});

it("執行中的驗證回報階段；搶不到鎖時在同一交易交接成新的等待工作", async () => {
  const id = await fixture();
  const queue = new ValidationQueue(db, boss);
  await queue.enqueue(id);
  const [job] = (await boss.fetch("validate", {
    includeMetadata: true,
  })) as JobWithMetadata<ValidationJob>[];
  expect(job).toBeDefined();

  await queue.work(job!, {
    validate: async (_project, report) => {
      await report?.("你的專案正在安裝相依套件。");
      expect(await queue.progress()).toEqual([
        { id, version: 1, progress: "你的專案正在安裝相依套件。" },
      ]);
      // 鎖被舊驗證占用時 validate 回傳 ok=false 且不是等待補問。
      return { ok: false };
    },
  });

  const rows = await live(id);
  expect(rows).toEqual([
    {
      state: "created",
      progress: "你的專案正在等待上一次驗證釋放執行環境。",
      version: "1",
    },
  ]);
  const old = await db.one<{ state: string }>(
    "SELECT state FROM pgboss.job WHERE id=$1",
    [job!.id],
  );
  expect(old?.state).toBe("completed");
  // 等鎖期間再按驗證仍視為已在驗證中。
  expect(await queue.enqueue(id)).toBe(false);
});

it("確定性失敗只跑一輪就結束，暫時性失敗交給佇列重試", async () => {
  const id = await fixture();
  const queue = new ValidationQueue(db, boss);
  await queue.enqueue(id);
  const [job] = (await boss.fetch("validate", {
    includeMetadata: true,
  })) as JobWithMetadata<ValidationJob>[];
  let calls = 0;
  await queue.work(job!, {
    validate: async () => {
      calls++;
      throw new Error("找不到測試指令 npm test");
    },
  });
  expect(calls).toBe(1);

  const transient = Object.assign(new Error("connect ETIMEDOUT"), {
    name: "TimeoutError",
  });
  await expect(
    queue.work(job!, {
      validate: async () => {
        throw transient;
      },
    }),
  ).rejects.toBe(transient);
});

it("Codex 額度受阻時交接成等待額度的新工作，下一輪先確認額度", async () => {
  const id = await fixture();
  const queue = new ValidationQueue(db, boss);
  await queue.enqueue(id);
  const [job] = (await boss.fetch("validate", {
    includeMetadata: true,
  })) as JobWithMetadata<ValidationJob>[];
  const wait = "已用到 chat2pr 可用的上限（保留 60% 給你），額度恢復後會自動繼續。";
  const resumed: boolean[] = [];
  await queue.work(job!, {
    validate: async (_project, _report, resumeQuota) => {
      resumed.push(resumeQuota === true);
      return { ok: false, quota: wait };
    },
  });
  expect(resumed).toEqual([false]);
  expect(await live(id)).toEqual([
    { state: "created", progress: wait, version: "1" },
  ]);
  const next = await db.one<{ resume: boolean }>(
    "SELECT (data->>'resumeQuota')::boolean AS resume FROM pgboss.job WHERE name='validate' AND state='created' AND data->>'id'=$1",
    [id],
  );
  expect(next?.resume).toBe(true);
  // 等額度期間再按驗證仍視為已在驗證中。
  expect(await queue.enqueue(id)).toBe(false);
});

it.each([
  "已啟用",
  "已停用",
  "第二次成功",
  "最後更改設定",
  "最後搬家",
  "最後遺失",
  "最後接回",
  "新驗證完成",
  "新驗證持鎖",
  "原因寫入失敗",
  "次數未知",
])("實際佇列耗盡重試才保留可處理的原因，%s", async (situation) => {
  const id = await fixture();
  if (situation === "已停用")
    await db.query("UPDATE projects SET enabled=false WHERE id=$1", [id]);
  const before = await db.one(
    "SELECT enabled,validated_at,setup_plan FROM projects WHERE id=$1",
    [id],
  );
  const queue = new ValidationQueue(db, boss);
  await boss.updateQueue("validate", { retryDelay: 0, retryBackoff: false });
  await queue.enqueue(id);
  const sentinel = Object.assign(new Error("ExamplePrivateValue329"), {
    code: "57P01",
  });
  const held = await db.pool.connect();
  const query = db.query.bind(db);
  let observations = 0,
    calls = 0;
  const writes = vi
    .spyOn(db, "query")
    .mockImplementation(async (sql, params) => {
      if (
        situation === "原因寫入失敗" &&
        sql.includes("UPDATE projects SET") &&
        sql.includes("validation_error") &&
        calls === 3
      ) {
        observations++;
        throw new Error("範例儲存未完成");
      }
      return query(sql, params);
    });
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const [job] = await boss.fetch<ValidationJob>("validate", {
        includeMetadata: true,
      });
      expect(job?.retryCount).toBe(attempt);
      expect(job?.retryLimit).toBe(2);
      const current = await db.one(
        "SELECT validation_error FROM projects WHERE id=$1",
        [id],
      );
      expect(current.validation_error).toBeNull();
      const work = queue.work(
        situation === "次數未知"
          ? { ...job!, retryLimit: undefined as unknown as number }
          : job!,
        {
          validate: async () => {
            calls++;
            if (situation === "第二次成功" && calls === 2) return { ok: true };
            if (calls === 3) {
              if (situation === "最後更改設定")
                await db.query(
                  "UPDATE projects SET config_version=config_version+1 WHERE id=$1",
                  [id],
                );
              if (situation === "最後搬家")
                await db.query(
                  "UPDATE projects SET repo='sample/moved' WHERE id=$1",
                  [id],
                );
              if (situation === "最後遺失" || situation === "最後接回") {
                await db.query(
                  "UPDATE projects SET repo_missing_at=now(),validation_error='範例儲存庫遺失' WHERE id=$1",
                  [id],
                );
                if (situation === "最後接回")
                  await db.query(
                    "UPDATE projects SET repo_missing_at=NULL,validation_error=NULL WHERE id=$1",
                    [id],
                  );
              }
              if (situation === "新驗證完成")
                await db.query(
                  "UPDATE projects SET validated_at=now(),setup_status='範例驗證成功' WHERE id=$1",
                  [id],
                );
              if (situation === "新驗證持鎖")
                await held.query("SELECT pg_advisory_lock(hashtext($1))", [
                  "validate:" + id,
                ]);
            }
            throw sentinel;
          },
        },
      );
      if (situation === "第二次成功" && attempt === 1) {
        await work;
        await boss.complete("validate", job!.id);
        break;
      }
      await expect(work).rejects.toBe(sentinel);
      await boss.fail("validate", job!.id, { message: "範例暫時故障" });
    }
    expect(await boss.fetch("validate")).toHaveLength(0);
    expect(calls).toBe(situation === "第二次成功" ? 2 : 3);
    const saved = await db.one(
      "SELECT enabled,validated_at,setup_plan,setup_status,validation_error FROM projects WHERE id=$1",
      [id],
    );
    const history = await db.query(
      "SELECT state,retry_count FROM pgboss.job WHERE name='validate'",
    );
    expect(history).toEqual([
      {
        state: situation === "第二次成功" ? "completed" : "failed",
        retry_count: calls - 1,
      },
    ]);
    if (situation !== "新驗證完成") expect(saved).toMatchObject(before);
    if (["已啟用", "已停用"].includes(situation)) {
      expect(saved.validation_error).toContain("資料庫");
      expect(saved.setup_status).toContain("重新驗證");
      expect(saved.validation_error).not.toContain("ExamplePrivateValue329");
    } else {
      expect(saved.validation_error).toBe(
        situation === "最後遺失" ? "範例儲存庫遺失" : null,
      );
      if (situation === "原因寫入失敗") expect(observations).toBe(1);
      if (situation === "新驗證完成")
        expect(saved.setup_status).toBe("範例驗證成功");
    }
  } finally {
    writes.mockRestore();
    await held.query("SELECT pg_advisory_unlock_all()");
    held.release();
  }
});

it.each(["載入專案", "執行驗證"])("工作程序%s時第三次資料庫故障，由佇列結束工作，環境頁可重新驗證", async (stage) => {
  const id = await fixture();
  await boss.updateQueue("validate", { retryDelay: 0, retryBackoff: false });
  const queue = new ValidationQueue(db, boss);
  const counts: number[] = [];
  await boss.work(
    "validate",
    { includeMetadata: true, pollingIntervalSeconds: 1 },
    safeQueueHandler(async (jobs: JobWithMetadata<ValidationJob>[]) => {
      for (const job of jobs) {
        counts.push(job.retryCount);
        const error = Object.assign(new Error("範例資料庫中斷"), { code: "57P01" });
        const read = stage === "載入專案" ? vi.spyOn(db, "one").mockRejectedValueOnce(error) : undefined;
        try {
          await queue.work(job, { validate: async () => { throw error; } });
        } finally {
          read?.mockRestore();
        }
      }
    }),
  );
  await queue.enqueue(id);
  await vi.waitFor(
    async () => {
      expect(
        await db.one(
          "SELECT state,retry_count FROM pgboss.job WHERE name='validate'",
        ),
      ).toEqual({ state: "failed", retry_count: 2 });
    },
    { timeout: 15000 },
  );
  expect(counts).toEqual([0, 1, 2]);
  expect(await queue.progress()).toEqual([]);
  expect(
    await db.one(
      "SELECT enabled,validation_error,setup_status FROM projects WHERE id=$1",
      [id],
    ),
  ).toMatchObject({
    enabled: true,
    validation_error: expect.stringContaining("自動重試次數已用完"),
    setup_status: expect.stringContaining("重新驗證"),
  });
});

it.each(["設定改版", "遺失", "遺失後接回", "另一次驗證通過"])(
  "最後一次佇列工作開始以前已%s，保留較新的結果",
  async (change) => {
    const id = await fixture();
    await boss.updateQueue("validate", { retryDelay: 0, retryBackoff: false });
    const queue = new ValidationQueue(db, boss);
    await queue.enqueue(id);
    const validate = vi.fn(async () => {
      throw Object.assign(new Error("範例連線中斷"), { code: "57P01" });
    });
    for (const retry of [0, 1]) {
      const [job] = await boss.fetch<ValidationJob>("validate", {
        includeMetadata: true,
      });
      expect(job!.retryCount).toBe(retry);
      await expect(queue.work(job!, { validate })).rejects.toThrow(
        "範例連線中斷",
      );
      await boss.fail("validate", job!.id, { message: "範例錯誤" });
    }
    if (change === "設定改版")
      await db.query(
        "UPDATE projects SET config_version=config_version+1 WHERE id=$1",
        [id],
      );
    if (change === "另一次驗證通過")
      await db.query(
        "UPDATE projects SET validated_at=now(),setup_status='較新的驗證已完成' WHERE id=$1",
        [id],
      );
    if (change.startsWith("遺失")) {
      await db.query(
        "UPDATE projects SET repo_missing_at=now(),validation_error='儲存庫已遺失' WHERE id=$1",
        [id],
      );
      if (change === "遺失後接回")
        await db.query(
          "UPDATE projects SET repo_missing_at=NULL,validation_error=NULL WHERE id=$1",
          [id],
        );
    }
    const state = () =>
      db.one(
        "SELECT enabled,validated_at,repo_missing_at,validation_error,setup_plan,setup_status FROM projects WHERE id=$1",
        [id],
      );
    const before = await state();
    const [last] = await boss.fetch<ValidationJob>("validate", {
      includeMetadata: true,
    });
    expect(last!.retryCount).toBe(2);
    if (change === "設定改版") {
      await queue.work(last!, { validate });
      await boss.complete("validate", last!.id);
    } else {
      await expect(queue.work(last!, { validate })).rejects.toThrow(
        "範例連線中斷",
      );
      await boss.fail("validate", last!.id, { message: "範例錯誤" });
    }
    expect(await state()).toEqual(before);
    expect(validate).toHaveBeenCalledTimes(change === "設定改版" ? 2 : 3);
    expect(await boss.fetch("validate")).toHaveLength(0);
  },
);

type Step = "成功" | "失敗" | "補問" | "額度" | "中斷" | "暫時" | "等鎖";
const exhausted = {
  validation_error:
    "驗證期間資料庫暫時無法完成操作，自動重試次數已用完。",
  setup_status: "請確認資料庫服務恢復後，重新驗證專案。",
};
const isReasonWrite = (sql: string) => sql.includes("自動重試次數已用完");

/** 真正的驗證流程；只替換 GitHub 與執行器，並指定讀取來源時的結果。 */
function realValidation() {
  const outage = Object.assign(new Error("ExamplePrivateValue329"), {
    code: "57P01",
  });
  const control: { step: Step; before?: () => Promise<unknown> } = {
    step: "成功",
  };
  const github = new GitHub();
  github.base = async () => "base-sha";
  github.archive = async () => {
    await control.before?.();
    switch (control.step) {
      case "額度":
        throw new SubscriptionBlocked(reservedQuotaHold, "reserve");
      case "中斷":
        throw outage;
      case "暫時":
        throw Object.assign(new Error("虛構的暫時錯誤"), { status: 503 });
      case "失敗":
        throw new Error("虛構的設定錯誤");
      case "補問":
        throw new NeedsProjectInput("請提供範例設定");
      default:
        return new Blob(["archive"]).stream();
    }
  };
  const runner: Runner = {
    async upload() {},
    async call<T>() {
      return { exitCode: 0, stdout: "", stderr: "" } as T;
    },
  };
  return {
    control,
    outage,
    execution: new Execution(
      db,
      github,
      new Line(db),
      new Budget(db),
      runner,
    ),
  };
}
type RealValidation = ReturnType<typeof realValidation>;

async function fetchJob() {
  await db.query(
    "UPDATE pgboss.job SET start_after=now()-interval '1 second' WHERE name='validate' AND state IN ('created','retry')",
  );
  const [job] = await boss.fetch<ValidationJob>("validate", {
    includeMetadata: true,
  });
  expect(job).toBeDefined();
  return job!;
}

/** 執行一次工作，並照工作程序的規則結束；回傳這次丟出的錯誤。 */
async function attempt(
  queue: ValidationQueue,
  validation: RealValidation,
  step: Step,
) {
  const job = await fetchJob();
  validation.control.step = step;
  const holder = await db.pool.connect();
  try {
    if (step === "等鎖")
      await holder.query("SELECT pg_advisory_lock(hashtext($1))", [
        "validate:" + job.data.id,
      ]);
    await queue.work(job, validation.execution);
    const row = await db.one<{ state: string }>(
      "SELECT state FROM pgboss.job WHERE id=$1",
      [job.id],
    );
    if (row.state === "active") await boss.complete("validate", job.id);
  } catch (error) {
    await boss.fail("validate", job.id, { message: "範例失敗" });
    return error;
  } finally {
    await holder.query("SELECT pg_advisory_unlock_all()");
    holder.release();
  }
}

const jobs = async () =>
  (
    await db.query<{ state: string; retry_count: number }>(
      "SELECT state,retry_count FROM pgboss.job WHERE name='validate' ORDER BY created_on,id",
    )
  ).map((job) => `${job.state}/${job.retry_count}`);
const saved = (id: string) =>
  db.one<Project>(
    "SELECT enabled,validated_at,validation_error,setup_status,setup_input,setup_plan,config_version,repo_missing_at FROM projects WHERE id=$1",
    [id],
  );

/** 透過管理 API 讀取看板資料並按下驗證。 */
async function dashboard(queue: ValidationQueue) {
  const app = await buildApp(
    db,
    queue.enqueue,
    undefined,
    undefined,
    undefined,
    queue.progress,
  );
  const headers = await session();
  return {
    app,
    headers,
    project: async (id: string) =>
      (
        (await app.inject({ url: "/api/state", headers })).json()
          .projects as Project[]
      ).find((project) => project.id === id)!,
    validate: async (id: string) => {
      const response = await app.inject({
        method: "POST",
        url: `/api/projects/${id}/validate`,
        headers,
      });
      expect(response.statusCode, response.body).toBe(202);
      expect(response.json().message).toBe("你的專案已排入環境驗證。");
      expect(await live(id)).toHaveLength(1);
    },
  };
}

/** 每種結果都必須是這次驗證自己的內容，不能留下舊工作的原因。 */
async function expectOwnResult(id: string, step: Step) {
  const project = await saved(id);
  expect(project.validation_error).not.toBe(exhausted.validation_error);
  expect(project.setup_status).not.toBe(exhausted.setup_status);
  if (step === "成功")
    expect(project).toMatchObject({
      enabled: true,
      validated_at: expect.anything(),
      validation_error: null,
      setup_input: null,
    });
  if (step === "失敗")
    expect(project).toMatchObject({
      enabled: false,
      validated_at: null,
      validation_error: "虛構的設定錯誤",
      setup_status: "驗證未完成",
    });
  if (step === "補問")
    expect(project).toMatchObject({
      enabled: false,
      validation_error: null,
      setup_status: "等待你補充資訊",
      setup_input: { reason: "請提供範例設定" },
    });
  if (step === "暫時")
    expect(project).toMatchObject({
      enabled: true,
      validation_error: "虛構的暫時錯誤",
      setup_status: expect.stringContaining("沿用先前通過的設定"),
    });
}

describe("真正的佇列與驗證用完重試", () => {
  beforeEach(() =>
    boss.updateQueue("validate", { retryDelay: 0, retryBackoff: false }),
  );

  it.each<{
    name: string;
    steps: Step[];
    history: string[];
    first?: boolean;
  }>([
    {
      name: "Q0 三次中斷",
      steps: ["中斷", "中斷", "中斷"],
      history: ["failed/2"],
    },
    {
      name: "Q1 已驗證，等過額度後三次中斷",
      steps: ["額度", "中斷", "中斷", "中斷"],
      history: ["completed/0", "failed/2"],
    },
    {
      name: "Q2 第一次驗證，等過額度後三次中斷",
      steps: ["額度", "中斷", "中斷", "中斷"],
      history: ["completed/0", "failed/2"],
      first: true,
    },
    {
      name: "Q3 等鎖後三次中斷",
      steps: ["等鎖", "中斷", "中斷", "中斷"],
      history: ["completed/0", "failed/2"],
    },
    {
      name: "Q4 中斷兩次後等鎖，再中斷",
      steps: ["中斷", "中斷", "等鎖", "中斷"],
      history: ["completed/2", "failed/0"],
    },
  ])(
    "$name：留下原因，管理者可以重新驗證",
    async ({ steps, history, first }) => {
      const id = await fixture();
      if (first)
        await db.query("UPDATE projects SET enabled=false,validated_at=NULL");
      const before = await saved(id);
      const queue = new ValidationQueue(db, boss);
      const validation = realValidation();
      const board = await dashboard(queue);
      try {
        await queue.enqueue(id);
        for (const step of steps) {
          expect((await saved(id)).validation_error).toBeNull();
          expect(await attempt(queue, validation, step)).toBe(
            step === "中斷" ? validation.outage : undefined,
          );
          if (step === "額度")
            expect((await saved(id)).setup_status).toContain("額度");
        }
        expect(await jobs()).toEqual(history);
        expect(await saved(id)).toEqual({ ...before, ...exhausted });
        const shown = await board.project(id);
        expect(shown).toMatchObject(exhausted);
        expect(shown.validation_progress).toBeUndefined();
        expect(validationKind(shown)).toBe(first ? "failed" : "transient");
        await board.validate(id);
        expect(await attempt(queue, validation, "成功")).toBeUndefined();
        await expectOwnResult(id, "成功");
      } finally {
        await board.app.close();
      }
    },
  );

  it("Q5：原因寫不進去時丟回同一個錯誤，只留下固定警告，不多派工作", async () => {
    const id = await fixture();
    const queue = new ValidationQueue(db, boss);
    const validation = realValidation();
    await queue.enqueue(id);
    await attempt(queue, validation, "中斷");
    await attempt(queue, validation, "中斷");
    const before = await saved(id);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const query = db.query.bind(db);
    let writes = 0;
    vi.spyOn(db, "query").mockImplementation(async (sql, params) => {
      if (isReasonWrite(sql)) {
        writes++;
        throw Object.assign(
          new Error("postgres://example:ExamplePrivateValue329@db/example"),
          { code: "08006" },
        );
      }
      return query(sql, params);
    });
    const error = await attempt(queue, validation, "中斷");
    expect(error).toBe(validation.outage);
    expect(error).toMatchObject({
      code: "57P01",
      message: "ExamplePrivateValue329",
    });
    expect(writes).toBe(1);
    expect(warn.mock.calls).toEqual([
      ["無法保存驗證重試用完的原因，請確認資料庫連線。"],
    ]);
    expect(await jobs()).toEqual(["failed/2"]);
    expect(await saved(id)).toEqual(before);
  });

  it("Q6：沒有原始狀態的舊工作不寫原因", async () => {
    const id = await fixture();
    const before = await saved(id);
    const queue = new ValidationQueue(db, boss);
    const validation = realValidation();
    await boss.send("validate", { id, version: 1 });
    for (let i = 0; i < 3; i++)
      expect(await attempt(queue, validation, "中斷")).toBe(validation.outage);
    expect(await jobs()).toEqual(["failed/2"]);
    expect(await saved(id)).toEqual(before);
  });

  it("Q7：最後一次前管理者停用，維持停用且不寫原因", async () => {
    const id = await fixture();
    const queue = new ValidationQueue(db, boss);
    const validation = realValidation();
    const board = await dashboard(queue);
    try {
      await queue.enqueue(id);
      await attempt(queue, validation, "中斷");
      await attempt(queue, validation, "中斷");
      const current = await db.one("SELECT * FROM projects WHERE id=$1", [id]);
      const response = await board.app.inject({
        method: "PUT",
        url: `/api/projects/${id}`,
        headers: board.headers,
        payload: { ...current, enabled: false },
      });
      expect(response.statusCode, response.body).toBe(200);
      const before = await saved(id);
      expect(before).toMatchObject({
        enabled: false,
        config_version: 1,
        validation_error: null,
      });
      expect(await attempt(queue, validation, "中斷")).toBe(validation.outage);
      expect(await jobs()).toEqual(["failed/2"]);
      expect(await saved(id)).toEqual(before);
    } finally {
      await board.app.close();
    }
  });

  it("Q8：等額度、中斷後成功，不留下原因或額度文字", async () => {
    const id = await fixture();
    const queue = new ValidationQueue(db, boss);
    const validation = realValidation();
    await queue.enqueue(id);
    expect(await attempt(queue, validation, "額度")).toBeUndefined();
    expect(await attempt(queue, validation, "中斷")).toBe(validation.outage);
    expect(await attempt(queue, validation, "成功")).toBeUndefined();
    expect(await jobs()).toEqual(["completed/0", "completed/1"]);
    await expectOwnResult(id, "成功");
    expect((await saved(id)).setup_status).not.toContain("額度");
  });

  it("Q9：先有具體的暫時錯誤，再用完重試時保留原本的錯誤與說明", async () => {
    const id = await fixture();
    const queue = new ValidationQueue(db, boss);
    const validation = realValidation();
    await queue.enqueue(id);
    expect(await attempt(queue, validation, "暫時")).toMatchObject({
      status: 503,
    });
    const specific = await saved(id);
    await expectOwnResult(id, "暫時");
    expect(await attempt(queue, validation, "中斷")).toBe(validation.outage);
    expect(await attempt(queue, validation, "中斷")).toBe(validation.outage);
    expect(await jobs()).toEqual(["failed/2"]);
    expect(await saved(id)).toEqual(specific);
  });

  /** 舊工作停在最後一次失敗後、寫入原因前；pg-boss 依逾時規則判定它已結束。 */
  async function pausedOldJob(queue: ValidationQueue, id: string) {
    const old = realValidation();
    await boss.updateQueue("validate", { expireInSeconds: 1 });
    await queue.enqueue(id);
    expect(await attempt(queue, old, "中斷")).toBe(old.outage);
    expect(await attempt(queue, old, "中斷")).toBe(old.outage);
    const job = await fetchJob();
    expect([job.retryCount, job.retryLimit]).toEqual([2, 2]);
    let reached!: () => void;
    let resume!: () => void;
    const atWrite = new Promise<void>((resolve) => (reached = resolve));
    const released = new Promise<void>((resolve) => (resume = resolve));
    const query = db.query.bind(db);
    let held = false;
    vi.spyOn(db, "query").mockImplementation(async (sql, params) => {
      if (!held && isReasonWrite(sql)) {
        held = true;
        reached();
        await released;
      }
      return query(sql, params);
    });
    old.control.step = "中斷";
    const finished = queue.work(job, old.execution).then(
      () => undefined,
      (error: unknown) => error,
    );
    await atWrite;
    await vi.waitFor(
      async () => {
        // 清除上次盤點時間，讓 pg-boss 立即執行自己的逾時檢查。
        await db.query(
          "UPDATE pgboss.queue SET monitor_claim_on=NULL,monitor_on=NULL WHERE name='validate'",
        );
        await boss.supervise("validate");
        expect(await jobs()).toEqual(["failed/2"]);
      },
      { timeout: 10000, interval: 200 },
    );
    await boss.updateQueue("validate", { expireInSeconds: 2400 });
    expect(await live(id)).toEqual([]);
    // 新工作和舊工作是同一個設定版本。
    expect(await queue.enqueue(id)).toBe(true);
    expect(await live(id)).toMatchObject([
      { state: "created", version: String(job.data.version) },
    ]);
    return {
      release: async () => {
        resume();
        expect(await finished).toBe(old.outage);
      },
    };
  }

  it.each(["成功", "失敗", "補問"] as const)(
    "舊工作寫入原因前，同版本的新驗證已%s：保留新結果",
    async (step) => {
      const id = await fixture();
      const queue = new ValidationQueue(db, boss);
      const old = await pausedOldJob(queue, id);
      expect(await attempt(queue, realValidation(), step)).toBeUndefined();
      await expectOwnResult(id, step);
      const result = await saved(id);
      await old.release();
      expect(await saved(id)).toEqual(result);
      expect(await jobs()).toEqual(["failed/2", "completed/0"]);
    },
  );

  it("舊工作寫入原因時，同版本的新驗證正在執行並持有驗證鎖：不寫入", async () => {
    const id = await fixture();
    const queue = new ValidationQueue(db, boss);
    const old = await pausedOldJob(queue, id);
    const newer = realValidation();
    const before = await saved(id);
    let during: Project | undefined;
    newer.control.before = async () => {
      await old.release();
      during = await saved(id);
    };
    expect(await attempt(queue, newer, "成功")).toBeUndefined();
    expect(during).toEqual(before);
    await expectOwnResult(id, "成功");
  });

  it.each(
    (["仍在排隊", "等待額度"] as const).flatMap((waiting) =>
      (["成功", "失敗", "補問", "暫時"] as const).map((step) => ({
        waiting,
        step,
      })),
    ),
  )(
    "舊工作寫入原因時新驗證$waiting：工作仍在、先顯示進度，之後顯示自己的$step結果",
    async ({ waiting, step }) => {
      const id = await fixture();
      const queue = new ValidationQueue(db, boss);
      const board = await dashboard(queue);
      try {
        const old = await pausedOldJob(queue, id);
        const newer = realValidation();
        if (waiting === "等待額度")
          expect(await attempt(queue, newer, "額度")).toBeUndefined();
        const pending = await live(id);
        expect(pending).toHaveLength(1);
        const history = await jobs();
        await old.release();
        expect(await live(id)).toEqual(pending);
        expect(await jobs()).toEqual(history);
        const shown = await board.project(id);
        expect(shown.validation_progress).toBe(
          waiting === "等待額度"
            ? reservedQuotaHold
            : "你的專案正在排隊等待執行器。",
        );
        expect(validationKind(shown)).toBeNull();
        const error = await attempt(queue, newer, step);
        if (step === "暫時") expect(error).toMatchObject({ status: 503 });
        else expect(error).toBeUndefined();
        await expectOwnResult(id, step);
        expect(await board.project(id)).toMatchObject({
          validation_error: (await saved(id)).validation_error,
          setup_status: (await saved(id)).setup_status,
        });
      } finally {
        await board.app.close();
      }
    },
  );

  it.each(["改設定", "儲存庫遺失", "遺失後接回", "新驗證持鎖"])(
    "等過額度後%s：不寫舊原因，管理者可以重新驗證",
    async (change) => {
      const id = await fixture();
      vi.spyOn(GitHub.prototype, "locateRepo").mockResolvedValue(null);
      const queue = new ValidationQueue(db, boss);
      const old = realValidation();
      const newer = realValidation();
      const board = await dashboard(queue);
      let expected: Project | undefined;
      let finishNewer = async () => {};
      try {
        await queue.enqueue(id);
        expect(await attempt(queue, old, "額度")).toBeUndefined();
        expect(await attempt(queue, old, "中斷")).toBe(old.outage);
        expect(await attempt(queue, old, "中斷")).toBe(old.outage);
        if (change === "新驗證持鎖") {
          const query = db.query.bind(db);
          vi.spyOn(db, "query").mockImplementation(async (sql, params) => {
            if (!isReasonWrite(sql) || expected) return query(sql, params);
            // 真正的新驗證已取得驗證鎖，並停在讀取來源時。
            let started!: () => void;
            let resume!: () => void;
            const reading = new Promise<void>((done) => (started = done));
            const released = new Promise<void>((done) => (resume = done));
            newer.control.before = () => {
              started();
              return released;
            };
            const running = newer.execution.validate(
              await db.one<Project>("SELECT * FROM projects WHERE id=$1", [id]),
            );
            await reading;
            expected = await saved(id);
            finishNewer = async () => {
              resume();
              expect(await running).toEqual({ ok: true });
              newer.control.before = undefined;
            };
            return query(sql, params);
          });
        } else
          old.control.before = async () => {
            if (change === "改設定") {
              const current = await db.one(
                "SELECT * FROM projects WHERE id=$1",
                [id],
              );
              const response = await board.app.inject({
                method: "PUT",
                url: `/api/projects/${id}`,
                headers: board.headers,
                payload: { ...current, enabled: false, base_branch: "sample" },
              });
              expect(response.statusCode, response.body).toBe(200);
            } else {
              await db.transaction((c) =>
                markRepoMissing(c, "test/repo", "access"),
              );
              if (change === "遺失後接回")
                await db.transaction((c) =>
                  repoFound(c, id, { id: 17, full_name: "test/repo" }),
                );
            }
            expected = await saved(id);
          };
        expect(await attempt(queue, old, "中斷")).toBe(old.outage);
        expect(expected).toBeDefined();
        expect(expected!.validation_error).not.toBe(exhausted.validation_error);
        expect(await saved(id)).toEqual(expected);
        expect(await jobs()).toEqual(["completed/0", "failed/2"]);
        await finishNewer();
        await board.validate(id);
        expect(await attempt(queue, newer, "成功")).toBeUndefined();
        await expectOwnResult(id, "成功");
      } finally {
        await board.app.close();
      }
    },
  );
});
