import { subscriptionLimits } from "../server/subscription-broker.js";
import { randomUUID, createHash } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildApp } from "../server/app.js";
import sharp from "sharp";
import { RunnerResponseError } from "../server/observation.js";
import { AppError } from "../server/policy.js";
import type { TaskImage } from "../server/image-context.js";
import { GitHub, BranchUnavailable } from "../server/github.js";
import { Triage } from "../server/triage.js";
import { frictionMetrics } from "../server/friction.js";
import { progressTasks } from "../server/group-replies.js";
import { Execution, PausedStop, type Runner } from "../server/execution.js";
import { queueSnapshot } from "../server/capacity.js";
import { Line } from "../server/line.js";
import { startJobs, recoverInterrupted } from "../server/jobs.js";
import { checkStuckTasks } from "../server/stuck-tasks.js";
import { Budget } from "../server/budget.js";
import { confirmTask, db, fixture, reset, session } from "./helpers.js";
import type {
  PlanItem,
  PlanSelection,
  PlanTarget,
  SpecPlan,
} from "../shared/spec-plan.js";
import { specifications } from "./fixtures/spec-plans.js";

let app: Awaited<ReturnType<typeof buildApp>>;
let headers: Awaited<ReturnType<typeof session>>;
let target: PlanTarget;
let head = "";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
beforeEach(async () => {
  await reset();
  const projectId = await fixture();
  const versions = await db.one<{
    bindingVersion: number;
    configVersion: number;
  }>(
    `SELECT g.binding_version AS "bindingVersion",p.config_version AS "configVersion" FROM groups g, projects p WHERE g.id='group-a' AND p.id=$1`,
    [projectId],
  );
  target = { ...versions, projectId, branch: "main" };
  head = "a".repeat(40);
  vi.spyOn(GitHub.prototype, "base").mockImplementation(async () => head);
  app = await buildApp(db);
  headers = await session();
});
afterEach(async () => {
  await app.close();
  await db.query(
    "DELETE FROM service_health WHERE name='codex_subscription_gate'",
  );
  vi.restoreAllMocks();
});
afterAll(() => db.close());

async function seed(count = 14, spec?: (typeof specifications)[number]) {
  const body = spec
    ? spec.document
    : "唯有文件提供的藍格識別。資料遷移應先備份。" +
      specifications[2].instruction;
  const second = "第二附件專有的橙色欄位";
  await db.query(
    `INSERT INTO messages(id,group_id,type,text,document_name) VALUES
    ('spec','group-a','document',$1,'示範規格.txt'),('extra','group-a','document',$2,'附錄.txt'),
    ('note','group-a','text','補充月底結算',NULL)`,
    [body, second],
  );
  const items = Array.from({ length: count }, (_, n) => ({
    id: randomUUID(),
    title: spec?.items[n] ?? "示範項目" + n,
    summary: "處理欄位" + n,
    acceptance: [spec?.requirements[n][1] ?? "驗證欄位" + n],
    missing: spec
      ? "missing" in spec && spec.items[n] === "確認日期格式"
        ? [spec.missing]
        : []
      : n === 2
        ? ["需要日期格式"]
        : [],
    risk_reasons: n === 1 ? ["另須確認舊單"] : [],
    source_ids: n === 1 ? ["spec", "extra", "note"] : ["spec"],
    project_id: target.projectId,
    target_branch: "main",
    project_routing: { bindingVersion: target.bindingVersion },
    configVersion: target.configVersion,
    discord_thread_id: null,
    branch_selection: null,
    images: [],
    suggestions: [],
    assumptions: [],
    question: null,
    routingEvidence: [],
    evidence: [
      {
        mechanism: "direct",
        source_kind: "message",
        source_id: "spec",
        source_hash: sha(body),
      },
      ...(n === 1
        ? [
            {
              mechanism: "direct",
              source_kind: "message",
              source_id: "extra",
              source_hash: sha(second),
            },
          ]
        : []),
    ],
  }));
  const { id } = await db.one<{ id: string }>(
    "INSERT INTO pick_lists(group_id,root_id,items) VALUES('group-a','spec',$1) RETURNING id",
    [JSON.stringify(items)],
  );
  return {
    id,
    items,
    body,
    second,
    source: { kind: "list", id, version: 1 } as const,
  };
}
function post(url: string, payload: object) {
  return app.inject({ method: "POST", url, headers, payload });
}
function create(source: PlanSelection) {
  return post("/api/spec-plans", { groupId: "group-a", target, source });
}
async function start(source: PlanSelection) {
  const r = await create(source);
  expect(r.statusCode, r.body).toBe(200);
  return r.json<SpecPlan>();
}
async function get(id: string) {
  const r = await app.inject({ url: "/api/spec-plans/" + id, headers });
  expect(r.statusCode, r.body).toBe(200);
  return r.json<SpecPlan>();
}
const action = (plan: SpecPlan, change: object) =>
  post("/api/spec-plans/" + plan.id, { version: plan.version, ...change });
async function work(
  plan: SpecPlan,
  model: (input: {
    items: PlanItem[];
    images: TaskImage[];
    sources: {
      id: string;
      name: string | null;
      text: string | null;
      token: string;
    }[];
  }) => Promise<string> | string,
  twice = false,
  diagnostics?: string,
  legacyRunner = false,
  phaseTransport?: (path: string, value: unknown) => Promise<unknown>,
) {
  const { id } = await db.one<{ id: string }>(
    "SELECT id FROM tasks WHERE spec_plan_id=$1 ORDER BY created_at DESC LIMIT 1",
    [plan.id],
  );
  const github = new GitHub();
  const lookup = vi.spyOn(github,"findPr").mockRejectedValue(new Error("規劃不應查詢修改分支"));
  github.archive = async () => new Blob(["範例基底"]).stream();
  const issue = vi
    .spyOn(github, "ensureIssue")
    .mockRejectedValue(new Error("不應建立遠端需求"));
  let calls = 0;
  const snapshotUpload=vi.fn();
  const relatedUpload=vi.fn(async()=>{});
  const runner: Runner = {
    account:async()=>({allowed:true,checkedAt:new Date().toISOString()}),
    uploadEnvironment:relatedUpload,
    async upload() {},
    async call<T>(path: string, value: unknown): Promise<T> {
      if(path === "environment-files") snapshotUpload();
      const b = value as {
        phase: string;
        open?: boolean;
        job: {
          prompt: string;
          query: boolean;
          specPlan: boolean;
          open: boolean;
          packages: boolean;
          images: TaskImage[];
        };
      };
      if (path === "phase/spec-plan" && legacyRunner) throw new AppError(404, "執行器不支援唯讀規劃");
      if (path === "phase" || path === "phase/spec-plan") {
        expect(b.phase).toBe("code");
        expect(b.open).toBe(false);
        expect(b.job).toMatchObject({
          query: true,
          specPlan: true,
          open: false,
          packages: false,
        });
        calls++;
        if (phaseTransport) return await phaseTransport(path,value) as T;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            final: await model({
              ...JSON.parse(b.job.prompt),
              images: b.job.images,
            }),
          }),
          stderr: diagnostics ?? "",
          observations: diagnostics
            ? [
                {
                  seq: 1,
                  at: new Date().toISOString(),
                  phase: "code",
                  kind: "phase_end",
                  exitCode: 0,
                  detail: diagnostics,
                },
              ]
            : [],
        } as T;
      }
      return {} as T;
    },
  };
  const run = () =>
    new Execution(db, github, new Line(db), new Budget(db), runner).execute(id);
  await Promise.all(twice ? [run(), run()] : [run()]);
  if (twice) await run();
  expect(snapshotUpload).not.toHaveBeenCalled();
  expect(relatedUpload).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
  expect(issue).not.toHaveBeenCalled();
  return calls;
}
function output(items: PlanItem[]) {
  return JSON.stringify({
    steps: items.map((i, n) => ({
      key: "s" + n,
      title: i.title,
      summary: i.summary,
      reason: "依排程順序",
      batch: Math.floor(n / 5) + 1,
      itemIds: [i.id],
      covers: i.acceptance.map((a) => a.id),
      risks: [],
    })),
  });
}

it("同時建立與重送只占用一份草稿，捨棄後可重新使用完整的二十四項清單", async () => {
  const list = await seed(24);
  const [a, b] = await Promise.all([start(list.source), start(list.source)]);
  expect(a.id).toBe(b.id);
  expect(a.items).toHaveLength(24);
  expect(await db.query("SELECT mode,status FROM tasks")).toEqual([
    { mode: "query", status: "queued" },
  ]);
  const cancelled = await action(a, { action: "discard" });
  expect(cancelled.statusCode).toBe(200);
  expect((await start(list.source)).id).not.toBe(a.id);
  expect(
    await db.one(
      "SELECT version,closed_at,jsonb_array_length(items) AS n FROM pick_lists",
    ),
  ).toEqual({ version: 1, closed_at: null, n: 24 });
});

it("十四項清單與十四張既有任務的規劃工作實際收到相同附件、補充、風險、缺漏與證據", async () => {
  const list = await seed();
  const captures: unknown[] = [];
  async function verify(source: PlanSelection) {
    const p = await start(source);
    let actual: unknown;
    expect(
      await work(
        p,
        (input) => {
          actual = {
            items: input.items
              .map(({ id, acceptance, ...rest }) => ({
                ...rest,
                acceptance: acceptance.map((a) => a.text),
              }))
              .sort((a, b) => a.title.localeCompare(b.title)),
            sources: input.sources,
          };
          expect(input.sources.map((s) => s.text)).toEqual(
            expect.arrayContaining([list.body, list.second, "補充月底結算"]),
          );
          expect(input.sources.every((s) => s.token)).toBe(true);
          return output(input.items);
        },
        true,
      ),
    ).toBe(1);
    captures.push(actual);
    const done = await get(p.id);
    expect(done.status).toBe("incomplete");
    expect(done.steps).toHaveLength(14);
    expect(done.gaps).toEqual(["需要日期格式"]);
    expect(
      done.steps.every((s) => s.risks.includes("涉及敏感功能，必須人工審核")),
    ).toBe(true);
    expect(done.steps.find((s) => s.title === "示範項目1")?.sourceIds).toEqual([
      "extra",
      "note",
      "spec",
    ]);
    expect(done.steps.find((s) => s.title === "示範項目0")?.sourceIds).toEqual([
      "spec",
    ]);
    expect((await action(done, { action: "discard" })).statusCode).toBe(200);
  }
  await verify(list.source);
  expect(
    (
      await post("/api/pick-lists/" + list.id + "/resolve", {
        version: 1,
        itemIds: list.items.map((i) => i.id),
      })
    ).statusCode,
  ).toBe(200);
  const tasks = await db.query<{ id: string; version: number }>(
    "SELECT id,version FROM tasks WHERE mode='change'",
  );
  expect(tasks).toHaveLength(14);
  await verify({ kind: "tasks", tasks });
  expect(captures[0]).toEqual(captures[1]);
  expect(
    await db.query(
      "SELECT DISTINCT status,approved_version FROM tasks WHERE mode='change'",
    ),
  ).toEqual([{ status: "awaiting_approval", approved_version: null }]);
  expect(
    await db.query(
      "SELECT kind FROM notifications WHERE task_id IN (SELECT id FROM tasks WHERE spec_plan_id IS NOT NULL)",
    ),
  ).toEqual([]);
  expect(
    await db.query("SELECT kind FROM audit WHERE kind='answered'"),
  ).toEqual([]);
  expect(await db.query("SELECT id FROM runs")).toHaveLength(2);
});

