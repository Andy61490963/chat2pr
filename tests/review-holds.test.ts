import { createHmac } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../server/app.js";
import { Budget } from "../server/budget.js";
import { discordId } from "../server/chat-platform.js";
import { ingestDiscord } from "../server/discord.js";
import { Execution, type PhaseResult, type Runner } from "../server/execution.js";
import { GitHub } from "../server/github.js";
import { Line } from "../server/line.js";
import { Triage, type Classifier } from "../server/triage.js";
import type { Action, Message, Task, TriageDecision } from "../shared/types.js";
import { db, fixture, reset, session } from "./helpers.js";

// #330：補充訊息不可解除尚未處理的人工確認。所有名稱、憑證與內容都是虛構資料。
vi.mock("../server/config.js", async (original) => ({
  ...(await original<typeof import("../server/config.js")>()),
  secrets: () => ({ lineSecret: "ExampleSecret330", lineToken: "ExampleToken330" }),
}));

type Platform = "line" | "discord";
const platforms = ["line", "discord"] as const;
const channel = "100000000000000001";
const botId = "100000000000000002";
const line = new Line(db);
const question = { text: "要查哪一月？", choices: ["六月"] };

let app: Awaited<ReturnType<typeof buildApp>>;
let headers: Awaited<ReturnType<typeof session>>;
let projectId: string;
let group: string;
let platform: Platform;
let sequence: number;

beforeEach(async () => {
  await reset();
  projectId = await fixture();
  await db.query("UPDATE groups SET reply_mode='off'");
  sequence = 0;
  platform = "line";
  group = "group-a";
  vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
  vi.spyOn(GitHub.prototype, "base").mockResolvedValue("base-sha");
  app = await buildApp(db);
  headers = await session();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await app.close();
});
afterAll(() => db.close());

const nextId = () => String(200000000000000000n + BigInt(++sequence));
const ids = (messages: Message[]) => messages.map((m) => m.id);
const bare = (id: string) => id.replace(/^discord:/, "");

async function start(next: Platform) {
  if (next === "line") return;
  platform = next;
  group = discordId(channel);
  await db.query(
    "INSERT INTO groups(id,name,platform,enabled,trigger_mode,reply_mode) VALUES($1,'範例伺服器／#需求','discord',true,'auto','off')",
    [group]);
  await db.query("INSERT INTO group_projects(group_id,project_id) VALUES($1,$2)", [group, projectId]);
}
async function webhook(event: object) {
  const payload = JSON.stringify({ events: [{ webhookEventId: nextId(), source: { type: "group", groupId: group }, ...event }] });
  const response = await app.inject({ method: "POST", url: "/webhooks/line", payload, headers: {
    "content-type": "application/json",
    "x-line-signature": createHmac("sha256", "ExampleSecret330").update(payload).digest("base64"),
  } });
  expect(response.statusCode).toBe(200);
}
/** 回傳可以重送的同一個事件；unreadable 附上系統不支援的文件。 */
async function send(text: string, { unreadable = false } = {}) {
  const id = nextId();
  if (platform === "line") {
    if (unreadable) await webhook({ type: "message", message: { id: nextId(), type: "file", fileName: "範例規格.bin", fileSize: 12 } });
    const event = { webhookEventId: nextId(), type: "message", message: { id, type: "text", text } };
    await webhook(event);
    return () => webhook(event);
  }
  const event: Parameters<typeof ingestDiscord>[1] = {
    type: "create", id, channel, botId, author: { id: "100000000000000003", name: "小林" },
    name: "範例伺服器／#需求", text, images: [],
    documents: unreadable ? [{ name: "範例規格.bin", size: 12, url: `https://cdn.discordapp.com/attachments/${channel}/${nextId()}/example.bin` }] : [],
  };
  await ingestDiscord(db, event);
  return () => ingestDiscord(db, event);
}
const edit = (id: string, text: string) => ingestDiscord(db, {
  type: "update", channel, botId, id: bare(id), text, editedAt: new Date().toISOString() });
