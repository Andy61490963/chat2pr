import { PgBoss, type JobWithMetadata } from "pg-boss";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { safeQueueHandler } from "../server/queue-error.js";
import { db, fixture, reset } from "./helpers.js";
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
afterEach(() => boss.stop({ graceful: false }));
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
      await expect(work).rejects.toThrow();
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
