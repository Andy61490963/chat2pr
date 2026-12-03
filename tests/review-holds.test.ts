import { createHmac } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../server/app.js";
import { Budget } from "../server/budget.js";
import { discordId } from "../server/chat-platform.js";
import { ingestDiscord } from "../server/discord.js";
import { Execution, type PhaseResult, type Runner } from "../server/execution.js";
import { BranchUnavailable, GitHub } from "../server/github.js";
import { Line } from "../server/line.js";
import { createFollowup } from "../server/followup.js";
import { cleanup } from "../server/maintenance.js";
import { markRepoMissing, repoFound } from "../server/repo-missing.js";
import { Triage, type Classifier } from "../server/triage.js";
import type { ReviewHolds } from "../shared/review-holds.js";
import { reviewHoldLabels, reviewHoldReasons, reviewHoldsUnknown } from "../shared/status-glossary.js";
import type { Action, Message, Task, TriageDecision } from "../shared/types.js";
import { db, fixture, reset, session } from "./helpers.js";
import { reviewDecision } from "./review-fixture.js";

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
  if (task.status === "awaiting_approval") {
    const notice = await db.one<{ text: string }>("SELECT text FROM notifications WHERE dedupe_key=$1", [`approval:${id}:${task.version}`]);
    for (const reason of reviewHoldReasons(task)) expect(notice.text).toContain(reason);
  }
  return task;
}