const revoke = (id: string) => platform === "line"
  ? webhook({ type: "unsend", unsend: { messageId: id } })
  : ingestDiscord(db, { type: "delete", channel, id: bare(id) });

const branches = ["main", "develop"];
/** 專案與驗收都明確的查詢；訊息文字要寫出「測試專案」。 */
const query = (fresh: Message[], extra: Partial<TriageDecision> = {}): TriageDecision => ({
  kind: "request", taskType: "query", projectId, title: "查範例報表", summary: "查範例報表的六月設定",
  acceptance: ["列出六月設定"], sourceIds: ids(fresh), risks: [], missing: [], relatedTaskId: null,
  suggestions: [], question: null, assumptions: [],
  routing: { status: "clear", basis: "explicit", reason: "訊息指名專案",
    evidence: [{ kind: "message", sourceId: fresh.find((m) => m.text?.includes("測試專案"))?.id ?? "", quote: "測試專案" }] },
  ...extra,
});
const uncertainBranch = { targetBranch: { name: "main", basis: "uncertain", reason: "請確認分支", evidence: [] } } satisfies Partial<TriageDecision>;
const explicitBranch = (fresh: Message[], name = "develop"): Partial<TriageDecision> => ({
  targetBranch: { name, basis: "explicit", reason: "成員明確指定分支", evidence: [{ sourceId: fresh.find((m) => m.text?.includes(name))!.id, quote: name }] } });

async function triage(decide: (fresh: Message[]) => TriageDecision[] | Promise<TriageDecision[]>) {
  const github = new GitHub();
  github.context = async () => ({ sha: "base", paths: [], files: {}, truncated: false,
    branches: { names: branches, defaultBranch: "main", truncated: false }, branchError: null });
  const classifier: Classifier = { classify: async (request) =>
    Object.assign(await decide(request.messages.filter((m) => !m.contextOnly)), { observations: [] }) };
  return new Triage(db, classifier, github, line, new Budget(db)).process(group);
}
const latest = () => db.one<Task>("SELECT * FROM tasks ORDER BY created_at DESC LIMIT 1");
const read = (id: string) => db.one<Task>("SELECT * FROM tasks WHERE id=$1", [id]);
async function ask(text: string, extra: (fresh: Message[]) => Partial<TriageDecision> = () => ({}), options?: { unreadable?: boolean }) {
  await send(text, options);
  await triage((fresh) => [query(fresh, extra(fresh))]);
  return latest();
}
/** 沒有任何問題、足以自動執行的補充。 */
async function supplement(id: string, extra: (fresh: Message[]) => Partial<TriageDecision> = () => ({}), text = "測試專案：補充查六月設定", options?: { unreadable?: boolean }) {
  await send(text, options);
  await triage((fresh) => [query(fresh, { relatedTaskId: id, ...extra(fresh) })]);
  const task = await read(id);
  expect((await latest()).id).toBe(id);
  return task;
}

async function detail(id: string) {
  const response = await app.inject({ url: `/api/tasks/${id}`, headers });
  expect(response.statusCode).toBe(200);
  return response.json() as { task: Task; projectReview: { binding_version: number; config_version: number } };
}
async function act(id: string, action: Action, body: object = {}) {
  const { task, projectReview } = await detail(id);
  const response = await app.inject({ method: "POST", url: `/api/tasks/${id}/actions`, headers, payload: {
    version: task.version, project_id: task.project_id ?? projectId, target_branch: task.target_branch ?? undefined,
    binding_version: projectReview.binding_version, config_version: projectReview.config_version, action, ...body } });
  expect(response.statusCode, response.body).toBe(200);
  return read(id);
}
const post = (task: Task, path: string, payload: object) => app.inject({
  method: "POST", url: `/api/tasks/${task.id}/${path}`, headers, payload: { version: task.version, ...payload } });
async function answer(task: Task) {
  const response = await post(task, "answer", { text: "六月" });
  expect(response.statusCode, response.body).toBe(200);
  return read(task.id);
}