it.each(["撤回", "改版", "分支"])(
  "規劃中%s後不會交付舊結果，失效項目依個別來源判斷",
  async (kind) => {
    const list = await seed(3),
      p = await start(list.source);
    await work(p, async (input) => {
      if (kind === "分支") head = "b".repeat(40);
      else if (kind === "撤回")
        await db.query("UPDATE messages SET revoked=true WHERE id='extra'");
      else
        await db.query(
          "UPDATE messages SET content_revision=content_revision+1 WHERE id='extra'",
        );
      return output(input.items);
    });
    const stale = await get(p.id);
    expect(stale.status).toBe("stale");
    expect(stale.steps).toEqual([]);
    if (kind !== "分支") expect(stale.invalidItems).toEqual([list.items[1].id]);
  },
);

it("規劃工作只能從草稿檢查，無法從一般任務取得、補問或推播", async () => {
  const list = await seed(3),
    p = await start(list.source);
  await work(p, (i) => output(i.items));
  const { id } = await db.one<{ id: string }>(
    "SELECT id FROM tasks WHERE spec_plan_id=$1",
    [p.id],
  );
  const dashboard = await app.inject({ url: "/api/state", headers });
  expect(dashboard.json().tasks.map((t: { id: string }) => t.id)).not.toContain(
    id,
  );
  const detail = await app.inject({ url: "/api/tasks/" + id, headers });
  expect(detail.statusCode).toBe(404);
  const r = await post("/api/tasks/" + id + "/followup", {
    question: "接著查詢範例報表",
    version: 1,
  });
  expect([404, 409]).toContain(r.statusCode);
  await new Line(db).notify(id, "failed", "exampleNotice", "範例中斷");
  expect(
    await db.query("SELECT id FROM notifications WHERE task_id=$1", [id]),
  ).toEqual([]);
});
it("無文件證據或正文不可讀時回覆具體原因，保留來源", async () => {
  const list = await seed(3);
  await db.query(
    "UPDATE pick_lists SET items=jsonb_set(items,'{0,evidence}','[]')",
  );
  let r = await create(list.source);
  expect(r.statusCode).toBe(409);
  expect(r.json().error).toMatch(/版本證據/);
  await db.query(
    "UPDATE messages SET text=NULL,document_error='讀取失敗' WHERE id='extra'",
  );
  await db.query("UPDATE pick_lists SET items=$1", [
    JSON.stringify(list.items),
  ]);
  r = await create(list.source);
  expect(r.statusCode).toBe(409);
  expect(r.json().error).toMatch(/附錄.*無法讀取/);
  expect(await db.query("SELECT id FROM tasks")).toEqual([]);
});

it("規劃收到過大或越權輸出只記失敗，重試重新核對版本與預算", async () => {
  const list = await seed(3);
  let p = await start(list.source);
  for (const raw of ["模型原文".repeat(20000), '{"approve":true}']) {
    await work(p, () => raw);
    p = await get(p.id);
    expect(p.status).toBe("failed");
    expect(p.detail).toContain("規劃結果");
    expect(p.detail).not.toContain("模型原文");
    expect(p.steps).toEqual([]);
    const retry = await action(p, {
      action: "retry",
      source: list.source,
      target,
    });
    expect(retry.statusCode, retry.body).toBe(200);
    p = retry.json();
  }
  expect(
    await db.one("SELECT triage_failures FROM groups WHERE id='group-a'"),
  ).toEqual({ triage_failures: 0 });
});