async function detail(id: string) {
  const response = await app.inject({ url: `/api/tasks/${id}`, headers });
  expect(response.statusCode).toBe(200);
  return response.json() as { task: Task; projectReview: { binding_version: number; config_version: number | null } };
}
async function act(id: string, action: Action, body: object = {}) {
  const { task, projectReview } = await detail(id);
  const response = await app.inject({ method: "POST", url: `/api/tasks/${id}/actions`, headers, payload: {
    version: task.version, project_id: task.project_id ?? projectId, target_branch: task.target_branch ?? undefined,
    binding_version: projectReview.binding_version, config_version: projectReview.config_version ?? undefined, action, ...body } });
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
async function run(id: string, prompt?: string | string[], base?: () => Promise<string>) {
  let code = 0;
  const github = new GitHub();
  if (base) github.base = base;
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
          ? `AGENTFLOW_NEEDS_INPUT:${JSON.stringify({ questions: [prompt].flat().map((question) => ({ kind: "information", question })) })}`
          : "範例報表已查詢完成。" });
      }
      if (phase === "collect") result.stdout = JSON.stringify({ files: [] });
      if (phase === "review") result.stdout = JSON.stringify({ final: JSON.stringify(reviewDecision()) });
      return result as T;
    },
  };
  await new Execution(db, github, line, new Budget(db), runner).execute(id);
  const task = await read(id);
  return { code, status: task.status, error: task.last_error };
}
/** 等人確認：沒有核准、專案確認、許可與執行；排程器再來一次也不會開始。 */
async function expectWaiting(task: Task, holds?: ReviewHolds | null) {
  const runs = await db.query("SELECT id FROM runs WHERE task_id=$1", [task.id]);
  expect(task).toMatchObject({ status: "awaiting_approval", approved_version: null });
  expect(task.auto_continue_version).not.toBe(task.version);
  expect(await db.query("SELECT approved_by FROM task_versions WHERE task_id=$1 AND version=$2 AND approved_by IS NOT NULL", [task.id, task.version])).toEqual([]);
  expect(await db.query("SELECT kind FROM task_project_confirmations WHERE task_id=$1 AND version=$2", [task.id, task.version])).toEqual([]);
  expect((await run(task.id)).code).toBe(0);
  expect(await db.query("SELECT id FROM runs WHERE task_id=$1", [task.id])).toEqual(runs);
  if (holds === undefined) return;
  expect(task.review_holds).toEqual(holds);
  expect((await detail(task.id)).task.review_holds).toEqual(holds);
}
async function expectAutomatic(task: Task) {
  expect(task.review_holds).toEqual({});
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
const kinds = { 類型改變: "mode", 來源需要確認: "source", 分支不明: "branch", 附件讀不到: "attachment" } as const;
const reasons = Object.keys(situations) as Situation[];

describe("成員補充不能解除只能由人處理的原因", () => {
  it.each(platforms.flatMap((where) => reasons.map((reason) => [where, reason] as const)))(
    "%s：%s後連續補充三次都要等人確認，核准後才執行一次", async (where, reason) => {
      await start(where);
      let task = await situations[reason]();
      expect(task.status).toBe("awaiting_approval");
      const holds = { [kinds[reason]]: task.version };
      for (let i = 0; i < 3; i++) {
        const updated = await supplement(task.id);
        expect(updated).toMatchObject({ version: task.version + 1, mode: "query", missing: [] });
        await expectWaiting(updated, holds);
        const [notice] = await db.query<{ text: string }>("SELECT text FROM notifications WHERE dedupe_key=$1", [`approval:${task.id}:${updated.version}`]);
        expect(notice.text).toContain(reviewHoldLabels[kinds[reason]]);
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

const useDevelop = "測試專案：請改查 develop 分支";
/** 同時有分支原因與另一項原因的查詢。 */
async function withBranch(reason: Exclude<Situation, "分支不明">) {
  const task = await situations[reason]();
  return supplement(task.id, () => uncertainBranch);
}

describe("每項原因只能由對應的方式解決", () => {
  it.each(platforms)("%s：成員明確指定分支後，分支不明的查詢自動執行", async (where) => {
    await start(where);
    const task = await situations.分支不明();
    const updated = await supplement(task.id, explicitBranch, useDevelop);
    expect(updated.target_branch).toBe("develop");
    await expectAutomatic(updated);
  });
  it.each([
    ["文字相近", "測試專案：請查 develop2 分支", (fresh: Message[]) => ({
      targetBranch: { name: "develop", basis: "explicit" as const, reason: "猜測", evidence: [{ sourceId: fresh[0].id, quote: "develop2" }] } })],
    ["引用舊訊息", "測試專案：就用剛才說的", () => ({
      targetBranch: { name: "develop", basis: "explicit" as const, reason: "猜測", evidence: [{ sourceId: "older", quote: "develop" }] } })],
    ["沿用預設分支", "測試專案：補充查六月設定", () => ({})],
  ])("%s不算明確指定分支", async (_name, text, extra) => {
    const task = await situations.分支不明();
    await expectWaiting(await supplement(task.id, extra, text), { branch: 1 });
  });
  it.each(platforms.flatMap((where) => (["類型改變", "來源需要確認", "附件讀不到"] as const).map((reason) => [where, reason] as const)))(
    "%s：明確指定分支只解除分支，%s仍要人確認", async (where, reason) => {
      await start(where);
      const task = await withBranch(reason);
      const since = task.review_holds![kinds[reason]];
      await expectWaiting(task, { [kinds[reason]]: since, branch: task.version });
      const updated = await supplement(task.id, explicitBranch, useDevelop);
      await expectWaiting(updated, { [kinds[reason]]: since });
      await expectWaiting(await supplement(task.id, explicitBranch, useDevelop), { [kinds[reason]]: since });
    });
  it("管理者選分支只解除分支；其他原因不變", async () => {
    const task = await ask("測試專案：請依附件查範例報表", () => uncertainBranch, { unreadable: true });
    expect(task.review_holds).toEqual({ branch: 1, attachment: 1 });
    const target = await act(task.id, "target", { target_branch: "main" });
    await expectWaiting(target, { attachment: 1 });
    await expectWaiting(await supplement(task.id), { attachment: 1 });
  });
  it("管理者選預設分支後，只有分支不明的查詢可由補充繼續", async () => {
    const task = await situations.分支不明();
    expect((await act(task.id, "target", { target_branch: "main" })).review_holds).toEqual({});
    await expectAutomatic(await supplement(task.id));
  });
  it.each(["判讀", "看板"] as const)("查詢改成修改再改回查詢（%s），仍保留類型原因", async (way) => {
    const task = await ask("測試專案：請查範例報表", () => ({ acceptance: [] }));
    if (way === "判讀") {
      expect((await supplement(task.id, () => ({ taskType: "change" }))).review_holds).toEqual({ mode: 2 });
      await expectWaiting(await supplement(task.id), { mode: 2 });
    } else {
      expect((await act(task.id, "mode", { mode: "query" })).review_holds).toEqual({});
      expect((await act(task.id, "mode", { mode: "change" })).review_holds).toEqual({ mode: 3 });
      expect((await act(task.id, "mode", { mode: "query" })).review_holds).toEqual({ mode: 3 });
    }
    const before = await read(task.id);
    await expectWaiting(await supplement(task.id), before.review_holds!);
  });
  it("沒有專案但提到分支時，之後只補專案仍要確認，明確指定分支才自動執行", async () => {
    const task = await ask("請查 develop 分支的範例報表", () => ({ projectId: null, routing: undefined }));
    expect(task).toMatchObject({ project_id: null, review_holds: { branch: 1 } });
    await expectWaiting(await supplement(task.id), { branch: 1 });
    const updated = await supplement(task.id, explicitBranch, useDevelop);
    await expectAutomatic(updated);
  });
  it.each(["文字說明", "同名可讀文件"] as const)("附件讀不到後補上%s，無法確認是否取代，仍要人確認", async (kind) => {
    await start("discord");
    vi.stubGlobal("fetch", async () => new Response("六月設定"));
    const task = await situations.附件讀不到();
    if (kind === "文字說明") await send("測試專案：附件內容是六月設定");
    else await ingestDiscord(db, { type: "create", id: nextId(), channel, botId, author: { id: "100000000000000003", name: "小林" },
      name: "範例伺服器／#需求", text: "測試專案：補上附件", images: [], documents: [{ name: "範例規格.txt", size: 12,
        url: `https://cdn.discordapp.com/attachments/${channel}/${nextId()}/example.txt` }] });
    await triage((fresh) => [query(fresh, { relatedTaskId: task.id })]);
    const updated = await read(task.id);
    expect(updated).toMatchObject({ version: 2, missing: [] });
    await expectWaiting(updated, { attachment: 1 });
  });
});

describe("來源原因不會因後續變化而消失", () => {
  it.each(["再次編輯", "之後撤回", "之後到期", "到期後清除原文"] as const)("編輯過的來源%s，補充後仍要人確認", async (change) => {
    await start("discord");
    const task = await situations.來源需要確認();
    expect(task.review_holds).toEqual({ source: 1 });
    const source = task.source_ids[0];
    if (change === "再次編輯") {
      await db.query("UPDATE messages SET discord_edited_at=now()-interval '1 minute' WHERE id=$1", [source]);
      await edit(source, "測試專案：請查另一份報表");
    } else if (change === "之後撤回") await revoke(source);
    else {
      await db.query("UPDATE messages SET received_at=now()-interval '31 days' WHERE id=$1", [source]);
      if (change === "到期後清除原文") await cleanup(db);
    }
    await send("測試專案：補充查六月設定");
    await triage((fresh) => [query(fresh.filter((m) => m.id !== source), { relatedTaskId: task.id }),
      ...fresh.filter((m) => m.id === source).map((m) => query([m], { kind: "ignore" }))]);
    await expectWaiting(await read(task.id), { source: 1 });
  });
  it.each(["編輯", "撤回"] as const)("等待補充的查詢有兩個來源，其中一個%s後仍要人確認", async (change) => {
    await start("discord");
    const first = await ask("測試專案：請查範例報表", () => ({ acceptance: [] }));
    const task = await supplement(first.id, () => ({ acceptance: [] }));
    expect(task).toMatchObject({ source_ids: expect.arrayContaining(first.source_ids), review_holds: {} });
    const source = first.source_ids[0];
    if (change === "編輯") await edit(source, "今天天氣不錯");
    else await revoke(source);
    expect(await read(task.id)).toMatchObject({ version: task.version + 1, review_holds: { source: task.version + 1 } });
    await send("測試專案：補充查六月設定");
    await triage((fresh) => [query(fresh.filter((m) => m.id !== source), { relatedTaskId: task.id }),
      ...fresh.filter((m) => m.id === source).map((m) => query([m], { kind: "ignore" }))]);
    const updated = await read(task.id);
    expect(updated.missing).toEqual([]);
    await expectWaiting(updated, { source: task.version + 1 });
  });
  it("聊天訊息編輯後沒有重新確認旗標，引用它的查詢仍要人確認", async () => {
    await start("discord");
    const task = await ask("測試專案：請查範例報表", () => ({ acceptance: [] }));
    const source = task.source_ids[0];
    await db.query("UPDATE messages SET trigger_mode='chat' WHERE id=$1", [source]);
    await db.query("UPDATE groups SET trigger_mode='command' WHERE id=$1", [group]);
    await edit(source, "測試專案：請查另一份報表");
    expect(await db.one("SELECT needs_source_review FROM messages WHERE id=$1", [source])).toEqual({ needs_source_review: false });
    await db.query("UPDATE groups SET trigger_mode='auto' WHERE id=$1", [group]);
    await expectWaiting(await supplement(task.id), { source: 2 });
  });
  it("等待期間來源到期，補充後不會排程到執行才失敗", async () => {
    const task = await ask("測試專案：請查範例報表", () => ({ acceptance: [] }));
    await db.query("UPDATE messages SET received_at=now()-interval '31 days' WHERE id=$1", [task.source_ids[0]]);
    await expectWaiting(await supplement(task.id), { source: 2 });
  });
  it("已回答的查詢來源撤回後改接，補充不會自動執行", async () => {
    const parent = await ask("測試專案：請查上一題", () => ({ title: "上一題" }));
    await expectAutomatic(parent);
    const task = await ask("測試專案：請查範例報表");
    await expectAutomatic(task);
    await revoke(task.source_ids[0]);
    expect(await read(task.id)).toMatchObject({ status: "answered", version: 1, review_holds: {} });
    expect((await post(task, "relink", { parent_id: parent.id })).json().status).toBe("awaiting_approval");
    await expectWaiting(await supplement(task.id), { source: 3 });
  });
});

/** 同時有分支與附件原因，並且等待回答。 */
const heldQuestion = () => ask("測試專案：請依附件查範例報表", () => ({ ...uncertainBranch, kind: "clarification", question }), { unreadable: true });
async function secondProject() {
  const other = await db.one<{ id: string }>("INSERT INTO projects(name,repo,enabled,validated_at) VALUES('示範專案','example/second',true,now()) RETURNING id");
  await db.query("INSERT INTO group_projects(group_id,project_id) VALUES($1,$2)", [group, other.id]);
  return other.id;
}
describe("其他操作升版後，原因不變，之後的補充仍要人確認", () => {
  it.each(["回答", "改接", "改成新話題", "指定同一專案", "指定其他專案", "修改需求", "修改假設", "拒絕後重新開啟", "儲存庫遺失", "儲存庫遺失後接回", "專案設定變更", "解除綁定後重新綁定"] as const)(
    "%s", async (change) => {
      let parent: Task | undefined;
      if (change.startsWith("改接") || change === "改成新話題") {
        parent = await ask("測試專案：請查上一題", () => ({ title: "上一題" }));
        await expectAutomatic(parent);
      }
      const task = await heldQuestion();
      const holds = { branch: 1, attachment: 1 };
      expect(task.review_holds).toEqual(holds);
      switch (change) {
        case "回答": await answer(task); break;
        case "改接": expect((await post(task, "relink", { parent_id: parent!.id })).json().status).toBe("awaiting_approval"); break;
        case "改成新話題": {
          await db.query("UPDATE tasks SET parent_id=$2 WHERE id=$1", [task.id, parent!.id]);
          expect((await post(task, "relink", { parent_id: null })).json().status).toBe("awaiting_approval");
          break;
        }
        case "指定同一專案": await act(task.id, "assign"); break;
        case "指定其他專案": await act(task.id, "assign", { project_id: await secondProject() }); break;
        case "修改需求": await act(task.id, "amend", { summary: "查範例報表", acceptance: ["列出設定"] }); break;
        case "修改假設":
          await db.query(`UPDATE tasks SET assumptions='["每月整理"]' WHERE id=$1`, [task.id]);
          await act(task.id, "assumption", { index: 0, value: "每週整理" });
          break;
        case "拒絕後重新開啟":
          await act(task.id, "reject", { end_reason: "unclear" });
          await act(task.id, "reopen");
          break;
        case "儲存庫遺失":
        case "儲存庫遺失後接回":
          await db.transaction((c) => markRepoMissing(c, "test/repo", "missing"));
          if (change === "儲存庫遺失後接回") await db.transaction((c) => repoFound(c, projectId, { id: 10, full_name: "test/repo" }));
          break;
        case "專案設定變更": await db.query("UPDATE projects SET config_version=config_version+1 WHERE id=$1", [projectId]); break;
        case "解除綁定後重新綁定":
          await db.query("DELETE FROM group_projects WHERE group_id=$1", [group]);
          await db.query("INSERT INTO group_projects(group_id,project_id) VALUES($1,$2)", [group, projectId]);
      }
      const updated = await read(task.id);
      expect(updated.version).toBeGreaterThan(task.version);
      await expectWaiting(updated, holds);
      if (change === "儲存庫遺失") return;
      await expectWaiting(await supplement(task.id), holds);
    });
  it("執行時分支消失，接回專案後的補充也不能改用預設分支執行", async () => {
    const task = await ask(useDevelop, explicitBranch);
    expect(task).toMatchObject({ status: "queued", target_branch: "develop", review_holds: {} });
    expect(await run(task.id, undefined, async () => { throw new BranchUnavailable("develop"); })).toMatchObject({ code: 0, status: "awaiting_approval" });
    expect((await read(task.id)).review_holds).toEqual({ branch: 2 });
    await db.transaction((c) => markRepoMissing(c, "test/repo", "missing"));
    await db.transaction((c) => repoFound(c, projectId, { id: 10, full_name: "test/repo" }));
    expect((await read(task.id)).target_branch).toBe("main");
    const updated = await supplement(task.id);
    expect(updated.status).toBe("awaiting_approval");
    expect(updated.review_holds).toEqual({ branch: 2 });
    const restored = await supplement(task.id, explicitBranch, useDevelop);
    expect(restored).toMatchObject({ status: "queued", target_branch: "develop", review_holds: {} });
  });
});

describe("人工核准只對當時的版本有效", () => {
  it.each(reasons.flatMap((reason) => (["修改需求", "結束後重新開啟"] as const).map((change) => [reason, change] as const)))(
    "%s：核准後%s，後續補充要再次核准", async (reason, change) => {
      if (reason === "來源需要確認") await start("discord");
      let task = await situations[reason]();
      if (task.missing.length) task = await supplement(task.id);
      const approved = await act(task.id, "approve");
      expect(approved).toMatchObject({ status: "queued", approved_version: task.version });
      if (change === "修改需求") await act(task.id, "amend", { summary: "查範例報表", acceptance: ["列出設定"] });
      else {
        await act(task.id, "cancel", { end_reason: "unclear" });
        await act(task.id, "reopen");
      }
      await expectWaiting(await supplement(task.id), task.review_holds!);
    });
  it.each(["回答", "一般補充"] as const)("核准後執行中只問一題：%s只依既有規則延續", async (way) => {
    const task = await situations.分支不明();
    await act(task.id, "approve");
    expect(await run(task.id, "要查哪一月？")).toMatchObject({ code: 1, status: "awaiting_approval" });
    const pending = await read(task.id);
    expect(pending).toMatchObject({ auto_continue_version: pending.version, review_holds: { branch: 1 } });
    if (way === "一般補充") return expectWaiting(await supplement(task.id), { branch: 1 });
    expect(await answer(pending)).toMatchObject({ status: "queued", review_holds: { branch: 1 } });
    expect(await run(task.id)).toMatchObject({ code: 1, status: "answered" });
  });
});

describe("不知道和已知沒有原因", () => {
  /** 升級前留下的任務：沒有原因資料，但可能已有舊許可。 */
  const legacy = async (task: Task) => {
    await db.query("UPDATE tasks SET review_holds=NULL,auto_continue_version=version WHERE id=$1", [task.id]);
    return read(task.id);
  };
  it("舊任務補充後要等人確認；新增原因、指定分支與連續補充都不會變成沒有原因", async () => {
    const task = await legacy(await ask("測試專案：請查範例報表", () => ({ acceptance: [] })));
    const updated = await supplement(task.id);
    await expectWaiting(updated, null);
    const [notice] = await db.query<{ text: string }>("SELECT text FROM notifications WHERE dedupe_key=$1", [`approval:${task.id}:${updated.version}`]);
    expect(notice.text).toContain(reviewHoldsUnknown);
    await expectWaiting(await supplement(task.id, () => uncertainBranch), null);
    await expectWaiting(await supplement(task.id, explicitBranch, useDevelop), null);
    expect((await act(task.id, "target", { target_branch: "main" })).review_holds).toBeNull();
    await expectWaiting(await supplement(task.id), null);
    await act(task.id, "approve");
    expect(await run(task.id, "要查哪一月？")).toMatchObject({ code: 1, status: "awaiting_approval" });
    expect((await read(task.id)).auto_continue_version).not.toBe((await read(task.id)).version);
    await expectWaiting(await answer(await read(task.id)), null);
    await act(task.id, "approve");
    expect(await run(task.id)).toMatchObject({ code: 1, status: "answered" });
  });
  it.each(["回答", "改接", "指定同一專案後回答"] as const)("舊任務的舊許可不能用：%s", async (way) => {
    const parent = await ask("測試專案：請查上一題", () => ({ title: "上一題" }));
    await expectAutomatic(parent);
    const created = await ask("測試專案：請查範例報表", () => ({ question, ...(way === "改接" && { question: null, missing: ["缺少月份", "缺少部門"] }) }));
    if (way === "改接") await db.query("UPDATE tasks SET missing='[]',question=NULL WHERE id=$1", [created.id]);
    let task = await legacy(created);
    if (way === "改接") {
      expect((await post(task, "relink", { parent_id: parent.id })).json().status).toBe("awaiting_approval");
      return expectWaiting(await read(task.id), null);
    }
    if (way !== "回答") {
      task = await act(task.id, "assign");
      expect(task.auto_continue_version).toBeNull();
      await db.query(`UPDATE tasks SET project_routing=project_routing||'{"status":"clear"}' WHERE id=$1`, [task.id]);
    }
    await expectWaiting(await answer(task), null);
  });
  it("升級不回填，可重複執行；資料庫拒絕不明原因、錯誤格式與未來版本", async () => {
    const task = await ask("測試專案：請查範例報表", () => ({ acceptance: [] }));
    expect(task.review_holds).toEqual({});
    await db.transaction(async (c) => {
      await c.query("ALTER TABLE tasks DROP COLUMN review_holds");
      await db.migrate(c);
      await c.query("UPDATE tasks SET review_holds='{}' WHERE false");
      await db.migrate(c);
      expect((await c.query("SELECT version,review_holds FROM tasks WHERE id=$1", [task.id])).rows).toEqual([{ version: 1, review_holds: null }]);
      expect((await c.query("SELECT column_default FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='tasks' AND column_name='review_holds'")).rows)
        .toEqual([{ column_default: null }]);
      expect((await c.query("SELECT conname FROM pg_constraint WHERE conrelid='tasks'::regclass AND conname LIKE 'tasks_review_holds%'")).rows)
        .toEqual([{ conname: "tasks_review_holds_check" }]);
    });
    await expectWaiting(await supplement(task.id), null);
    expect((await read(task.id)).version).toBe(2);
    for (const holds of ['{"member":1}', "[]", "1", "null", '{"branch":"第一版"}', '{"branch":0}', '{"branch":99}',
      '{"branch":[1]}', '{"branch":[]}', '{"branch":1.5}', '{"branch":{}}', '{"branch":null}', '{"branch":true}'])
      await expect(db.query("UPDATE tasks SET review_holds=$2 WHERE id=$1", [task.id, holds]), holds)
        .rejects.toMatchObject({ code: "23514", constraint: "tasks_review_holds_check" });
    await db.query("UPDATE tasks SET review_holds='{\"branch\":1,\"mode\":2}' WHERE id=$1", [task.id]);
    await db.migrate();
    await db.migrate();
    expect((await read(task.id)).review_holds).toEqual({ branch: 1, mode: 2 });
    await expect(db.query("UPDATE tasks SET review_holds='{\"branch\":[1]}' WHERE id=$1", [task.id]))
      .rejects.toMatchObject({ code: "23514", constraint: "tasks_review_holds_check" });
  });
  it("舊資料不合格時遷移失敗，不會自動刪除原因；修正後可再遷移", async () => {
    const task = await ask("測試專案：請查範例報表", () => ({ acceptance: [] }));
    await db.query("ALTER TABLE tasks DROP CONSTRAINT tasks_review_holds_check");
    try {
      await db.query("UPDATE tasks SET review_holds='{\"branch\":[1]}' WHERE id=$1", [task.id]);
      await expect(db.migrate()).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("tasks_review_holds_check") });
      expect((await read(task.id)).review_holds).toEqual({ branch: [1] });
    } finally {
      await db.query("UPDATE tasks SET review_holds='{\"branch\":1}' WHERE id=$1", [task.id]);
      await db.migrate();
    }
    expect((await read(task.id)).review_holds).toEqual({ branch: 1 });
    await expect(db.query("UPDATE tasks SET review_holds='{\"branch\":[]}' WHERE id=$1", [task.id]))
      .rejects.toMatchObject({ code: "23514", constraint: "tasks_review_holds_check" });
  });
  it("看板追問是已知沒有原因的新任務", async () => {
    const parent = await ask("測試專案：請查上一題");
    await expectAutomatic(parent);
    const child = await createFollowup(db, parent.id, "請查下一月", "範例管理者");
    expect(await read(child.id)).toMatchObject({ status: "queued", review_holds: {} });
  });
  it("從待挑選清單建立的任務保留各項目的原因；舊清單沒有資料就是不知道", async () => {
    await send("測試專案：請調整標題、欄寬與 develop 分支的排序");
    await triage((fresh) => ["標題", "欄寬", "排序"].map((name) => query(fresh, { taskType: "change", title: `調整${name}`, summary: `調整範例報表的${name}`,
      ...(name === "標題" && explicitBranch(fresh)), ...(name !== "標題" && uncertainBranch) })));
    const list = await db.one<{ id: string; version: number; items: { id: string; title: string }[] }>("SELECT id,version,items FROM pick_lists");
    const [old] = list.items.filter((item) => item.title === "調整排序");
    await db.query("UPDATE pick_lists SET items=(SELECT jsonb_agg(CASE WHEN i->>'id'=$1 THEN i-'review_holds' ELSE i END) FROM jsonb_array_elements(items) i)", [old.id]);
    const response = await app.inject({ method: "POST", url: `/api/pick-lists/${list.id}/resolve`, headers,
      payload: { version: list.version, itemIds: list.items.map((item) => item.id) } });
    expect(response.statusCode, response.body).toBe(200);
    expect(await db.query("SELECT title,review_holds FROM tasks ORDER BY title COLLATE \"C\"")).toEqual(expect.arrayContaining([
      { title: "調整標題", review_holds: {} },
      { title: "調整欄寬", review_holds: { branch: 1 } },
      { title: "調整排序", review_holds: null },
    ]));
  });
});

describe("重複送達與同時操作", () => {
  it.each(platforms)("%s：同一則補充重複送達，不會再次升版或失去原因", async (where) => {
    await start(where);
    const task = await situations.分支不明();
    const resend = await send("測試專案：補充查六月設定");
    await triage((fresh) => [query(fresh, { relatedTaskId: task.id })]);
    const updated = await read(task.id);
    await resend();
    await triage(() => { throw new Error("重複送達不應再次判讀"); });
    expect(await read(task.id)).toEqual(updated);
    await expectWaiting(updated, { branch: 1 });
  });
  it("併入讀取任務後有人先回答，保留回答並重新判讀，不覆寫新版本", async () => {
    const task = await heldQuestion();
    await send("測試專案：補充查六月設定");
    const transaction = db.transaction.bind(db);
    let answered = 0;
    const spy = vi.spyOn(db, "transaction").mockImplementation((work) => transaction((client) => work(new Proxy(client, {
      get(target, key) {
        if (key !== "query") return Reflect.get(target, key);
        return async (sql: string, params?: unknown[]) => {
          const result = await target.query(sql, params);
          if (!answered && sql.startsWith("SELECT *,task_project_confirmed(id)")) {
            answered++;
            spy.mockRestore();
            await answer(task);
          }
          return result;
        };
      },
    }))));
    const merge = () => triage((fresh) => [query(fresh, { relatedTaskId: task.id })]);
    await expect(merge()).rejects.toMatchObject({ statusCode: 409 });
    expect(answered).toBe(1);
    expect(await read(task.id)).toMatchObject({ version: 2, summary: expect.stringContaining("回答：六月"), review_holds: { branch: 1, attachment: 1 } });
    await merge();
    expect((await read(task.id)).version).toBe(3);
    await expectWaiting(await read(task.id), { branch: 1, attachment: 1 });
    expect(await db.one("SELECT triage_failures,triage_error FROM groups WHERE id=$1", [group])).toEqual({ triage_failures: 0, triage_error: null });
  });
  it("判讀期間管理者先核准，補充另開一題，不改已核准的版本與原因", async () => {
    const task = await situations.分支不明();
    await send("測試專案：補充查六月設定");
    await triage(async (fresh) => {
      await act(task.id, "approve");
      return [query(fresh, { relatedTaskId: task.id })];
    });
    expect(await read(task.id)).toMatchObject({ status: "queued", version: 1, approved_version: 1, summary: task.summary, review_holds: { branch: 1 } });
    expect(await db.query("SELECT parent_id,review_holds FROM tasks WHERE id<>$1", [task.id])).toEqual([{ parent_id: task.id, review_holds: {} }]);
  });
  it.each(["撤回先完成", "補充先完成"] as const)("撤回與補充同時進行（%s），兩個結果都保留來源原因", async (order) => {
    const task = await ask("測試專案：請查範例報表", () => ({ acceptance: [] }));
    await send("測試專案：補充查六月設定");
    const merge = () => triage((fresh) => [query(fresh, { relatedTaskId: task.id })]);
    if (order === "撤回先完成") {
      // 判讀完成、儲存之前撤回；交易讀到新版後計算完整狀態。
      await triage(async (fresh) => {
        await revoke(task.source_ids[0]);
        return [query(fresh, { relatedTaskId: task.id })];
      }).catch(() => merge());
    } else {
      await merge();
      expect((await read(task.id)).status).toBe("queued");
      await revoke(task.source_ids[0]);
    }
    const updated = await read(task.id);
    await expectWaiting(updated, { source: order === "撤回先完成" ? 2 : 3 });
    await expectWaiting(await supplement(task.id), updated.review_holds!);
  });
});

/** 已核准、執行中只問一題，正在等回答的查詢。 */
async function approvedQuestion(reason: Situation | "沒有原因" | "不知道", prompts: string | string[] = "要查哪一月？") {
  if (reason === "來源需要確認") await start("discord");
  let task: Task;
  if (reason === "沒有原因" || reason === "不知道") {
    task = await ask("測試專案：請查範例報表");
    if (reason === "不知道") await db.query("UPDATE tasks SET review_holds=NULL WHERE id=$1", [task.id]);
  } else {
    task = await situations[reason]();
    if (task.missing.length) task = await supplement(task.id);
    if (task.status === "awaiting_approval") await act(task.id, "approve");
  }
  expect(await read(task.id)).toMatchObject({ status: "queued" });
  expect(await run(task.id, prompts)).toMatchObject({ code: 1, status: "awaiting_approval" });
  return read(task.id);
}

describe("補問例外只延續同一連串的問與答", () => {
  it.each([...reasons, "沒有原因", "不知道"] as const)("%s：補問後指定同一專案再回答，只有已知沒有原因才自動執行", async (reason) => {
    const pending = await approvedQuestion(reason);
    if (reason !== "不知道") expect(pending.auto_continue_version).toBe(pending.version);
    const assigned = await act(pending.id, "assign");
    expect(assigned).toMatchObject({ version: pending.version + 1, approved_version: null, review_holds: pending.review_holds });
    expect(assigned.question?.text).toBe("要查哪一月？");
    const answered = await answer(assigned);
    if (reason !== "沒有原因") return expectWaiting(answered, pending.review_holds);
    expect(answered).toMatchObject({ status: "queued", review_holds: {} });
    expect(await run(pending.id)).toMatchObject({ code: 1, status: "answered" });
  });
  it.each(["改接", "修改假設", "換類型兩次", "選分支", "換專案", "專案設定變更", "來源撤回", "兩個問題"] as const)(
    "分支不明：補問後%s，再回答要等人確認", async (change) => {
      let parent: Task | undefined;
      if (change === "改接") {
        parent = await ask("測試專案：請查上一題", () => ({ title: "上一題" }));
        await expectAutomatic(parent);
      }
      const pending = await approvedQuestion("分支不明", change === "兩個問題" ? ["要查哪一月？", "要查哪個部門？"] : undefined);
      switch (change) {
        case "改接": expect((await post(pending, "relink", { parent_id: parent!.id })).statusCode).toBe(200); break;
        case "修改假設":
          await db.query(`UPDATE tasks SET assumptions='["每月整理"]' WHERE id=$1`, [pending.id]);
          await act(pending.id, "assumption", { index: 0, value: "每週整理" });
          break;
        case "換類型兩次": for (const mode of ["change", "query"]) await act(pending.id, "mode", { mode }); break;
        case "選分支": await act(pending.id, "target", { target_branch: "develop" }); break;
        case "換專案": await act(pending.id, "assign", { project_id: await secondProject() }); break;
        case "專案設定變更": await db.query("UPDATE projects SET config_version=config_version+1 WHERE id=$1", [projectId]); break;
        case "來源撤回": await revoke(pending.source_ids[0]);
      }
      const current = await read(pending.id);
      if (change === "兩個問題") expect(current.auto_continue_version).not.toBe(current.version);
      else expect(current.version).toBeGreaterThan(pending.version);
      await expectWaiting(await answer(current));
    });
  it("分支不明：第二次補問也可回答，之後的一般補充要等人確認", async () => {
    const first = await approvedQuestion("分支不明");
    expect(await answer(first)).toMatchObject({ status: "queued", review_holds: { branch: 1 } });
    expect(await run(first.id, "要比較哪一月？")).toMatchObject({ code: 1, status: "awaiting_approval" });
    const second = await read(first.id);
    expect(second.auto_continue_version).toBe(second.version);
    await expectWaiting(await supplement(first.id), { branch: 1 });
  });
});

const unclearProject = { status: "uncertain", basis: "none", reason: "專案不明", evidence: [] } satisfies TriageDecision["routing"];
const guessedBranch = (name: string | null) =>
  ({ targetBranch: { name, basis: "uncertain", reason: "專案還不明", evidence: [] } }) satisfies Partial<TriageDecision>;
const naming = (fresh: Message[], id: string, name: string): Partial<TriageDecision> => ({ projectId: id,
  routing: { status: "clear", basis: "explicit", reason: "訊息指名專案",
    evidence: [{ kind: "message", sourceId: fresh.find((m) => m.text?.includes(name))!.id, quote: name }] } });

describe("專案不明時，只有確實提到分支才保留分支原因", () => {
  it.each(platforms.flatMap((where) => (["main", null] as const).map((name) => [where, name] as const)))(
    "%s：專案證據不足、建議分支 %s，之後指名另一專案仍自動執行", async (where, name) => {
      await start(where);
      const other = await secondProject();
      const task = await ask("請查範例報表", () => ({ routing: unclearProject, ...guessedBranch(name) }));
      expect(task).toMatchObject({ status: "awaiting_approval", project_id: projectId, review_holds: {} });
      await send("示範專案：查六月設定");
      await triage((fresh) => [query(fresh, { relatedTaskId: task.id, ...naming(fresh, other, "示範專案") })]);
      const updated = await read(task.id);
      expect(updated).toMatchObject({ project_id: other, version: 2 });
      await expectAutomatic(updated);
    });
  it("專案證據不足、建議分支 main，之後確認同一專案仍自動執行", async () => {
    const task = await ask("請查範例報表", () => ({ routing: unclearProject, ...guessedBranch("main") }));
    await expectAutomatic(await supplement(task.id));
  });
  it("專案證據不足、沒有建議分支，之後確認同一專案要確認分支，和 main 相同", async () => {
    const task = await ask("請查範例報表", () => ({ routing: unclearProject, ...guessedBranch(null) }));
    expect(task.review_holds).toEqual({});
    await expectWaiting(await supplement(task.id), { branch: 2 });
  });
  it.each(["請查 develop 分支的範例報表", "請查 develop 的範例報表"])("專案不明但需求提到分支（%s），補充後仍要確認分支", async (text) => {
    const task = await ask(text, () => ({ routing: unclearProject, ...uncertainBranch }));
    expect(task).toMatchObject({ target_branch: "main", review_holds: { branch: 1 } });
    await expectWaiting(await supplement(task.id), { branch: 1 });
  });
  // 已知限制：release-2 不在分支清單，也沒有分支字詞，無法和只缺專案的一般查詢分開；和 main 一樣自動執行。
  it("專案不明、提到不在清單的 release-2，補充後自動執行，和 main 相同", async () => {
    const task = await ask("請查 release-2 的報表", () => ({ routing: unclearProject, ...uncertainBranch }));
    expect(task.review_holds).toEqual({});
    await expectAutomatic(await supplement(task.id));
  });
  it.each([
    ["請查 develop 分支的範例報表", { branch: 1 }],
    ["請查這個分支的範例報表", { branch: 1 }],
    ["請查各分支機構的報表", {}],
    ["請查各分支單位的報表", {}],
  ] as const)("沒有專案、需求是「%s」", async (text, holds) => {
    const task = await ask(text, () => ({ projectId: null, routing: undefined }));
    expect(task).toMatchObject({ project_id: null, status: "awaiting_approval", review_holds: holds });
    const updated = await supplement(task.id);
    if (Object.keys(holds).length) await expectWaiting(updated, holds);
    else await expectAutomatic(updated);
  });
});

describe("待挑選清單與同時寫入", () => {
  it.each(["沿用預設", "明確指定"] as const)("清單項目分支不明，補充%s後建立的任務", async (way) => {
    await send("測試專案：請調整標題、欄寬與排序");
    await triage((fresh) => ["標題", "欄寬", "排序"].map((name) => query(fresh, {
      taskType: "change", title: `調整${name}`, summary: `調整範例報表的${name}`, ...uncertainBranch })));
    const before = await db.one<{ items: { id: string; title: string; review_holds: ReviewHolds }[] }>("SELECT items FROM pick_lists");
    const item = before.items.find((i) => i.title === "調整標題")!;
    expect(item.review_holds).toEqual({ branch: 1 });
    await send(way === "明確指定" ? useDevelop : "測試專案：標題用粗體");
    await triage((fresh) => [query(fresh, { taskType: "change", relatedListItemId: item.id, ...(way === "明確指定" && explicitBranch(fresh)) })]);
    const list = await db.one<{ id: string; version: number }>("SELECT id,version FROM pick_lists");
    const response = await app.inject({ method: "POST", url: `/api/pick-lists/${list.id}/resolve`, headers,
      payload: { version: list.version, itemIds: [item.id] } });
    expect(response.statusCode, response.body).toBe(200);
    const created = await latest();
    expect(created).toMatchObject({ status: "awaiting_approval", approved_version: null,
      review_holds: way === "明確指定" ? {} : { branch: 1 }, target_branch: way === "明確指定" ? "develop" : "main" });
    expect(created.source_ids).toHaveLength(2);
  });
  it("併入檢查來源之後、寫入之前來源被標記需要確認，不給許可", async () => {
    const task = await ask("測試專案：請查範例報表", () => ({ acceptance: [] }));
    await send("測試專案：補充查六月設定");
    const transaction = db.transaction.bind(db);
    let flagged = 0;
    const spy = vi.spyOn(db, "transaction").mockImplementation((work) => transaction((client) => work(new Proxy(client, {
      get(target, key) {
        if (key !== "query") return Reflect.get(target, key);
        return async (sql: string, params?: unknown[]) => {
          if (!flagged && typeof sql === "string" && sql.startsWith("UPDATE tasks SET title=$2")) {
            flagged++;
            spy.mockRestore();
            // 不經群組鎖、從另一個連線直接改旗標：檢查已經做過，寫入還沒開始。
            await db.query("UPDATE messages SET needs_source_review=true WHERE id=$1", [task.source_ids[0]]);
          }
          return target.query(sql, params);
        };
      },
    }))));
    await triage((fresh) => [query(fresh, { relatedTaskId: task.id })]);
    expect(flagged).toBe(1);
    const updated = await read(task.id);
    expect(updated.version).toBe(2);
    expect(updated.auto_continue_version).toBeNull();
    expect(await db.one("SELECT needs_source_review FROM messages WHERE id=$1", [task.source_ids[0]])).toEqual({ needs_source_review: true });
  });
});