/** 真正的執行流程；只替換 GitHub 和工作容器。 */
async function run(id: string, prompt?: string) {
  let code = 0;
  const github = new GitHub();
  github.archive = async () => new Blob(["archive"]).stream();
  github.ensureIssue = async () => ({ number: 1, url: "https://github.com/test/repo/issues/1" });
  github.findPr = async () => undefined!;
  const runner: Runner = {
    async upload() {},
    async call<T>(path: string, raw: unknown): Promise<T> {
      const result: PhaseResult = { exitCode: 0, stdout: "", stderr: "" };
      const phase = path === "phase" ? (raw as { phase: string }).phase : "";
      if (phase === "code") {
        code++;
        result.stdout = JSON.stringify({ final: prompt
          ? `AGENTFLOW_NEEDS_INPUT:${JSON.stringify({ questions: [{ kind: "information", question: prompt }] })}`
          : "範例報表已查詢完成。" });
      }
      if (phase === "collect") result.stdout = JSON.stringify({ files: [] });
      if (phase === "review") result.stdout = JSON.stringify({ final: JSON.stringify({ passed: true, findings: [] }) });
      return result as T;
    },
  };
  await new Execution(db, github, line, new Budget(db), runner).execute(id);
  const task = await read(id);
  return { code, status: task.status, error: task.last_error };
}
/** 等人確認：沒有核准、專案確認、許可與執行；排程器再來一次也不會開始。 */
async function expectWaiting(task: Task) {
  const runs = await db.query("SELECT id FROM runs WHERE task_id=$1", [task.id]);
  expect(task).toMatchObject({ status: "awaiting_approval", approved_version: null });
  expect(task.auto_continue_version).not.toBe(task.version);
  expect(await db.query("SELECT approved_by FROM task_versions WHERE task_id=$1 AND version=$2", [task.id, task.version]))
    .toEqual([{ approved_by: null }]);
  expect(await db.query("SELECT kind FROM task_project_confirmations WHERE task_id=$1 AND version=$2", [task.id, task.version])).toEqual([]);
  expect((await run(task.id)).code).toBe(0);
  expect(await db.query("SELECT id FROM runs WHERE task_id=$1", [task.id])).toEqual(runs);
}
async function expectAutomatic(task: Task) {
  expect(task).toMatchObject({ status: "queued", approved_version: task.version });
  expect(await db.query("SELECT approved_by FROM task_versions WHERE task_id=$1 AND version=$2", [task.id, task.version]))
    .toEqual([{ approved_by: "系統規則" }]);
  expect(await run(task.id)).toEqual({ code: 1, status: "answered", error: null });
  expect(await db.query("SELECT id FROM runs WHERE task_id=$1", [task.id])).toHaveLength(1);
}

/** 只能由人解決（或分支由成員明確指定）的等待原因；回傳正在等人確認的任務。 */
const situations = {
  類型改變: async () => {
    const task = await ask("測試專案：請修改範例報表", () => ({ taskType: "change" }));
    return supplement(task.id, undefined, "測試專案：改成查詢就好");
  },
  來源需要確認: async () => {
    if (platform === "line") {
      const task = await ask("測試專案：請查範例報表", () => ({ kind: "clarification", question }));
      await revoke(task.source_ids[0]);
      return read(task.id);
    }
    await send("測試專案：請查報表設定");
    let source = "";
    await triage((fresh) => { source = fresh[0].id; return [query(fresh, { kind: "ignore" })]; });
    await edit(source, "測試專案：請查範例報表");
    await triage((fresh) => [query(fresh)]);
    return latest();
  },
  分支不明: () => ask("測試專案：請查範例報表", () => uncertainBranch),
  附件讀不到: () => ask("測試專案：請依附件查範例報表", undefined, { unreadable: true }),
} satisfies Record<string, () => Promise<Task>>;
type Situation = keyof typeof situations;
const reasons = Object.keys(situations) as Situation[];