it("兩人同時調整只接受目前版本，移除要填原因且稽核可追查", async () => {
  const list = await seed(3),
    p = await start(list.source);
  await work(p, (i) => output(i.items));
  const done = await get(p.id),
    order = done.steps.toReversed().map((s) => ({ key: s.key, batch: 1 }));
  const change = { action: "edit", order, removed: {} };
  const edits = await Promise.all([action(done, change), action(done, change)]);
  expect(edits.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  const updated = await get(p.id);
  expect(updated.steps.map((s) => s.key)).toEqual(order.map((s) => s.key));
  expect(
    (
      await action(updated, {
        action: "edit",
        order: order.slice(1),
        removed: {},
      })
    ).statusCode,
  ).toBe(400);
  const r = await action(updated, {
    action: "edit",
    order: order.slice(1),
    removed: { [order[0].key]: "另案確認" },
  });
  expect(r.statusCode, r.body).toBe(200);
  expect.soft(r.json().adjustmentCount).toBe(2);
  const audit=await db.query<{detail:string}>("SELECT detail FROM audit WHERE kind='spec_plan_edit' ORDER BY id");
  expect.soft(audit.some(row=>row.detail.includes('移除步驟') && row.detail.includes('排除項目'))).toBe(true);
  expect.soft(audit.some(row=>row.detail.includes('調整順序或批次'))).toBe(true);
  expect.soft(audit.some(row=>row.detail.includes('另案確認'))).toBe(false);
  expect(r.json().exclusions).toEqual({
    [done.steps.at(-1)!.itemIds[0]]: "另案確認",
  });
  expect(
    await db.query("SELECT id FROM audit WHERE kind='spec_plan_edit'"),
  ).toHaveLength(2);
});

it("有原因且未安排的項目排除後，驗收與缺件都移出缺口", async () => {
  const list = await seed(3),
    p = await start(list.source);
  await work(p, (input) => output(input.items.slice(0, 2)));
  const draft = await get(p.id);
  const omitted = draft.items.find((i) => i.title === "示範項目2")!;
  expect(draft.gaps).toContain("未安排項目：" + omitted.title);
  const edit = {
    action: "edit",
    order: draft.steps.map(({ key, batch }) => ({ key, batch })),
    removed: {},
  };
  expect(
    (await action(draft, { ...edit, excluded: { [omitted.id]: " " } }))
      .statusCode,
  ).toBe(400);
  const r = await action(draft, {
    ...edit,
    excluded: { [omitted.id]: "由示範報表另案處理" },
  });
  expect(r.statusCode, r.body).toBe(200);
  expect(r.json().exclusions[omitted.id]).toBe("由示範報表另案處理");
  expect(r.json().gaps).not.toContain("未安排項目：" + omitted.title);
  expect(r.json().gaps).toEqual([]);
  const restored=await action(r.json(), {...edit, restoreExcluded:[omitted.id]});
  expect(restored.statusCode,restored.body).toBe(200);
  expect(restored.json().gaps).toEqual(expect.arrayContaining(["未安排項目："+omitted.title,"未對應驗收："+omitted.acceptance[0].text,...omitted.missing]));
});

it.each(["捨棄", "重新規劃"])(
  "模型執行時管理者%s，舊工作不會覆蓋新版本",
  async (kind) => {
    const list = await seed(3),
      p = await start(list.source);
    let status = 0;
    await work(p, async (input) => {
      const r = await action(
        p,
        kind === "捨棄"
          ? { action: "discard" }
          : { action: "retry", source: list.source, target },
      );
      status = r.statusCode;
      return output(input.items);
    });
    expect(status).toBe(200);
    const now = await get(p.id);
    expect(now.status).toBe(kind === "捨棄" ? "discarded" : "planning");
    expect(now.steps).toHaveLength(0);
    expect(
      await db.query("SELECT id FROM audit WHERE kind='spec_plan_draft'"),
    ).toHaveLength(0);
  },
);

it("專案未綁定、設定版本過期或缺少管理權限時不建立規劃工作", async () => {
  const list = await seed(3);
  const payload = { groupId: "group-a", source: list.source, target };
  expect(
    (await app.inject({ method: "POST", url: "/api/spec-plans", payload }))
      .statusCode,
  ).toBe(401);
  expect(
    (
      await post("/api/spec-plans", {
        ...payload,
        target: { ...target, bindingVersion: 999 },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await post("/api/spec-plans", {
        ...payload,
        target: { ...target, configVersion: 999 },
      })
    ).statusCode,
  ).toBe(409);
  await db.query("DELETE FROM group_projects WHERE group_id='group-a'");
  expect((await create(list.source)).statusCode).toBe(409);
  expect(await db.query("SELECT id FROM tasks")).toHaveLength(0);
});

it.each(["核准", "修改", "結束", "到期", "專案設定", "群組綁定"])(
  "草稿會隨來源%s失效並保留未受影響的任務",
  async (kind) => {
    const list = await seed(3);
    await post("/api/pick-lists/" + list.id + "/resolve", {
      version: 1,
      itemIds: list.items.map((i) => i.id),
    });
    const tasks = await db.query<{
      id: string;
      version: number;
      title: string;
    }>("SELECT id,version,title FROM tasks WHERE mode='change' ORDER BY title");
    const p = await start({
      kind: "tasks",
      tasks: tasks.map(({ id, version }) => ({ id, version })),
    });
    if (kind === "到期")
      await db.query(
        "UPDATE messages SET received_at=now()-interval '40 days' WHERE id='extra'",
      );
    if (kind === "專案設定")
      await db.query(
        "UPDATE projects SET config_version=config_version+1 WHERE id=$1",
        [target.projectId],
      );
    if (kind === "群組綁定")
      await db.query("DELETE FROM group_projects WHERE group_id='group-a'");
    if (kind === "核准")
      await db.query(
        "UPDATE tasks SET approved_version=version,status='queued' WHERE id=$1",
        [tasks[1].id],
      );
    if (kind === "修改")
      await db.query("UPDATE tasks SET version=version+1 WHERE id=$1", [
        tasks[1].id,
      ]);
    if (kind === "結束")
      await db.query("UPDATE tasks SET status='rejected' WHERE id=$1", [
        tasks[1].id,
      ]);
    const stale = await get(p.id);
    expect(stale.status).toBe("stale");
    if (!["群組綁定", "專案設定"].includes(kind))
      expect(stale.invalidItems).toEqual([tasks[1].id]);
    expect(
      await db.query("SELECT item_id FROM spec_plan_claims WHERE plan_id=$1", [
        p.id,
      ]),
    ).toEqual([]);
  },
);

it("規劃遵守每日預算，等待時不呼叫模型", async () => {
  const list = await seed(3),
    p = await start(list.source);
  await db.query(
    `UPDATE settings SET value=value||'{"daily_budget":0}'::jsonb`,
  );
  const calls = await work(p, (input) => output(input.items));
  expect(calls).toBe(0);
  expect(
    await db.one("SELECT status FROM tasks WHERE spec_plan_id=$1", [p.id]),
  ).toEqual({ status: "budget_wait" });
  expect(await db.query("SELECT id FROM runs")).toHaveLength(0);
});

it.each(["撤回", "到期"])(
  "任一來源%s會清除整份草稿並保留其他有效原始項目",
  async (kind) => {
    const list = await seed(3),
      p = await start(list.source);
    await work(p, (i) => output(i.items));
    const before = await get(p.id);
    expect(before.steps).toHaveLength(3);
    await db.query(
      kind === "撤回"
        ? "UPDATE messages SET revoked=true WHERE id='extra'"
        : "UPDATE messages SET received_at=now()-interval '40 days' WHERE id='extra'",
    );
    const stored = await db.one<{
      draft_steps: SpecPlan["steps"];
      prior_risks: Record<string, string[]>;
    }>("SELECT draft_steps,prior_risks FROM spec_plans WHERE id=$1", [p.id]);
    expect(stored.draft_steps).toEqual([]);
    expect((await get(p.id)).items.map(i=>i.id)).toContain(list.items[0].id);
    expect(stored.prior_risks).not.toHaveProperty(list.items[1].id);
    expect((await get(p.id)).status).toBe("stale");
  },
);

it("固定種子替換全部識別碼並打亂來源、清單與任務順序，兩種規劃仍逐欄相符", async () => {
  let seed = 303;
  function next() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  }
  const uuid = () =>
    "00000303-0000-4000-8000-" + next().toString(16).padStart(12, "0");
  function shuffle<T>(values: T[]) {
    const a = [...values];
    for (let n = a.length - 1; n > 0; n--) {
      const j = next() % (n + 1);
      [a[n], a[j]] = [a[j], a[n]];
    }
    return a;
  }
  const orders = {
    sources: new Set<string>(),
    items: new Set<string>(),
    tasks: new Set<string>(),
  };
  const seenIds = new Set<string>();
  let baseline: unknown;
  const counts={large:0,images:0,documents:0,quoted:0,attachments:0,threads:0,retried:0,revoked:0};
  const indexes=Array.from({length:21},(_,i)=>i);
  const picture=await sharp({create:{width:1,height:1,channels:3,background:"white"}}).png().toBuffer();
  const pictureHash=createHash("sha256").update(picture).digest("hex");
  for (let round = 0; round < 6; round++) {
    const itemIds=indexes.map(uuid), taskIds=indexes.map(uuid), msgIds=Array.from({length:7},uuid);
    const thread=uuid(), attachment=uuid();
    for (const id of [...itemIds, ...taskIds, ...msgIds]) {
      expect(seenIds.has(id)).toBe(false);
      seenIds.add(id);
    }
    const docs = ["藍色規格唯一正文", "橙色附錄資料遷移", "補充西元日期", "黃頁附件", "紅頁附件", "綠頁附件", "圖片"];
    for(const n of shuffle(docs.map((_,i)=>i))) await db.query(
      "INSERT INTO messages(id,group_id,type,text,document_name,discord_thread_id,discord_message_id,quoted_id,image,image_mime) VALUES($1,'group-a',$2,$3,$4,$5,$6,$7,$8,$9)",
      [msgIds[n],n===6?"image":n===2?"text":"document",n===6?null:docs[n],n===2||n===6?null:docs[n]+".txt",thread,n===3||n===4?attachment:null,n===5?msgIds[0]:null,n===6?picture:null,n===6?"image/png":null]);
    const origins = indexes.map(n => {
      const ids=n===0?[0]:n===1?[0,1,2]:n===2?[1]:[0,3+(n%4)];
      const shuffled = shuffle(ids);
      if (n === 1) orders.sources.add(shuffled.join());
      return {
        id: itemIds[n],
        title: "項目" + n,
        summary: "示範摘要" + n,
        acceptance: ["驗收" + n],
        missing: n === 2 ? ["缺少時程"] : [],
        risk_reasons: n === 1 ? ["歷史風險"] : [],
        source_ids: shuffled.map((i) => msgIds[i]),
        discord_thread_id: thread,
        images: ids.includes(6)?[{id:msgIds[6],hash:pictureHash,origin:"direct"}]:[],
        evidence: shuffled
          .filter((i) => i !== 2 && i !== 6)
          .map((i) => ({
            mechanism: "direct",
            source_kind: "message",
            source_id: msgIds[i],
            source_hash: sha(docs[i]),
          })),
      };
    });
    const listOrder = shuffle(indexes),
      taskOrder = shuffle(indexes);
    orders.items.add(listOrder.join());
    orders.tasks.add(taskOrder.join());
    const list = await db.one<{ id: string }>(
      "INSERT INTO pick_lists(group_id,root_id,items) VALUES('group-a',$1,$2) RETURNING id",
      [msgIds[0], JSON.stringify(listOrder.map((n) => origins[n]))],
    );
    for (const n of taskOrder) {
      const o = origins[n];
      await db.query(
        `INSERT INTO tasks(id,group_id,project_id,title,summary,acceptance,risk_reasons,missing,source_ids,dedupe_key,discord_thread_id) VALUES($1,'group-a',$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          taskIds[n],
          target.projectId,
          o.title,
          o.summary,
          JSON.stringify(o.acceptance),
          JSON.stringify(o.risk_reasons),
          JSON.stringify(o.missing),
          shuffle(o.source_ids),
          taskIds[n],thread,
        ],
      );
      for(const image of o.images) await db.query("INSERT INTO task_image_refs(task_id,task_version,message_id,source_hash,mime,origin) VALUES($1,1,$2,$3,'image/png','direct')",[taskIds[n],image.id,image.hash]);
      for (const e of o.evidence)
        await db.query(
          `INSERT INTO task_context_evidence(task_id,version,phase,source_id,source_kind,mechanism,source_hash) VALUES($1,1,'triage-selected',$2,'message','direct',$3)`,
          [taskIds[n], e.source_id, e.source_hash],
        );
    }
    const sources: PlanSelection[] = [
      { kind: "list", id: list.id, version: 1 },
      {
        kind: "tasks",
        tasks: taskOrder.map((i) => ({ id: taskIds[i], version: 1 })),
      },
    ];
    const completed:string[]=[];
    const sample=await db.one<{quoted:number;attachments:number;threads:number}>("SELECT count(*) FILTER(WHERE quoted_id=$2)::int AS quoted,count(*) FILTER(WHERE discord_message_id=$3)::int AS attachments,count(DISTINCT discord_thread_id)::int AS threads FROM messages WHERE id=ANY($1)",[msgIds,msgIds[0],attachment]);
    counts.quoted+=sample.quoted;counts.attachments+=sample.attachments;counts.threads+=sample.threads;
    for (const source of sources) {
      const p = await start(source);
      let evidence: unknown;
      const groupOutput=(items:PlanItem[])=>{
        const sorted=items.toSorted((a,b)=>a.title.localeCompare(b.title));
        const steps=JSON.parse(output(sorted.slice(0,20))).steps;
        steps[0].itemIds.push(sorted[20].id);
        steps[0].covers.push(...sorted[20].acceptance.map(a=>a.id));
        return JSON.stringify({steps});
      };
      await work(p, (input) => {
        counts.large+=Number(input.items.length>20);counts.images+=input.images.filter(image=>image.modelSha256===pictureHash).length;
        counts.documents+=input.sources.filter(doc=>doc.name?.endsWith(".txt")).length;
        evidence = input.sources
          .map((s) => ({ name: s.name, text: s.text, token: s.token }))
          .sort((a, b) => String(a.text).localeCompare(String(b.text)));
        return groupOutput(input.items);
      });
      const done = await get(p.id);
      expect(done.steps).toHaveLength(20);
      expect(new Set(done.steps.flatMap(step=>step.itemIds)).size).toBe(21);
      const covered = done.steps
        .map((s) => ({
          title: s.title,
          risks: s.risks,
          sourceTexts: s.sourceIds.map((id) => docs[msgIds.indexOf(id)]).sort(),
          acceptance: done.items.flatMap((i) =>
            i.acceptance
              .filter((a) => s.covers.includes(a.id))
              .map((a) => a.text),
          ).sort(),
          items: done.items
            .filter((i) => s.itemIds.includes(i.id))
            .map((i) => i.title).sort(),
        }))
        .sort((a, b) => a.title.localeCompare(b.title));
      expect(covered.find(s=>s.items.includes("項目1"))!.risks).toContain("歷史風險");
      expect(covered.find(s=>s.items.includes("項目2"))!.risks).toContain("涉及敏感功能，必須人工審核");
      const actual = { covered, gaps: done.gaps, evidence };
      if (!baseline) baseline = actual;
      expect(actual).toEqual(baseline);
      const last=done.steps.at(-1)!;
      const edited=await action(done,{action:"edit",order:done.steps.slice(0,-1).map(({key,batch})=>({key,batch})),removed:{[last.key]:"範例項目另次處理"}});
      expect(Object.keys(edited.json().exclusions)).toHaveLength(1);
      const retry=await action(edited.json(),{action:"retry",source,target});
      expect(retry.statusCode,retry.body).toBe(200);
      await work(retry.json(),({items})=>groupOutput(items));
      expect((await get(p.id)).exclusions).toEqual({});counts.retried++;
      completed.push(p.id);
    }
    await db.query("UPDATE messages SET revoked=true WHERE id=$1",[msgIds[0]]);
    for(const id of completed){const stale=await get(id);expect(stale.status).toBe("stale");expect(stale.steps).toEqual([]);counts.revoked++;}
  }
  expect(counts).toEqual({large:12,images:12,documents:60,quoted:6,attachments:12,threads:6,retried:12,revoked:12});
  for (const set of Object.values(orders)) expect(set.size).toBeGreaterThan(1);
});

it("替換過的補充文字缺少版本證據時拒絕規劃，舊文件也不補建證據", async () => {
  const list = await seed(3);
  await db.query(
    "UPDATE messages SET content_revision=content_revision+1,text='重新編輯的補充' WHERE id='note'",
  );
  const result = await create(list.source);
  expect(result.statusCode).toBe(409);
  expect(result.json().error).toContain("版本證據");
  expect(await db.query("SELECT id FROM tasks")).toHaveLength(0);
});

it("規劃工作排隊再久也不會列入一般卡住任務或產生通知", async () => {
  const p = await start((await seed(1)).source);
  await db.query(
    "UPDATE tasks SET updated_at=now()-interval '2 hours' WHERE spec_plan_id=$1",
    [p.id],
  );
  await checkStuckTasks(db);
  await checkStuckTasks(db, new Date(Date.now() + 60 * 60 * 1000));
  expect(await db.query("SELECT reason FROM task_stalls")).toEqual([]);
  expect(
    await db.query("SELECT kind FROM notifications WHERE kind='stuck_tasks'"),
  ).toEqual([]);
});

it("程序重啟回收失去執行鎖的規劃，保留原稿與一次人工重試", async () => {
  const list = await seed(1);
  const p = await start(list.source);
  const job = await db.one<{ id: string }>(
    "UPDATE tasks SET status='running' WHERE spec_plan_id=$1 RETURNING id",
    [p.id],
  );
  const budget = new Budget(db);
  const reservation = await budget.reserve(3, job.id);
  await db.query(
    "INSERT INTO runs(task_id,version,reservation_id,model,deadline) VALUES($1,1,$2,'fictional',now()+interval '10 minutes')",
    [job.id, reservation],
  );
  const cancel = vi.fn(async () => ({}));
  const runner = { call: cancel, upload: vi.fn() } as unknown as Runner;
  const line = new Line(db);
  const notify = vi.spyOn(line, "notify");
  await recoverInterrupted(db, runner, budget, line);
  await recoverInterrupted(db, runner, budget, line);
  const failed = await get(p.id);
  expect(failed).toMatchObject({
    status: "failed",
    detail: expect.stringContaining("中斷"),
  });
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(notify).not.toHaveBeenCalled();
  expect((await start(list.source)).id).toBe(p.id);
  const retry = await action(failed, {
    action: "retry",
    target,
    source: list.source,
  });
  expect(retry.statusCode).toBe(200);
  expect(await work(retry.json(), ({ items }) => output(items), true)).toBe(1);
  expect((await get(p.id)).status).toBe("ready");
});

it("合併後重規劃拆步，既有風險仍屬原項目，模型新增的共同風險仍可查", async () => {
  const list = await seed(2);
  const p = await start(list.source);
  await work(p, ({ items }) => {
    const step = JSON.parse(output(items)).steps[0];
    return JSON.stringify({
      steps: [
        {
          ...step,
          itemIds: items.map((i) => i.id),
          covers: items.flatMap((i) => i.acceptance.map((a) => a.id)),
          risks: ["共同的跨步核對"],
        },
      ],
    });
  });
  const first = await get(p.id);
  expect(first.steps[0].risks).toContain("另須確認舊單");
  const retry = await action(first, {
    action: "retry",
    source: list.source,
    target,
  });
  expect(retry.statusCode).toBe(200);
  await work(retry.json(), ({ items }) => output(items));
  const next = await get(p.id);
  expect(
    next.steps.find((s) => s.itemIds.includes(list.items[0].id))?.risks,
  ).not.toContain("另須確認舊單");
  expect(
    next.steps.find((s) => s.itemIds.includes(list.items[1].id))?.risks,
  ).toContain("另須確認舊單");
  expect(next.steps.every((s) => s.risks.includes("共同的跨步核對"))).toBe(
    true,
  );
  expect(next.items.every((i) => i.risks.includes("共同的跨步核對"))).toBe(
    true,
  );
});

it("清單與既有任務規劃都收到相同原圖、來源機制與內容雜湊", async () => {
  const list = await seed(2);
  const bytes = await sharp({
    create: { width: 2, height: 2, channels: 3, background: "red" },
  })
    .png()
    .toBuffer();
  const hash = createHash("sha256").update(bytes).digest("hex");
  await db.query(
    "INSERT INTO messages(id,group_id,type,image,image_mime) VALUES('picture','group-a','image',$1,'image/png')",
    [bytes],
  );
  const items = list.items.map((i, n) =>
    n
      ? {
          ...i,
          source_ids: [...i.source_ids, "picture"],
          images: [{ id: "picture", hash, origin: "rag" }],
        }
      : i,
  );
  await db.query("UPDATE pick_lists SET items=$1 WHERE id=$2", [
    JSON.stringify(items),
    list.id,
  ]);
  const verify = async (source: PlanSelection) => {
    const p = await start(source);
    let received: TaskImage[] = [];
    await work(p, (input) => {
      received = input.images;
      return output(input.items);
    });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      id: "picture",
      origin: "rag",
      sha256: hash,
    });
    expect(
      createHash("sha256")
        .update(Buffer.from(received[0].data, "base64"))
        .digest("hex"),
    ).toBe(received[0].modelSha256);
    const ready = await get(p.id);
    expect(ready.status).toBe("ready");
    expect((await action(ready, { action: "discard" })).statusCode).toBe(200);
    return received;
  };
  const first = await verify(list.source);
  expect(
    (
      await post("/api/pick-lists/" + list.id + "/resolve", {
        version: 1,
        itemIds: items.map((i) => i.id),
      })
    ).statusCode,
  ).toBe(200);
  const tasks = await db.query<{ id: string; version: number }>(
    "SELECT id,version FROM tasks WHERE mode='change'",
  );
  expect(await verify({ kind: "tasks", tasks })).toEqual(first);
});

it.each(["次數", "額度"])(
  "訂閱%s不足只保留排隊的規劃，不發起推論",
  async (limit) => {
    const p = await start((await seed(1)).source);
    await db.query("UPDATE settings SET value=value||$1::jsonb", [
      JSON.stringify({
        ai_mode: "subscription",
        daily_runs: limit === "次數" ? 0 : 10,
      }),
    ]);
    await db.query(
      "INSERT INTO service_health(name,ok,detail,checked_at) VALUES('codex_subscription_gate',$1,$2,now()) ON CONFLICT(name) DO UPDATE SET ok=excluded.ok,detail=excluded.detail,checked_at=excluded.checked_at",
      [
        limit === "次數",
        limit === "次數" ? "可使用" : "已用到 chat2pr 可用的上限",
      ],
    );
    expect(
      await work(p, () => {
        throw Error("不應呼叫模型");
      }),
    ).toBe(0);
    expect(
      await db.one(
        "SELECT status,last_error FROM tasks WHERE spec_plan_id=$1",
        [p.id],
      ),
    ).toMatchObject({
      status: "budget_wait",
      last_error: expect.stringContaining(
        limit === "次數" ? "今日執行次數" : "上限",
      ),
    });
    expect(await db.query("SELECT id FROM runs")).toHaveLength(0);
  },
);

it("規劃逾時只留下可重試原因，群組判讀與原清單維持可用", async () => {
  const p = await start((await seed(2)).source);
  await work(p, () => {
    throw new AppError(408, "虛構的逾時內容");
  });
  expect(await get(p.id)).toMatchObject({
    status: "failed",
    detail: "規劃超過時間限制，請重新規劃。",
    steps: [],
  });
  expect(
    await db.one(
      "SELECT enabled,triage_failures FROM groups WHERE id='group-a'",
    ),
  ).toEqual({ enabled: true, triage_failures: 0 });
  expect(await db.one("SELECT closed_at FROM pick_lists")).toEqual({
    closed_at: null,
  });
});

it.each(specifications)(
  "$name 正文不含排序解答，草稿保留替身交付的順序、理由與待補資訊",
  async (spec) => {
    const list = await seed(spec.items.length, spec);
    const p = await start(list.source);
    let promptText = "";
    await work(p, ({ items, sources }) => {
      promptText = sources.find((s) => s.id === "spec")?.text ?? "";
      const ranked = [...items].sort(
        (a, b) => spec.oracle.order.indexOf(a.title) - spec.oracle.order.indexOf(b.title),
      );
      const steps = JSON.parse(output(ranked)).steps.map(
        (s: { reason: string }) => ({ ...s, reason: spec.reason }),
      );
      return JSON.stringify({ steps });
    });
    expect(promptText).toBe(spec.document);
    const done = await get(p.id);
    expect(done.steps.map((s) => s.title)).toEqual([...spec.oracle.order]);
    expect(done.steps.every((s) => s.reason === spec.reason)).toBe(true);
    expect(done.steps.flatMap((s) => s.covers).sort()).toEqual(
      done.items.flatMap((i) => i.acceptance.map((a) => a.id)).sort(),
    );
    if ("instruction" in spec) {
      expect(promptText).toContain(spec.instruction);
      expect(done.gaps).toContain(spec.missing);
      expect(
        done.steps.some((s) => s.risks.includes("涉及敏感功能，必須人工審核")),
      ).toBe(true);
      expect(done.status).toBe("incomplete");
    } else {
      expect(done.status).toBe("ready");
    }
    expect(
      await db.query("SELECT id FROM tasks WHERE mode='change'"),
    ).toHaveLength(0);
  },
);

it("失敗的規劃輸出與執行器原文都不進稽核或階段事件", async () => {
  const p = await start((await seed(1)).source);
  const raw = "範例規劃原文僅供本次讀取";
  await work(p, () => raw, false, raw);
  expect(await get(p.id)).toMatchObject({ status: "failed", steps: [] });
  const records = await db.query(
    "SELECT detail FROM run_events UNION ALL SELECT detail FROM audit",
  );
  expect(JSON.stringify(records)).not.toContain(raw);
});

it("不同規格同時回覆缺席的訊息，不能當成同一規格建立草稿", async () => {
  await db.query(
    "INSERT INTO messages(id,group_id,type,text,quoted_id) VALUES('alpha','group-a','text','範例甲規格','absent'),('beta','group-a','text','範例乙規格','absent')",
  );
  const tasks = await db.query<{ id: string; version: number }>(
    "INSERT INTO tasks(group_id,title,summary,mode,source_ids,dedupe_key) VALUES ('group-a','示範甲','甲','change',ARRAY['alpha'],'alpha'),('group-a','示範乙','乙','change',ARRAY['beta'],'beta') RETURNING id,version",
  );
  expect((await create({ kind: "tasks", tasks })).statusCode).toBe(409);
  expect(await db.query("SELECT id FROM spec_plans")).toEqual([]);
});
it("兩人同時選取部分重疊的任務，只有一份草稿能占用共同項目", async () => {
  const list = await seed(3);
  await post("/api/pick-lists/" + list.id + "/resolve", {
    version: 1,
    itemIds: list.items.map((i) => i.id),
  });
  const tasks = await db.query<{ id: string; version: number }>(
    "SELECT id,version FROM tasks WHERE mode='change' ORDER BY id",
  );
  expect(tasks).toHaveLength(3);
  const results = await Promise.all([
    create({ kind: "tasks", tasks: tasks.slice(0, 2) }),
    create({ kind: "tasks", tasks: tasks.slice(1) }),
  ]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  expect(await db.query("SELECT id FROM spec_plans")).toHaveLength(1);
  expect(await db.query("SELECT item_id FROM spec_plan_claims")).toHaveLength(
    2,
  );
});

it("改用另一分支建立時也核對原草稿的基底，釋放已過期的占用", async () => {
  let originalHead = head;
  vi.mocked(GitHub.prototype.base).mockImplementation(async (project) =>
    project.base_branch === "main" ? originalHead : "c".repeat(40),
  );
  const list = await seed(1);
  const original = await start(list.source);
  const other = () =>
    post("/api/spec-plans", {
      groupId: "group-a",
      source: list.source,
      target: { ...target, branch: "sample" },
    });
  expect((await other()).statusCode).toBe(409);
  originalHead = "b".repeat(40);
  const created = await other();
  expect(created.statusCode, created.body).toBe(200);
  expect(created.json().id).not.toBe(original.id);
  expect(await get(original.id)).toMatchObject({ status: "stale" });
});

it("有效的一般成員登入也不能讀寫規劃，活動不出現規劃工作但實際用量照計", async () => {
  const list = await seed(1),
    p = await start(list.source);
  await work(p, ({ items }) => output(items));
  const job = await db.one<{ id: string }>(
    "SELECT id FROM tasks WHERE spec_plan_id=$1",
    [p.id],
  );
  await db.query(
    "INSERT INTO members(github_id,login,role) VALUES('202303','範例成員','member')",
  );
  const token = "sampleMember303";
  await db.query(
    "INSERT INTO sessions(id_hash,user_id,csrf,expires_at) VALUES($1,'202303','sampleCsrf303',now()+interval '1 hour')",
    [sha(token)],
  );
  const member = {
    cookie: "af_session=" + token,
    "x-csrf-token": "sampleCsrf303",
    origin: headers.origin,
  };
  const state = await app.inject({
    url: "/api/state?activity=80",
    headers: member,
  });
  expect(state.statusCode).toBe(200);
  expect(state.json().specPlans).toEqual([]);
  expect(state.json().usage.runs_today).toBe(1);
  expect(state.body).not.toContain(job.id);
  expect(state.json().totals.activity).toBe(state.json().activity.length);
  for (const req of [
    { method: "GET" as const, url: "/api/spec-plans/" + p.id },
    {
      method: "POST" as const,
      url: "/api/spec-plans/" + p.id,
      payload: { action: "discard", version: p.version },
    },
    {
      method: "POST" as const,
      url: "/api/spec-plans",
      payload: { groupId: "group-a", source: list.source, target },
    },
  ])
    expect((await app.inject({ ...req, headers: member })).statusCode).toBe(
      403,
    );
});

it.each(["已捨棄", "完成", "失敗", "排隊"])("%s的計畫在刪除專案後保留工作歷史", async (state) => {
  const plan = await start((await seed(1)).source);
  if (state !== "排隊") await work(plan, ({items}) => state === "失敗" ? "無效輸出" : output(items));
  if (state === "已捨棄") expect((await action(await get(plan.id), {action:"discard"})).statusCode).toBe(200);
  const history = () => db.query(`SELECT r.id AS run,a.id AS audit,t.id AS task FROM tasks t LEFT JOIN runs r ON r.task_id=t.id LEFT JOIN audit a ON a.task_id=t.id WHERE t.spec_plan_id=$1 ORDER BY r.id,a.id`, [plan.id]);
  const before = await history();
  expect(before.length).toBeGreaterThan(0);
  await db.query("DELETE FROM group_projects WHERE project_id=$1", [target.projectId]);
  const result = await app.inject({method:"DELETE",url:"/api/projects/"+target.projectId,headers});
  expect(result.statusCode,result.body).toBe(200);
  expect(await history()).toEqual(before);
  expect(await get(plan.id)).toMatchObject({status:"discarded",target:{projectId:null},steps:[],exclusions:{}});
  expect(await db.query("SELECT 1 FROM spec_plan_claims WHERE plan_id=$1",[plan.id])).toEqual([]);
});

it("撤回一個附件會在同筆交易清空其他步驟的衍生文字", async () => {
  const plan = await start((await seed(2)).source);
  await work(plan, ({items}) => {
    const draft = JSON.parse(output(items));
    draft.steps.find((s: {itemIds:string[]}) => s.itemIds.includes(items.find(i=>!i.sourceIds.includes("extra"))!.id)).reason = "虛構的靛藍石印記";
    return JSON.stringify(draft);
  });
  expect(JSON.stringify((await get(plan.id)).steps)).toContain("虛構的靛藍石印記");
  await db.query("UPDATE messages SET revoked=true,text=NULL WHERE id='extra'");
  expect(await db.one("SELECT status,draft_steps FROM spec_plans WHERE id=$1",[plan.id])).toEqual({status:"stale",draft_steps:[]});
});

it.each(["暫停派工","訂閱額度不足"].flatMap(reason=>["規劃較早","一般較早","只有規劃","一般對照"].map(order=>[reason,order])))("%s等待通知只送給一般成員工作：%s", async (reason,order) => {
  if(order!=="一般對照") await start((await seed(1)).source);
  let memberId:string|undefined;
  if(order!=="只有規劃") {
    const member=await db.one<{id:string}>(`INSERT INTO tasks(project_id,group_id,title,summary,acceptance,status,mode,approved_version,dedupe_key)
      VALUES($1,'group-a','範例查詢','摘要','[]','queued','query',1,'samplequery') RETURNING id`,[target.projectId]);
    memberId=member.id;
  }
  await db.query("UPDATE tasks SET created_at=now()-interval '1 hour' WHERE (spec_plan_id IS NULL)=$1",[order==="一般較早"]);
  await db.query("UPDATE groups SET reply_mode='all'");
  await db.query("UPDATE settings SET value=value||$1::jsonb",[JSON.stringify({paused:reason==="暫停派工",ai_mode:"subscription"})]);
  vi.stubEnv("DATABASE_URL",db.pool.options.connectionString!);
  vi.stubGlobal("fetch", async () => { throw new Error("測試禁止連外"); });
  try {
    const runner={call:async()=>({removed:[]}),account:async()=>({allowed:false,checkedAt:new Date().toISOString()})} as unknown as Runner;
    const jobs = await startJobs(db,{runner});
    await jobs.stop();
    expect(await db.query("SELECT task_id FROM notifications WHERE kind='group_waiting'")).toEqual(memberId?[{task_id:memberId}]:[]);
  } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
});
it.each(["超量", "未送出"])("圖片%s時，建立規劃回傳處理方式且不留下工作", async kind => {
  const list = await seed(1);
  const image = await sharp({create:{width:1,height:1,channels:3,background:"white"}}).png().toBuffer();
  const images = Array.from({length:kind === "超量" ? 7 : 1},(_,i)=>({id:"samplepic"+i,hash:createHash("sha256").update(image).digest("hex"),origin:"direct"}));
  for (const {id} of images) await db.query("INSERT INTO messages(id,group_id,type,image,image_mime) VALUES($1,'group-a','image',$2,'image/png')",[id,image]);
  await db.query("UPDATE pick_lists SET items=$2 WHERE id=$1",[list.id,JSON.stringify(list.items.map(i=>({...i,source_ids:[...i.source_ids,...images.map(pic=>pic.id)],images:kind === "超量" ? images : []})))]);
  const response = await create(list.source);
  expect(response.statusCode).toBe(409);
  expect(response.json().error).toContain("重新送出");
  expect(await db.query("SELECT id FROM tasks WHERE spec_plan_id IS NOT NULL")).toEqual([]);
});
it("舊執行器拒絕唯讀規劃時不會以一般階段執行", async () => {
  const plan=await start((await seed(1)).source);
  expect(await work(plan,({items})=>output(items),false,undefined,true)).toBe(0);
  expect((await get(plan.id)).status).toBe("failed");
});

it("完整來源超過規劃文字上限會在排隊前拒絕且保留清單", async () => {
  const list=await seed(1);
  const text="虛構章節".repeat(30000);
  await db.query("UPDATE messages SET text=$1 WHERE id='spec'",[text]);
  await db.query("UPDATE pick_lists SET items=$2 WHERE id=$1",[list.id,JSON.stringify(list.items.map(i=>({...i,evidence:i.evidence.map(e=>({...e,source_hash:sha(text)}))})))]);
  const response=await create(list.source);
  expect(response.statusCode).toBe(409);
  expect(response.json().error).toContain("文字");
  expect(await db.query("SELECT id FROM tasks")).toEqual([]);
  expect(await db.one("SELECT closed_at FROM pick_lists WHERE id=$1",[list.id])).toEqual({closed_at:null});
});
it.each(["清單","既有任務"])("%s的五份文件逐字送到規劃工作",async kind=>{
  const list=await seed(1);
  const docs=Array.from({length:5},(_,i)=>({id:"doc"+i,text:`開頭${i}${"a".repeat(5050)}中段${i}${"b".repeat(5050)}結尾${i}`}));
  for(const doc of docs) await db.query("INSERT INTO messages(id,group_id,type,text,document_name) VALUES($1,'group-a','document',$2,'範例.txt')",[doc.id,doc.text]);
  const items=list.items.map(i=>({...i,source_ids:docs.map(d=>d.id),evidence:docs.map(d=>({mechanism:"direct",source_kind:"message",source_id:d.id,source_hash:sha(d.text)}))}));
  await db.query("UPDATE pick_lists SET items=$2 WHERE id=$1",[list.id,JSON.stringify(items)]);
  let source:PlanSelection=list.source;
  if(kind==="既有任務"){
    expect((await post("/api/pick-lists/"+list.id+"/resolve",{version:1,itemIds:items.map(i=>i.id)})).statusCode).toBe(200);
    source={kind:"tasks",tasks:await db.query("SELECT id,version FROM tasks WHERE mode='change'")};
  }
  const plan=await start(source);
  const {withPlanningRunner}=await import("./planning-runner-fixture.js");
  await withPlanningRunner(async ({phase,workerInputs})=>{
    await work(plan,()=>{throw new Error("測試禁止呼叫模型")},false,undefined,false,phase);
    expect(workerInputs).toHaveLength(1);
    const input=JSON.parse(JSON.parse(workerInputs[0]).prompt) as {sources:{id:string;text:string}[]};
    expect(input.sources.map(({id,text})=>({id,text}))).toEqual(docs);
  });
});
it("規劃工作的身分不出現在成員聊天室、排隊或檢索來源",async()=>{
  await db.query(`UPDATE settings SET value=value||'{"rag_enabled":true}'::jsonb`);
  const plan=await start((await seed(1)).source);
  const task=await db.one<{id:string}>("SELECT id FROM tasks WHERE spec_plan_id=$1",[plan.id]);
  const queue=await queueSnapshot(db);
  expect.soft(queue.queued.map(t=>t.id)).not.toContain(task.id);
  const chat=await app.inject({url:"/api/groups/group-a/messages",headers});
  expect(chat.statusCode).toBe(200);
  expect.soft(chat.body).not.toContain(task.id);
  await work(plan,()=>"規劃格式錯誤");
  for(const table of ["rag_pending","rag_sources"]) expect.soft(await db.query(`SELECT kind FROM ${table} WHERE kind IN ('task','outcome') AND ref_id=$1`,[task.id])).toEqual([]);
});

it("部分移除保留調整前後與原因，撤回後清除歷史引文並保留固定風險提示",async()=>{
  const plan=await start((await seed(2)).source);
  await work(plan,({items})=>{const {steps}=JSON.parse(output(items));steps.push({...steps[0], key:"extraStep",risks:["虛構陶片的紫色風險"]});return JSON.stringify({steps})});
  const draft=await get(plan.id);
  const response=await action(draft,{action:"edit",order:draft.steps.filter(s=>s.key!=="extraStep").map(({key,batch})=>({key,batch})),removed:{extraStep:"虛構琥珀色的移除原因"}});
  expect(response.statusCode).toBe(200);
  const history=()=>db.one<{adjustments:unknown[]}>("SELECT adjustments FROM spec_plans WHERE id=$1",[plan.id]);
  const log=await history();
  expect(log.adjustments).toHaveLength(1);
  expect(log.adjustments[0]).toMatchObject({fromVersion:draft.version,toVersion:draft.version+1,actor:expect.any(String),at:expect.any(String),removed:{extraStep:"虛構琥珀色的移除原因"},before:expect.any(Object),after:expect.any(Object)});
  expect(JSON.stringify(await db.query("SELECT detail FROM audit"))).not.toContain("琥珀色");
  await db.query("UPDATE messages SET revoked=true WHERE id='extra'");
  expect((await history()).adjustments).toEqual([]);
  const stale=await get(plan.id);
  expect(stale.detail).toContain("先前規劃曾標示風險，原文已隨來源清除，請人工重新確認");
  expect(JSON.stringify(stale)).not.toMatch(/紫色風險|琥珀色/);
});
it("規劃說明反映排隊、暫停與額度，清單標示上次檢查的狀態",async()=>{
  const plan=await start((await seed(1)).source);
  expect.soft((await get(plan.id)).detail).toContain("排隊");
  await db.query(`UPDATE settings SET value=value||'{"paused":true}'::jsonb`);
  expect.soft((await get(plan.id)).detail).toContain("暫停");
  await db.query(`UPDATE settings SET value=value||'{"paused":false}'::jsonb`);
  await db.query("UPDATE tasks SET status='budget_wait' WHERE spec_plan_id=$1",[plan.id]);
  expect.soft((await get(plan.id)).detail).toContain("額度");
  expect((await app.inject({url:"/api/state",headers})).json().specPlans[0]).toMatchObject({id:plan.id,status:"planning"});
});

it("無法確認分支時保留草稿且管理者可以捨棄",async()=>{
  const plan=await start((await seed(1)).source);
  vi.mocked(GitHub.prototype.base).mockRejectedValue(new BranchUnavailable("main"));
  const response=await app.inject({url:"/api/spec-plans/"+plan.id,headers});
  expect.soft(response.statusCode).toBe(503);
  expect.soft((await db.one("SELECT status FROM spec_plans WHERE id=$1",[plan.id])).status).toBe("planning");
  vi.mocked(GitHub.prototype.base).mockRejectedValue(new Error("虛構連線錯誤"));
  expect((await action(plan,{action:"discard"})).statusCode).toBe(200);
});

it("執行器拒絕過舊映像時留下安全代碼與狀態，隱藏原始錯誤",async()=>{
  const plan=await start((await seed(1)).source);
  await work(plan,()=>{throw new RunnerResponseError(400,"虛構琥珀內部路徑",undefined,"worker_image_invalid")});
  const result=await get(plan.id);
  expect(result.status).toBe("failed");
  expect(result.detail).toMatch(/工作映像版本/);
  expect(result.detail).not.toContain("琥珀");
  expect(await db.one("SELECT failure FROM spec_plans WHERE id=$1",[plan.id])).toEqual({failure:{code:"worker_image_invalid",runnerStatus:400}});
});

it("保存期限縮短後首次讀取即清除整份規劃，保留有效項目的風險與固定提示", async () => {
  const list = await seed(2);
  await db.query("UPDATE messages SET received_at=now()-interval '3 days' WHERE id='extra'");
  const plan = await start(list.source);
  await work(plan, ({ items }) => {
    const draft = JSON.parse(output(items));
    draft.steps[0].risks = ["虛構青瓷校訂風險"];
    return JSON.stringify(draft);
  });
  expect(JSON.stringify((await get(plan.id)).steps)).toContain("虛構青瓷校訂風險");
  await db.query(`UPDATE settings SET value=value||'{"retention_days":1}'::jsonb WHERE id=1`);
  const stale = await get(plan.id);
  expect(stale.status).toBe("stale");
  expect.soft(stale.detail).toContain("先前規劃曾標示風險");
  expect.soft(JSON.stringify(stale)).not.toContain("處理欄位");
  expect.soft(JSON.stringify(stale)).not.toContain("虛構青瓷校訂風險");
  expect(await db.one("SELECT draft_steps,prior_risks,work_id FROM spec_plans WHERE id=$1",[plan.id])).toEqual({draft_steps:[],prior_risks:{},work_id:null});
});
it("管理者動態保留規劃稽核，但不提供無法開啟的任務連結", async () => {
  const plan = await start((await seed(1)).source);
  const task = await db.one<{id:string}>("SELECT id FROM tasks WHERE spec_plan_id=$1", [plan.id]);
  await db.audit(task.id, "fixture_plan_activity", "虛構規劃稽核");
  const state = (await app.inject({url:"/api/state?activity=80",headers})).json();
  expect(state.activity.find((row:{kind:string})=>row.kind === "fixture_plan_activity")).toMatchObject({task_id:null,task_title:null,detail:"虛構規劃稽核"});
});
it("撤回先取得計畫列時，專案刪除等待期間仍可取消規劃任務", async () => {
  const plan = await start((await seed(2)).source);
  await db.query("DELETE FROM group_projects WHERE project_id=$1", [target.projectId]);
  const client = await db.pool.connect();
  const request = () => app.inject({method:"DELETE",url:"/api/projects/"+target.projectId,headers});
  let deletion: ReturnType<typeof request> | undefined;
  try {
    await client.query("BEGIN");
    const {rows:[{pid}]} = await client.query("SELECT pg_backend_pid() AS pid");
    await client.query("SELECT id FROM spec_plans WHERE id=$1 FOR UPDATE", [plan.id]);
    deletion = request();
    await vi.waitFor(async () => {
      const waiting = await db.one<{blocked:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))) AS blocked",[pid]);
      expect(waiting.blocked).toBe(true);
    });
    await client.query("SET LOCAL lock_timeout='500ms'");
    await client.query("UPDATE messages SET revoked=true WHERE id='extra'");
    await client.query("COMMIT");
  } finally {
    await client.query("ROLLBACK");
    client.release();
    if(deletion) expect((await deletion).statusCode).toBe(200);
  }
  expect(await db.one("SELECT status,project_id FROM spec_plans WHERE id=$1",[plan.id])).toEqual({status:"discarded",project_id:null});
});
it("排隊後圖片引用失效時顯示共同的圖片處理方式，不占用執行次數", async () => {
  const list=await seed(1);
  const image=await sharp({create:{width:1,height:1,channels:3,background:"white"}}).png().toBuffer();
  await db.query("INSERT INTO messages(id,group_id,type,image,image_mime) VALUES('samplepic','group-a','image',$1,'image/png')",[image]);
  await db.query("UPDATE pick_lists SET items=$2 WHERE id=$1",[list.id,JSON.stringify(list.items.map(i=>({...i,source_ids:[...i.source_ids,"samplepic"],images:[{id:"samplepic",hash:createHash("sha256").update(image).digest("hex"),origin:"direct"}]})))]);
  const plan=await start(list.source);
  await db.query("DELETE FROM task_image_refs WHERE task_id=(SELECT work_id FROM spec_plans WHERE id=$1)",[plan.id]);
  expect(await work(plan,()=>{throw new Error("不應呼叫模型")})).toBe(0);
  expect((await get(plan.id)).detail).toContain("重新送出");
  expect(await db.query("SELECT id FROM runs")).toEqual([]);
});
it("完整存取專案的規劃經執行器送達容器建立邊界，只掛載唯讀工作區並隔離網路與日誌", async () => {
  const { withPlanningRunner } = await import("./planning-runner-fixture.js");
  await db.query("UPDATE projects SET full_access=true WHERE id=$1",[target.projectId]);
  await db.query(`UPDATE settings SET value=value||'{"container_network":"open","code_downloads":true}'::jsonb`);
  await db.query(`INSERT INTO project_schema_snapshots(project_id,version,engine,hash,objects,tables,files,bytes)
    VALUES($1,1,'postgres','sample303','[]','[]','{"sample.txt":"虛構資料結構"}',20)`,[target.projectId]);
  const related=await db.one<{id:string}>("INSERT INTO projects(name,repo,enabled,validated_at) VALUES('範例索引','fixture/reference',true,now()) RETURNING id");
  await db.query("INSERT INTO group_projects(group_id,project_id) VALUES('group-a',$1)",[related.id]);
  target.bindingVersion=(await db.one<{binding_version:number}>("SELECT binding_version FROM groups WHERE id='group-a'")).binding_version;
  const plan=await start((await seed(1)).source);
  await db.query("UPDATE tasks SET project_routing=COALESCE(project_routing,'{}') || $2::jsonb WHERE spec_plan_id=$1",[plan.id,JSON.stringify({relatedProjects:[{id:related.id}]})]);
  await withPlanningRunner(async ({phase, options, extraNetworks,workerInputs}) => {
    await work(plan,()=>{throw new Error("不應呼叫模型")},false,undefined,false,phase);
    expect(workerInputs).toHaveLength(1);
    expect(JSON.parse(workerInputs[0])).toMatchObject({specPlan:true,query:true,open:false,packages:false});
    expect(options).toHaveLength(1);
    const [container] = options;
    expect(container.HostConfig?.Binds?.map(bind=>bind.slice(bind.indexOf(":")+1))).toEqual(["/workspace:ro","/baseline:ro"]);
    expect(container.HostConfig?.NetworkMode).toBe("verify-plan303_workers");
    expect(container.HostConfig?.LogConfig).toEqual({Type:"none",Config:{}});
    expect(container.Env).toEqual(["HOME=/tmp/home","GIT_CONFIG_NOSYSTEM=1","GIT_CONFIG_GLOBAL=/dev/null"]);
    expect(extraNetworks).toEqual([]);
  });
});
it("規劃不影響群組進度與使用摩擦統計，也不能經一般工作入口同步或結束", async () => {
  const metrics = () => frictionMetrics(db, 7, "group-a");
  const progress = () => db.transaction(c=>progressTasks(c,"group-a"));
  const before = {metrics:await metrics(),progress:await progress()};
  const plan = await start((await seed(1)).source);
  const task = await db.one<{id:string}>("SELECT work_id AS id FROM spec_plans WHERE id=$1",[plan.id]);
  expect.soft(await progress()).toEqual(before.progress);
  expect.soft(await metrics()).toEqual(before.metrics);
  const github=new GitHub();
  const remote=vi.spyOn(github,"ensureIssue").mockRejectedValue(new Error("測試禁止遠端寫入"));
  await expect(new Execution(db,github,new Line(db),new Budget(db),{} as Runner).syncIssue(task.id)).rejects.toThrow(/不建立遠端/);
  expect(remote).not.toHaveBeenCalled();
  await db.query("UPDATE tasks SET status='failed' WHERE id=$1",[task.id]);
  const response=await post("/api/tasks/batch-end",{tasks:[{id:task.id,version:1,status:"failed"}],end_reason:"duplicate",reason:"範例重複",notify:false});
  expect(response.json()).toEqual({ended:0,skipped:1});
  expect(await db.one("SELECT status FROM tasks WHERE id=$1",[task.id])).toEqual({status:"failed"});
});

it.each(["暫停","額度"]) ("執行中的規劃遇到%s會保留原工作，恢復後可完成",async cause=>{
  const plan=await start((await seed(1)).source);
  await work(plan,()=>{throw cause==="暫停"?new PausedStop():new AppError(429,"虛構額度暫停")});
  const row=await db.one("SELECT id,status FROM tasks WHERE spec_plan_id=$1",[plan.id]);
  expect(row.status).toBe(cause==="暫停"?"queued":"budget_wait");
  expect((await get(plan.id)).status).toBe("planning");
  if(cause==="額度") await db.query("UPDATE tasks SET status='queued' WHERE id=$1 AND status='budget_wait'",[row.id]);
  const calls=await work(plan,({items})=>output(items));
  const ready=await get(plan.id);
  expect({calls,status:ready.status}).toEqual({calls:1,status:"ready"});
});

it("人工調整拒絕跳號批次，排除原因在呈現與調整歷史都已遮蔽",async()=>{
  const plan=await start((await seed(2)).source);
  await work(plan,({items})=>output(items.slice(0,1)));
  const draft=await get(plan.id);
  const omitted=draft.items.find(i=>!draft.steps[0].itemIds.includes(i.id))!;
  const params={action:"edit",removed:{},order:[{key:draft.steps[0].key,batch:2}]};
  expect((await action(draft,params)).statusCode).toBe(422);
  const result=await action(draft,{...params,order:[{...params.order[0],batch:1}],excluded:{[omitted.id]:"postgres://sample:fictional303@sample.invalid/test"}});
  expect(result.statusCode).toBe(200);
  expect(result.body).not.toContain("fictional303");
  expect(JSON.stringify(await db.one("SELECT exclusions,adjustments FROM spec_plans WHERE id=$1",[plan.id]))).not.toContain("fictional303");
});
it("清單項目的來源版本證據不符時在建立前拒絕", async () => {
  const list=await seed(1);
  await db.query("UPDATE pick_lists SET items=jsonb_set(items,'{0,evidence,0,source_hash}',to_jsonb($1::text)) WHERE id=$2",[sha("虛構舊文"),list.id]);
  const response=await create(list.source);
  expect(response.statusCode).toBe(409);
  expect(response.json().error).toContain("正文已變更");
  expect(await db.query("SELECT id FROM spec_plans")).toEqual([]);
});

it("群組判讀收到一般任務清單，規劃工作不會成為可選的既有任務", async () => {
  const plan=await start((await seed(1)).source);
  const privateTask=await db.one<{id:string}>("SELECT work_id AS id FROM spec_plans WHERE id=$1",[plan.id]);
  const other=await db.one<{id:string}>("INSERT INTO tasks(group_id,project_id,title,summary,acceptance,dedupe_key) VALUES('group-a',$1,'虛構普通工作','說明','[]','sampleordinary') RETURNING id",[target.projectId]);
  await db.query("UPDATE messages SET processed=true");
  await db.query("INSERT INTO messages(id,group_id,type,text,trigger_mode,received_at) VALUES('instruction303','group-a','text','請調整虛構頁面','command',now()-interval '3 minutes')");
  const github=new GitHub();
  github.context=async()=>({sha:head,paths:[],files:{},truncated:false,branches:{names:["main"],defaultBranch:"main",truncated:false},branchError:null});
  const seen:string[][]=[];
  const triage=new Triage(db,{classify:async({tasks})=>{seen.push(tasks.map(t=>t.id));return [{kind:"ignore",projectId:null,title:"虛構說明",summary:"已記錄",acceptance:[],sourceIds:["instruction303"],risks:[],missing:[],relatedTaskId:null,suggestions:[]}];}},github,new Line(db),new Budget(db));
  await triage.process("group-a");
  expect(seen).toEqual([[other.id]]);
  expect(seen.flat()).not.toContain(privateTask.id);
});
it.each(["規劃較早","一般較早","只有規劃","一般對照"])('排隊位置通知在選取代表前排除規劃工作：%s',async order=>{
  const {notifyQueueWaits}=await import('../server/jobs.js');
  await db.query("UPDATE groups SET reply_mode='all'");
  await db.query(`UPDATE settings SET value=value||'{"max_runs":1,"paused":false,"group_replies":true}'::jsonb`);
  const plan=await start((await seed(1)).source);
  const active=await db.one<{id:string}>("UPDATE tasks SET status='running' WHERE spec_plan_id=$1 RETURNING id",[plan.id]);
  const reservation=await new Budget(db).reserve(3,active.id);
  await db.query("INSERT INTO runs(task_id,version,reservation_id,model,deadline) VALUES($1,1,$2,'sample',now()+interval '1 hour')",[active.id,reservation]);
  if(order!=="一般對照") await db.query(`INSERT INTO tasks(project_id,group_id,title,summary,acceptance,status,mode,spec_plan_id,dedupe_key,created_at)
    SELECT $1,'group-a','規劃排隊','摘要','[]','queued','query',$2,'sample'||n,now()-interval '1 hour' FROM generate_series(1,21) n`,[target.projectId,plan.id]);
  let memberId:string|undefined;
  if(order!=="只有規劃"){
    const member=await db.one<{id:string}>(`INSERT INTO tasks(project_id,group_id,target_branch,title,summary,acceptance,status,mode,approved_version,dedupe_key,created_at,updated_at)
      VALUES($1,'group-a','main','一般查詢','摘要','[]','queued','query',1,'member',now()-$2::interval,now()-interval '2 minutes') RETURNING id`,[target.projectId,order==="一般較早"?"2 hours":"3 minutes"]);
    memberId=member.id;
    await confirmTask(member.id);
  }
  await notifyQueueWaits(db,1);
  expect(await db.query("SELECT task_id FROM notifications WHERE kind='group_waiting'")).toEqual(memberId?[{task_id:memberId}]:[]);
});
it('規劃預檢以轉換後圖片及完整請求計算，超量就保留清單',async()=>{
  const list=await seed(1);
  const image=await sharp({create:{width:1,height:1,channels:3,background:'white'}}).gif().toBuffer();
  const ref={id:'samplegif',hash:createHash('sha256').update(image).digest('hex'),origin:'direct'};
  await db.query("INSERT INTO messages(id,group_id,type,image,image_mime) VALUES($1,'group-a','image',$2,'image/gif')",[ref.id,image]);
  await db.query('UPDATE pick_lists SET items=$2 WHERE id=$1',[list.id,JSON.stringify(list.items.map(item=>({...item,source_ids:[...item.source_ids,ref.id],images:[ref]})))]);

  const original=subscriptionLimits.requestBytes;
  try {
    subscriptionLimits.requestBytes=4096;
    const response=await create(list.source);
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/請求.*上限.*拆/);
    expect(await db.query('SELECT id FROM runs')).toEqual([]);
    expect(await db.query('SELECT id FROM tasks')).toEqual([]);
  } finally {subscriptionLimits.requestBytes=original;}
});
it.each(['建立','捨棄'])('儲存庫遺失先鎖專案時，%s計畫不會占住群組阻止解除綁定',async operation=>{
  const list=await seed(2);
  const plan=operation==='捨棄'?await start(list.source):null;
  const {markRepoMissing}=await import('../server/repo-missing.js');
  const c=await db.pool.connect();
  let pending:PromiseLike<{statusCode:number}>|undefined;
  try {
    await c.query('BEGIN');
    const {rows:[{repo,pid}]}=await c.query('SELECT repo,pg_backend_pid() AS pid FROM projects WHERE id=$1 FOR UPDATE',[target.projectId]);
    pending=plan?Promise.resolve(action(plan,{action:'discard'})):Promise.resolve(create(list.source));
    await vi.waitFor(async()=>expect((await db.one<{blocked:boolean}>('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))) AS blocked',[pid])).blocked).toBe(true));
    await c.query("SET LOCAL lock_timeout='700ms'");
    await markRepoMissing(c,repo,'missing');
    await c.query('COMMIT');
    expect([200,409]).toContain((await pending).statusCode);
    expect((await db.one<{missing:boolean}>('SELECT repo_missing_at IS NOT NULL AS missing FROM projects WHERE id=$1',[target.projectId])).missing).toBe(true);
  } finally {await c.query('ROLLBACK');c.release();await pending;}
});
it.each([
  ['登入','model_config',/登入|授權|驗證/],['連線','service_unavailable',/ECONNRESET/],['逾時','timeout',/ETIMEDOUT/],
  ['結束碼','worker_exit',/結束碼 17/],['記憶體','worker_oom',/結束碼 137/],
] as const)('規劃工作保留安全的%s診斷並顯示原因',async(kind,code,reason)=>{
  if(kind==="記憶體") await db.query(`UPDATE settings SET value=value||'{"ai_mode":"subscription"}'::jsonb`);
  const plan=await start((await seed(1)).source);
  await work(plan,()=>'',false,undefined,false,async()=>{
    if(kind==='登入') throw new RunnerResponseError(403,'虛構琥珀內部路徑',{kind:'auth',status:403});
    if(kind==='連線'||kind==='逾時') throw new RunnerResponseError(502,'虛構琥珀內部路徑',undefined,undefined,kind==='連線'?'ECONNRESET':'ETIMEDOUT');
    return {exitCode:kind==='記憶體'?137:17,oomKilled:kind==='記憶體',stdout:'',stderr:''};
  });
  const result=await get(plan.id);
  expect.soft(result.status).toBe('failed');
  expect.soft(result.detail).toMatch(reason);
  expect.soft(await db.one('SELECT failure FROM spec_plans WHERE id=$1',[plan.id])).toMatchObject({failure:{code}});
  expect(JSON.stringify(result)).not.toContain('虛構琥珀內部路徑');
});
const planLockCases = ['建立','捨棄','清除衍生文字','刪除專案'].flatMap(plan =>
  ['撤回','編輯','到期清理','儲存庫遺失'].flatMap(source => ['計畫先','來源先'].map(first => ({plan,source,first}))));
it.each(planLockCases)('$plan 與 $source 的交易交錯：$first',async scenario=>{
  const list=await seed(2);
  await db.query("UPDATE messages SET received_at=now()-interval '2 days' WHERE id='spec'");
  const draft=scenario.plan==='建立'?null:await start(list.source);
  if(scenario.plan==='刪除專案') await db.query('DELETE FROM group_projects WHERE project_id=$1',[target.projectId]);
  const planOperation=async()=>{
    if(scenario.plan==='建立') return (await create(list.source)).statusCode;
    if(scenario.plan==='捨棄') return (await action(draft!,{action:'discard'})).statusCode;
    if(scenario.plan==='刪除專案') return (await app.inject({method:'DELETE',url:'/api/projects/'+target.projectId,headers})).statusCode;
    await db.transaction(c=>c.query("UPDATE messages SET revoked=true,text=NULL WHERE id='extra'"));
    return 200;
  };
  const sourceOperation=async()=>{
    await db.transaction(async c=>{
      switch(scenario.source){
        case '撤回':await c.query("UPDATE messages SET revoked=true,text=NULL WHERE id='spec'");break;
        case '編輯':await c.query("UPDATE messages SET text='修訂後的範例',content_revision=content_revision+1 WHERE id='spec'");break;
        case '到期清理':{
          await c.query(`UPDATE settings SET value=value||'{"retention_days":1}'::jsonb`);
          const scoped=Object.create(db) as typeof db;
          scoped.query=async(sql,params)=>(await c.query(sql,params)).rows;
          await (await import('../server/maintenance.js')).cleanup(scoped);
          break;
        }
        default:await (await import('../server/repo-missing.js')).markRepoMissing(c,'test/repo','missing');
      }
    });
    return 200;
  };
  let entered!: (pid:number)=>void;
  const enteredPromise=new Promise<number>(resolve=>{entered=resolve});
  let release!: ()=>void;
  const releasePromise=new Promise<void>(resolve=>{release=resolve});
  const original=db.transaction.bind(db);
  vi.spyOn(db,'transaction').mockImplementationOnce(fn=>original(async c=>{
    const result=await fn(c);
    entered((await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    await releasePromise;
    return result;
  }));
  const [first,second]=scenario.first==='計畫先'?[planOperation,sourceOperation]:[sourceOperation,planOperation];
  const pending=first();
  let following:Promise<number>|undefined;
  try {
    const pid=await Promise.race([enteredPromise,pending.then(code=>{throw new Error('第一筆未持有交易，狀態 '+code)})]);
    let settled=false;
    following=second().finally(()=>{settled=true;});
    await vi.waitFor(async()=>{
      const {waiting}=await db.one<{waiting:boolean}>('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))) AS waiting',[pid]);
      expect(waiting||settled).toBe(true);
    });
  } finally {release();await pending;}
  const codes=[await pending,await following!];
  expect(codes[scenario.first==='計畫先'?1:0]).toBe(200);
  expect([200,409]).toContain(codes[scenario.first==='計畫先'?0:1]);
  if(scenario.plan==='刪除專案') expect(await db.one('SELECT project_id,status FROM spec_plans WHERE id=$1',[draft!.id])).toEqual({project_id:null,status:'discarded'});
  if(scenario.plan==='清除衍生文字') expect(await db.one('SELECT draft_steps,adjustments,work_id FROM spec_plans WHERE id=$1',[draft!.id])).toEqual({draft_steps:[],adjustments:[],work_id:null});
  expect(await db.query("SELECT id FROM runs")).toEqual([]);
});
it('舊檢索參照混入規劃時即時隱藏並由遷移清除，只保留一般任務',async()=>{
  const plan=await start((await seed(1)).source);
  const {work_id}=await db.one<{work_id:string}>('SELECT work_id FROM spec_plans WHERE id=$1',[plan.id]);
  const member=await db.one<{id:string}>("INSERT INTO tasks(group_id,title,summary,acceptance,dedupe_key) VALUES('group-a','範例任務','摘要','[]','member') RETURNING id");
  const row=await db.one<{id:string}>("INSERT INTO audit(task_id,kind,detail) VALUES($1,'retrieval','範例參照') RETURNING id",[member.id]);
  await db.query('INSERT INTO rag_references(audit_id,message_ids,task_ids) VALUES($1,$2,$3)',[row.id,[],[member.id,work_id]]);
  await db.query(`INSERT INTO task_context_evidence(task_id,version,phase,mechanism,source_kind,source_id)
    SELECT $1,1,'triage-selected','rag',kind,$2 FROM unnest(ARRAY['task','outcome']) kind`,[member.id,work_id]);
  const {readTaskContextEvidence}=await import('../server/task-context.js');
  expect.soft(await readTaskContextEvidence(db,member.id)).toEqual([]);
  const {referencedSources}=await import('../server/retrieval.js');
  expect.soft((await referencedSources(db,member.id,'group-a'))[0].tasks).toEqual([{id:member.id,title:'範例任務'}]);
  await db.migrate();
  expect(await db.query('SELECT source_id FROM task_context_evidence WHERE task_id=$1',[member.id])).toEqual([]);
  expect(await db.one('SELECT task_ids FROM rag_references WHERE audit_id=$1',[row.id])).toEqual({task_ids:[member.id]});
});
it('來源正文編輯提交時即停止舊規劃並釋放占用，清單直接顯示過期',async()=>{
  const plan=await start((await seed(2)).source);
  await db.transaction(async c=>{
    await c.query("UPDATE messages SET text='虛構青瓷變更摘要',content_revision=content_revision+1 WHERE id='extra'");
    expect.soft((await c.query('SELECT status FROM spec_plans WHERE id=$1',[plan.id])).rows).toEqual([{status:'stale'}]);
    expect.soft((await c.query('SELECT item_id FROM spec_plan_claims WHERE plan_id=$1',[plan.id])).rows).toEqual([]);
    expect.soft((await c.query('SELECT status,approved_version FROM tasks WHERE spec_plan_id=$1',[plan.id])).rows).toEqual([{status:'cancelled',approved_version:null}]);
  });
  expect((await app.inject({url:'/api/state',headers})).json().specPlans[0].status).toBe('stale');
});
it('撤回與兩項共用的來源後清除各處引文，更新清單並重新規劃仍提示舊風險',async()=>{
  const list=await seed(3);
  const items=list.items.map((item,i)=>i===0 ? {...item,source_ids:list.items[1].source_ids,evidence:list.items[1].evidence} : item);
  await db.query('UPDATE pick_lists SET items=$1 WHERE id=$2',[JSON.stringify(items),list.id]);
  const p=await start(list.source);
  await work(p,({items:input})=>{
    const {steps}=JSON.parse(output(input));
    const merged={...steps[0],summary:'虛構引文青石',itemIds:[steps[0].itemIds[0],steps[1].itemIds[0]],covers:[...steps[0].covers,...steps[1].covers],risks:['虛構引文紫砂']};
    return JSON.stringify({steps:[merged,{...steps[1],reason:'虛構引文赤銅'}]});
  });
  const draft=await get(p.id);
  const saved=await action(draft,{action:'edit',order:[{key:'s0',batch:1}],removed:{s1:'虛構引文白銀'},excluded:{[items[2].id]:'虛構引文碧玉'}});
  expect(saved.statusCode,saved.body).toBe(200);
  expect(JSON.stringify(await db.one('SELECT * FROM spec_plans WHERE id=$1',[p.id]))).toMatch(/虛構引文白銀/);
  await db.query("UPDATE messages SET revoked=true WHERE id='extra'");
  for (const table of ['spec_plans','tasks','task_versions','runs','run_events','audit','notifications','rag_references','rag_pending','embeddings']) {
    expect(await db.query(`SELECT 1 FROM ${table} AS entry WHERE to_jsonb(entry)::text LIKE '%虛構引文%'`),table).toEqual([]);
  }
  const stale=await get(p.id);
  expect(stale.status).toBe('stale');
  const freshItems=items.map((item,i)=>i<2?{...item,source_ids:['spec'],evidence:[item.evidence[0]]}:item);
  await db.query('UPDATE pick_lists SET version=version+1,items=$1 WHERE id=$2',[JSON.stringify(freshItems),list.id]);
  const retry=await action(stale,{action:'retry',source:{...list.source,version:2},target});
  expect(retry.statusCode,retry.body).toBe(200);
  await work(retry.json(),({items:input})=>output(input));
  const next=await get(p.id);
  expect(next.steps).toHaveLength(3);
  expect(next.detail).toContain('先前規劃曾標示風險，原文已隨來源清除，請人工重新確認');
  expect(JSON.stringify(next)).not.toContain('虛構引文');
});