describe("成員補充不能解除只能由人處理的原因", () => {
  it.each(platforms.flatMap((where) => reasons.map((reason) => [where, reason] as const)))(
    "%s：%s後連續補充三次都要等人確認，核准後才執行一次", async (where, reason) => {
      await start(where);
      let task = await situations[reason]();
      expect(task.status).toBe("awaiting_approval");
      for (let i = 0; i < 3; i++) {
        const updated = await supplement(task.id);
        expect(updated).toMatchObject({ version: task.version + 1, mode: "query", missing: [] });
        await expectWaiting(updated);
        task = updated;
      }
      if (reason === "來源需要確認" && where === "line") return;
      await act(task.id, "approve");
      expect(await run(task.id)).toEqual({ code: 1, status: "answered", error: null });
    });
});

describe("一般查詢與修改的核准次數不變", () => {
  it.each(platforms.flatMap((where) => ([
    ["只缺驗收條件", "測試專案：請查範例報表", { acceptance: [] }],
    ["多項缺漏", "測試專案：請查範例報表", { missing: ["缺少月份", "缺少部門"] }],
    ["需要補問", "測試專案：請查範例報表", { kind: "clarification", question }],
    ["通用補問", "測試專案：請查範例報表", { kind: "clarification" }],
    ["缺少說明", "測試專案：請查範例報表", { summary: "" }],
    ["沒有專案", "請查範例報表", { projectId: null, routing: undefined }],
    ["沒有專案且分支未判斷", "請查範例報表", { projectId: null, routing: undefined,
      targetBranch: { name: null, basis: "uncertain", reason: "尚未選擇專案", evidence: [] } }],
    ["專案證據不足", "請查範例報表", { routing: undefined }],
  ] as [string, string, Partial<TriageDecision>][]).map((row) => [where, ...row] as const)))(
    "%s：%s的查詢補齊後自動執行", async (where, _name, text, extra) => {
      await start(where);
      const task = await ask(text, () => extra);
      expect(task.status).toBe("awaiting_approval");
      await expectAutomatic(await supplement(task.id));
    });
  it("分兩次補齊，仍在最後一次補齊後自動執行", async () => {
    const task = await ask("請查範例報表", () => ({ projectId: null, routing: undefined, acceptance: [] }));
    expect((await supplement(task.id, () => ({ acceptance: [] }))).status).toBe("awaiting_approval");
    await expectAutomatic(await supplement(task.id));
  });
  it.each(["指定專案", "專案設定變更", "修改這一題"] as const)("%s升版後，成員補齊的查詢仍自動執行", async (change) => {
    const task = await ask("請查範例報表", () => ({ projectId: null, routing: undefined, acceptance: [] }));
    await act(task.id, "assign");
    if (change === "專案設定變更") await db.query("UPDATE projects SET config_version=config_version+1 WHERE id=$1", [projectId]);
    if (change === "修改這一題") await act(task.id, "amend", { summary: "查範例報表", acceptance: ["列出設定"] });
    await expectAutomatic(await supplement(task.id));
  });
  it.each(platforms)("%s：原本完整的查詢不用核准，修改一律核准一次", async (where) => {
    await start(where);
    await expectAutomatic(await ask("測試專案：請查範例報表"));
    const change = await ask("測試專案：請修改範例報表", () => ({ taskType: "change", title: "改範例報表" }));
    expect(change.status).toBe("awaiting_approval");
    const updated = await supplement(change.id, () => ({ taskType: "change" }), "測試專案：欄位也要改");
    expect(updated).toMatchObject({ status: "awaiting_approval", approved_version: null });
    expect((await act(change.id, "approve")).status).toBe("queued");
  });
  it("索取機密實際值的風險不會因補充而消失", async () => {
    const task = await ask("測試專案：請列出 API 金鑰的實際值");
    const updated = await supplement(task.id);
    expect(updated.risk_reasons).toEqual(task.risk_reasons);
    expect(updated.risk_reasons).toHaveLength(1);
    expect(updated).toMatchObject({ status: "awaiting_approval", approved_version: null });
  });
});
