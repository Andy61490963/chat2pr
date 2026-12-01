import { createHash, createHmac } from "node:crypto";
import sharp from "sharp";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../server/app.js";
import { Budget } from "../server/budget.js";
import { discordId } from "../server/chat-platform.js";
import { ingestDiscord } from "../server/discord.js";
import { Execution, type PhaseResult, type Runner } from "../server/execution.js";
import { GitHub } from "../server/github.js";
import { imageLimits, type ImageObservationDraft } from "../server/image-context.js";
import { Line } from "../server/line.js";
import { downloadPendingImages } from "../server/maintenance.js";
import { Triage, type Classifier } from "../server/triage.js";
import type { Action, Message, Task, TriageDecision } from "../shared/types.js";
import { db, fixture, reset, session } from "./helpers.js";

// #318：沒送給 AI 的圖片留在需求來源裡。所有名稱、憑證與圖片都是虛構資料。
vi.mock("../server/config.js", async (original) => ({
  ...(await original<typeof import("../server/config.js")>()),
  secrets: () => ({ lineSecret: "ExampleSecret318", lineToken: "ExampleToken318" }),
}));

type Platform = "line" | "discord";
type Mode = "change" | "query";
const channel = "100000000000000001";
const botId = "100000000000000002";
const combinations = (["line", "discord"] as const).flatMap((where) =>
  (["change", "query"] as const).map((mode) => [where, mode] as const));

let app: Awaited<ReturnType<typeof buildApp>>;
let headers: Awaited<ReturnType<typeof session>>;
let projectId: string;
let group: string;
let platform: Platform;
let sequence: number;
let imageDownload: "ok" | "failed";
const line = new Line(db);

beforeEach(async () => {
  await reset();
  projectId = await fixture();
  await db.query("UPDATE groups SET reply_mode='off'");
  sequence = 0;
  imageDownload = "ok";
  platform = "line";
  group = "group-a";
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = new URL(input);
    if (!["api-data.line.me", "cdn.discordapp.com"].includes(url.hostname))
      throw new Error("測試不可連線到其他主機");
    if (url.pathname.includes("spec")) return new Response("表格欄寬改為 360px");
    if (imageDownload === "failed") return new Response(null, { status: 404 });
    const background = `#${createHash("sha256").update(url.pathname).digest("hex").slice(0, 6)}`;
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background } }).png().toBuffer();
    return new Response(new Uint8Array(png), { headers: { "content-type": "image/png" } });
  });
  app = await buildApp(db);
  headers = await session();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await app.close();
});
afterAll(() => db.close());

async function start(next: Platform) {
  if (next === "line") return;
  platform = next;
  group = discordId(channel);
  await db.query(
    "INSERT INTO groups(id,name,platform,enabled,trigger_mode,reply_mode) VALUES($1,'範例伺服器／#需求','discord',true,'auto','off')",
    [group]);
  await db.query("INSERT INTO group_projects(group_id,project_id) VALUES($1,$2)", [group, projectId]);
}
const nextId = () => String(200000000000000000n + BigInt(++sequence));

async function webhook(event: object) {
  const payload = JSON.stringify({ events: [{ webhookEventId: nextId(), source: { type: "group", groupId: group }, ...event }] });
  const response = await app.inject({ method: "POST", url: "/webhooks/line", payload, headers: {
    "content-type": "application/json",
    "x-line-signature": createHmac("sha256", "ExampleSecret318").update(payload).digest("base64"),
  } });
  expect(response.statusCode).toBe(200);
}

/** LINE 每張圖是一則訊息；Discord 把文字與圖片放在同一則訊息。 */
async function send({ images = 0, text = "", quote }: { images?: number; text?: string; quote?: string }) {
  if (platform === "line") {
    for (let i = 0; i < images; i++) await webhook({ type: "message", message: { id: nextId(), type: "image" } });
    if (text) await webhook({ type: "message", message: { id: nextId(), type: "text", text, quotedMessageId: quote } });
    return;
  }
  await ingestDiscord(db, {
    type: "create", id: nextId(), channel, botId, author: { id: "100000000000000003", name: "小林" },
    name: "範例伺服器／#需求", text, quotedId: quote?.replace(/^discord:|:image:.*$/g, ""),
    images: Array.from({ length: images }, () =>
      `https://cdn.discordapp.com/attachments/${channel}/${nextId()}/example.png`),
  });
}

const decision = (sourceIds: string[], extra: Partial<TriageDecision> = {}): TriageDecision => ({
  kind: "request", projectId: null, title: "調整範例表格", summary: "依圖片調整範例表格欄寬",
  acceptance: ["欄寬為 360px"], sourceIds, risks: [], missing: [], relatedTaskId: null, suggestions: [],
  question: null, assumptions: [], imageSourceIds: [], imageReferenceResolution: "none", ...extra,
});
const askForImage = {
  kind: "clarification", missing: ["有一張圖片沒有看到內容"],
  question: { text: "請補傳沒有看到的那張圖片。", choices: [] },
} satisfies Partial<TriageDecision>;

const ids = (messages: Message[]) => messages.map((m) => m.id);
/** 替身分類器只為真的送出的圖片寫觀察；回傳模型看到的資料與送出的圖片。 */
async function triage(decide: (fresh: Message[]) => TriageDecision[]) {
  let input!: Parameters<Classifier["classify"]>[0];
  const github = new GitHub();
  github.context = async () => ({ sha: "base", paths: [], files: {}, truncated: false,
    branches: { names: ["main"], defaultBranch: "main", truncated: false }, branchError: null });
  await new Triage(db, { classify: async (request) => {
    input = request;
    const decisions = decide(request.messages.filter((m) => !m.contextOnly));
    const ignored = new Set(decisions.filter((d) => d.kind === "ignore").flatMap((d) => d.sourceIds));
    const observations = request.messages.filter((m) => m.image).map((m): ImageObservationDraft => ({
      sourceId: m.id, summary: "範例表格截圖", text: "", uncertainties: [],
      intent: ignored.has(m.id) ? "reference" : "change_request",
    }));
    return Object.assign(decisions, { observations });
  } }, github, line, new Budget(db)).process(group);
  return { input, sent: ids(input.messages.filter((m) => m.image)).sort() };
}
/** 成員補充。真正的模型不一定會接到這一題，這裡由替身固定指定。 */
const supplement = (task: Task, extra: Partial<TriageDecision> = {}) =>
  triage((fresh) => [decision(ids(fresh), { relatedTaskId: task.id, taskType: task.mode, ...extra })]);

const latestTask = async () => (await db.query<Task>("SELECT * FROM tasks ORDER BY created_at DESC LIMIT 1"))[0];
async function detail(id: string) {
  const response = await app.inject({ url: `/api/tasks/${id}`, headers });
  expect(response.statusCode).toBe(200);
  return response.json() as {
    task: Task; projectReview: { binding_version: number; config_version: number };
    sources: { id: string; type: string; has_image: boolean }[]; images: { id: string; valid: boolean }[];
  };
}
async function act(id: string, action: Action, body: object = {}) {
  const { task, projectReview } = await detail(id);
  return app.inject({ method: "POST", url: `/api/tasks/${id}/actions`, headers, payload: {
    action, version: task.version, project_id: task.project_id ?? projectId,
    target_branch: task.target_branch ?? undefined, binding_version: projectReview.binding_version,
    config_version: projectReview.config_version ?? undefined, ...body,
  } });
}
async function must(id: string, action: Action, body: object = {}) {
  const response = await act(id, action, body);
  expect(response.statusCode, response.body).toBe(200);
}
const amendment = { summary: "把範例表格欄寬改為 360px。", acceptance: ["欄寬為 360px"] };

/** 真正的執行流程與檢查；只替換 GitHub 和工作容器。 */
async function run(id: string) {
  const seen = { code: 0, issues: 0, images: [] as string[], documents: [] as unknown[] };
  const github = new GitHub();
  github.base = async () => "base-sha";
  github.archive = async () => new Blob(["archive"]).stream();
  github.ensureIssue = async () => { seen.issues++; return { number: 1, url: "https://github.com/test/repo/issues/1" }; };
  github.findPr = async () => undefined!;
  github.publish = async (_project, _task, _files, _report, guard) => {
    await guard?.();
    return { number: 2, html_url: "https://github.com/test/repo/pull/2" } as Awaited<ReturnType<GitHub["publish"]>>;
  };
  const runner: Runner = {
    async upload() {},
    async call<T>(path: string, raw: unknown): Promise<T> {
      const body = raw as { phase?: string; job?: { images: { id: string }[]; prompt: string } };
      const result: PhaseResult = { exitCode: 0, stdout: "", stderr: "" };
      if (path === "phase" && body.phase === "code") {
        seen.code++;
        seen.images = body.job!.images.map((image) => image.id).sort();
        seen.documents = JSON.parse(body.job!.prompt).documents ?? [];
        result.stdout = JSON.stringify({ final: "範例表格已處理完成。" });
      }
      if (path === "phase" && body.phase === "collect")
        result.stdout = JSON.stringify({ files: [{ path: "src/table.ts", content: "YQ==", mode: "100644" }] });
      if (path === "phase" && body.phase === "review")
        result.stdout = JSON.stringify({ final: JSON.stringify({ passed: true, findings: [] }) });
      return result as T;
    },
  };
  await new Execution(db, github, line, new Budget(db), runner).execute(id);
  const { task } = await detail(id);
  return { ...seen, status: task.status, error: task.last_error };
}

type Outcome = { approve: number; error: string | null; status?: string };
/** 照看板順序處理：指定專案、補完需求、核准。核准成功就執行到底。 */
async function approveAndRun(id: string): Promise<Outcome> {
  let { task } = await detail(id);
  if (task.status === "awaiting_approval") {
    if (!task.project_id) await must(id, "assign");
    ({ task } = await detail(id));
    if (task.missing.length || task.question) await must(id, "amend", amendment);
    const approval = await act(id, "approve");
    if (approval.statusCode !== 200) return { approve: approval.statusCode, error: approval.json().error };
  }
  return { approve: 200, ...(await run(id)) };
}
/** 只接受兩種結果：核准前說明圖片問題，或確實完成。核准後才失敗就是 #318。 */
function expectFinishedOrBlocked({ approve, status, error }: Outcome) {
  if (approve !== 200) return expect({ approve, error }).toEqual({ approve: 409, error: expect.stringContaining("圖片") });
  expect({ status, error }).toEqual({ status: expect.stringMatching(/^(ready|answered)$/), error: null });
}

/** 形狀 A：7 張圖都是來源，第 7 張沒有送出；待確認、沒有專案、3 項缺漏與一個問題。 */
async function shapeA(mode: Mode = "change") {
  await send({ images: 7 });
  const { sent } = await triage((fresh) => [decision(ids(fresh), { ...askForImage, taskType: mode })]);
  const task = await latestTask();
  const unsent = task.source_ids.filter((id) => !sent.includes(id));
  expect(task).toMatchObject({ status: "awaiting_approval", project_id: null, question: askForImage.question });
  expect([task.source_ids.length, sent.length, (await detail(task.id)).images.length, unsent.length, task.missing.length])
    .toEqual([7, 6, 6, 1, 3]);
  return { task, unsent: unsent[0] };
}
/** 形狀 B：閒聊圖片先用完 6 張名額；需求只有 1 則文字與 1 張沒送出的圖片。 */
async function shapeB(mode: Mode = "change") {
  let unsent = "";
  await send({ images: 6 });
  await send({ images: 1, text: "請依附圖調整範例表格欄寬" });
  await triage((fresh) => {
    unsent = fresh.find((m) => m.type === "image" && !m.image)!.id;
    const request = [fresh.find((m) => m.type === "text")!.id, unsent];
    return [
      decision(ids(fresh).filter((id) => !request.includes(id)), { kind: "ignore", acceptance: [] }),
      decision(request, { ...askForImage, taskType: mode }),
    ];
  });
  const task = await latestTask();
  expect(await db.query("SELECT id FROM tasks")).toHaveLength(1);
  expect(task).toMatchObject({ status: "awaiting_approval", project_id: null, question: askForImage.question });
  expect([task.source_ids.length, (await detail(task.id)).images.length, task.missing.length]).toEqual([2, 0, 3]);
  return { task, unsent };
}
/** 形狀 C：4 份不支援的文件與 2 則文字；7 項缺漏與一個問題。 */
async function shapeC() {
  for (let i = 1; i <= 4; i++)
    await webhook({ type: "message", message: { id: nextId(), type: "file", fileName: `範例規格-${i}.bin`, fileSize: 12 } });
  await send({ text: "請照附件調整範例表格" });
  await send({ text: "四份都要看" });
  await triage((fresh) => [decision(ids(fresh), {
    kind: "clarification", acceptance: [], missing: ["看不到附件內容"],
    question: { text: "請把附件轉成可以讀取的格式。", choices: [] },
  })]);
  const task = await latestTask();
  expect(task).toMatchObject({ status: "awaiting_approval", project_id: null });
  expect([task.source_ids.length, task.missing.length, !!task.question]).toEqual([6, 7, true]);
  return task;
}

describe("應有行為：核准前處理或擋下沒送出的圖片", () => {
  it.each(combinations)("形狀 A（%s，%s）", async (where, mode) => {
    await start(where);
    expectFinishedOrBlocked(await approveAndRun((await shapeA(mode)).task.id));
  });

  it.each(combinations)("形狀 B（%s，%s）", async (where, mode) => {
    await start(where);
    expectFinishedOrBlocked(await approveAndRun((await shapeB(mode)).task.id));
  });

  it.each(combinations)("形狀 B 補傳一張並併入（%s，%s）", async (where, mode) => {
    await start(where);
    const { task } = await shapeB(mode);
    await send({ images: 1, text: "補上沒看到的圖片" });
    const { sent } = await supplement(task);
    const merged = await detail(task.id);
    expect(merged.task).toMatchObject({ id: task.id, missing: [], question: null });
    expect(merged.images.map((image) => image.id)).toEqual(sent);
    expectFinishedOrBlocked(await approveAndRun(task.id));
  });

  it.each(["line", "discord"] as const)("同一需求有 5 張沒送出，只補 1 張（%s）", async (where) => {
    await start(where);
    if (where === "discord") await send({ images: 10 });
    await send({ images: where === "discord" ? 1 : 11, text: "請依附圖調整範例表格欄寬" });
    const { sent } = await triage((fresh) => [decision(ids(fresh), askForImage)]);
    expect(sent).toHaveLength(6);
    const task = await latestTask();
    await send({ images: 1, text: "補上其中一張" });
    await supplement(task);
    const merged = await detail(task.id);
    expect(merged.task).toMatchObject({ id: task.id, missing: [], question: null });
    expect(merged.images).toHaveLength(7);
    expectFinishedOrBlocked(await approveAndRun(task.id));
  });

  it.each(["line", "discord"] as const)("查詢補圖後專案明確，不可略過人工自動排程再失敗（%s）", async (where) => {
    await start(where);
    const { task } = await shapeB("query");
    await send({ images: 1, text: "測試專案：補上沒看到的圖片" });
    await triage((fresh) => {
      const text = fresh.find((m) => m.type === "text")!;
      return [decision(ids(fresh), {
        relatedTaskId: task.id, taskType: "query", projectId,
        routing: { status: "clear", basis: "explicit", reason: "訊息指名專案",
          evidence: [{ kind: "message", sourceId: text.id, quote: "測試專案" }] },
      })];
    });
    const { status } = (await detail(task.id)).task;
    const ran = status === "queued" ? await run(task.id) : null;
    expect({ afterMerge: status, ran: ran && { status: ran.status, error: ran.error } })
      .toEqual({ afterMerge: "awaiting_approval", ran: null });
    expectFinishedOrBlocked(await approveAndRun(task.id));
  });
});

const imageBlocked = {
  approve: 200, status: "failed", code: 0, issues: 0,
  error: expect.stringMatching(/^系統問題[^\n]*系統發生預期外的錯誤。\n錯誤重點：圖片來源尚未固定到需求版本/),
};

describe("現況：今天可用的做法", () => {
  it.each(combinations)("形狀 B：引用原本那張圖並併入，AI 看過後可執行（%s，%s）", async (where, mode) => {
    await start(where);
    const { task, unsent } = await shapeB(mode);
    await send({ text: "這是剛才沒有看到的內容", quote: unsent });
    const { sent } = await supplement(task);
    expect(sent).toEqual([unsent]);
    expect((await detail(task.id)).images).toMatchObject([{ id: unsent, valid: true }]);
    expect(await approveAndRun(task.id)).toMatchObject({
      approve: 200, error: null, status: mode === "query" ? "answered" : "ready", images: [unsent],
    });
  });

  it.each(combinations.flatMap((c) => (["A", "B"] as const).map((shape) => [shape, ...c] as const)))(
    "形狀 %s：結束舊任務，另送 6 張以內的完整需求（%s，%s）",
    async (shape, where, mode) => {
      await start(where);
      const { task: old } = await (shape === "A" ? shapeA : shapeB)(mode);
      await must(old.id, "reject", { end_reason: "unclear" });
      expect(await db.query("SELECT id FROM runs")).toHaveLength(0);
      expect(await db.query("SELECT id FROM notifications WHERE group_id IS NOT NULL")).toHaveLength(0);

      await send({ images: 6, text: "請依這次附的六張截圖調整範例表格欄寬" });
      const { input, sent } = await triage((fresh) => [decision(ids(fresh), { taskType: mode })]);
      expect(input.context).not.toHaveProperty("recentRejections");
      const fresh = await latestTask();
      expect(fresh.id).not.toBe(old.id);
      expect(fresh.source_ids.some((id) => old.source_ids.includes(id))).toBe(false);
      expect(await approveAndRun(fresh.id)).toMatchObject({
        approve: 200, error: null, status: mode === "query" ? "answered" : "ready", images: sent,
      });
      expect((await detail(old.id)).task).toMatchObject({ status: "rejected", version: old.version });
    });

  it.each(["change", "query"] as const)("形狀 B：Discord 編輯原訊息後重新判讀並併入，可執行（%s）", async (mode) => {
    await start("discord");
    const { task, unsent } = await shapeB(mode);
    await ingestDiscord(db, {
      type: "update", id: unsent.replace(/^discord:|:image:.*$/g, ""), channel, botId,
      editedAt: "2026-12-01T01:00:00.000Z", text: "請依附圖把範例表格欄寬改為 360px",
    });
    expect(await supplement(task)).toMatchObject({ sent: [unsent] });
    expect((await detail(task.id)).task).toMatchObject({ id: task.id, missing: [] });
    expect(await approveAndRun(task.id)).toMatchObject({
      approve: 200, error: null, status: mode === "query" ? "answered" : "ready", images: [unsent],
    });
  });

  it("形狀 A 拆成兩題：第一題核准後，第二題即使被接到第一題也會另開", async () => {
    const { task: old } = await shapeA();
    await must(old.id, "reject", { end_reason: "unclear" });
    await send({ images: 6, text: "第一部分：調整表格欄寬" });
    await triage((fresh) => [decision(ids(fresh))]);
    const first = await latestTask();
    expect(await approveAndRun(first.id)).toMatchObject({ status: "ready", error: null });
    await send({ images: 1, text: "第二部分：調整表格標題" });
    const { sent } = await supplement(first, { title: "調整範例標題" });
    const second = await latestTask();
    expect(second).toMatchObject({ parent_id: first.id, status: "awaiting_approval" });
    expect((await detail(second.id)).images).toMatchObject([{ id: sent[0], valid: true }]);
  });

  it("形狀 C：不支援的文件沒有同樣的阻擋；改寫需求後可執行，但 AI 拿不到文件", async () => {
    const task = await shapeC();
    await must(task.id, "assign");
    expect((await act(task.id, "approve")).json().error).toBe("請先補充缺漏資訊與驗收條件，再核准");
    expect(await approveAndRun(task.id)).toMatchObject({ approve: 200, status: "ready", error: null, code: 1, documents: [] });
  });

  it("形狀 C：補傳可讀文件並併入後，AI 取得新文件內容", async () => {
    const task = await shapeC();
    await webhook({ type: "message", message: { id: "spec", type: "file", fileName: "範例規格.txt", fileSize: 24 } });
    await send({ text: "這是轉成文字的規格" });
    await supplement(task);
    expect((await detail(task.id)).task).toMatchObject({ id: task.id, missing: [], question: null });
    expect(await approveAndRun(task.id)).toMatchObject({
      approve: 200, status: "ready", error: null,
      documents: [{ name: "範例規格.txt", text: "表格欄寬改為 360px" }],
    });
  });
});

describe("現況：今天沒有用的做法", () => {
  it("形狀 A：引用第 7 張會變成 7 筆引用，核准後仍以系統錯誤失敗", async () => {
    const { task, unsent } = await shapeA();
    await send({ text: "這是剛才沒有看到的內容", quote: unsent });
    await supplement(task);
    expect((await detail(task.id)).images).toHaveLength(7);
    expect(await approveAndRun(task.id)).toMatchObject({
      ...imageBlocked,
      error: expect.stringMatching(/系統發生預期外的錯誤。\n錯誤重點：圖片超過單次處理上限/),
    });
  });

  it("切換類型、改分支、重新開啟與修改需求都不會移除來源；重試也一樣失敗", async () => {
    const { task } = await shapeB();
    vi.spyOn(GitHub.prototype, "base").mockResolvedValue("base-sha");
    await must(task.id, "assign");
    await must(task.id, "mode", { mode: "query" });
    await must(task.id, "mode", { mode: "change" });
    await must(task.id, "target", { target_branch: "develop" });
    await must(task.id, "reject", { end_reason: "unclear" });
    await must(task.id, "reopen");
    expect((await detail(task.id)).task.source_ids).toEqual(task.source_ids);
    expect(await approveAndRun(task.id)).toMatchObject(imageBlocked);
    await must(task.id, "retry");
    expect({ approve: 200, ...(await run(task.id)) }).toMatchObject(imageBlocked);
    await must(task.id, "amend", amendment);
    expect(await approveAndRun(task.id)).toMatchObject(imageBlocked);
    // 三次都占用一次執行紀錄，即使沒有開始修改。
    expect(await db.query("SELECT id FROM runs")).toHaveLength(3);
  });

  it("把查詢改接到另一題會直接排程，沒有再按核准，仍以系統錯誤失敗", async () => {
    await send({ text: "請查範例表格設定" });
    await triage((fresh) => [decision(ids(fresh), { taskType: "query" })]);
    const parent = await latestTask();
    expect(await approveAndRun(parent.id)).toMatchObject({ status: "answered" });
    await send({ images: 7 });
    await triage((fresh) => [decision(ids(fresh), { ...askForImage, title: "查詢範例圖片", taskType: "query" })]);
    const task = await latestTask();
    await must(task.id, "amend", amendment);
    const { version } = (await detail(task.id)).task;
    const relinked = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/relink`, headers,
      payload: { version, parent_id: parent.id } });
    expect(relinked.json()).toMatchObject({ status: "queued" });
    expect({ approve: 200, ...(await run(task.id)) }).toMatchObject(imageBlocked);
  });

  it.each(["下載失敗", "總容量超過上限"])("不只 6 張上限：%s也會留下同樣的來源", async (reason) => {
    const bytes = imageLimits.bytes;
    if (reason === "下載失敗") imageDownload = "failed";
    else imageLimits.bytes = 1;
    try {
      await send({ images: 1, text: "請依附圖調整範例表格欄寬" });
      expect((await triage((fresh) => [decision(ids(fresh), askForImage)])).sent).toEqual([]);
    } finally {
      imageLimits.bytes = bytes;
      imageDownload = "ok";
    }
    await downloadPendingImages(db, line);
    expect(await approveAndRun((await latestTask()).id)).toMatchObject(imageBlocked);
  });

  it.each(["change", "query"] as const)("送出回答（%s）只回答問題，缺漏仍在；再修改並核准仍失敗", async (mode) => {
    const { task } = await shapeB(mode);
    await must(task.id, "assign");
    const { version } = (await detail(task.id)).task;
    const answered = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/answer`, headers,
      payload: { version, text: "不需要那張圖片" } });
    expect(answered.json()).toMatchObject({ status: "awaiting_approval" });
    expect((await act(task.id, "approve")).json().error).toBe("請先補充缺漏資訊與驗收條件，再核准");
    expect(await approveAndRun(task.id)).toMatchObject(imageBlocked);
  });

  it("背景下載讓看板看得到原圖，但沒有圖片參考，仍不能執行", async () => {
    const { task, unsent } = await shapeB();
    await downloadPendingImages(db, line);
    const view = await detail(task.id);
    expect(view.sources.find((source) => source.id === unsent)).toMatchObject({ has_image: true });
    expect(view.images).toEqual([]);
    expect(await approveAndRun(task.id)).toMatchObject(imageBlocked);
  });

  it.each([["撤回", "來源訊息已撤回"], ["到期", "來源訊息已到期"]])(
    "沒送出的圖片%s後連修改需求都會被拒絕", async (change, text) => {
      const { task, unsent } = await shapeB();
      await must(task.id, "assign");
      if (change === "撤回") await webhook({ type: "unsend", unsend: { messageId: unsent } });
      else await db.query("UPDATE messages SET received_at=now()-interval '31 days' WHERE id=$1", [unsent]);
      const response = await act(task.id, "amend", amendment);
      expect([response.statusCode, response.json().error])
        .toEqual([409, `${text}，請結束這題，從仍可查看的訊息重新提出。`]);
    });

  it("群組開啟回覆時，執行失敗會把系統錯誤送到群組", async () => {
    await db.query("UPDATE groups SET reply_mode='results'");
    const { task } = await shapeB();
    expect(await approveAndRun(task.id)).toMatchObject(imageBlocked);
    expect(await db.query("SELECT text FROM notifications WHERE kind='group_failed'")).toEqual([
      { text: "這則需求處理時遇到系統問題：系統發生預期外的錯誤。系統發生預期外的錯誤，請管理者查看執行紀錄。" },
    ]);
  });
});

describe("現況：結束後重送時，程式規則與模型決定的分界", () => {
  it.each([
    ["not_for_ai", true], ["not_settled", true], ["unclear", false], ["no_project", false],
    ["duplicate", false], ["other", false],
  ] as const)("拒絕原因 %s：是否交給模型當相似拒絕參考為 %s", async (end_reason, included) => {
    const { task } = await shapeA();
    await must(task.id, "reject", { end_reason });
    await send({ images: 1, text: "請依附圖調整範例表格欄寬" });
    const { input } = await triage((fresh) => [decision(ids(fresh))]);
    expect("recentRejections" in (input.context as object)).toBe(included);
    expect(input.tasks.map((t) => [t.id, t.status])).toContainEqual([task.id, "rejected"]);
  });

  it("模型若判成已拒絕任務的重複需求，程式照收：訊息已處理，卻沒有新任務", async () => {
    const { task } = await shapeB();
    await must(task.id, "reject", { end_reason: "unclear" });
    await send({ images: 1, text: "請依附圖調整範例表格欄寬" });
    await supplement(task, { kind: "duplicate" });
    expect(await db.query("SELECT id,status FROM tasks")).toEqual([{ id: task.id, status: "rejected" }]);
    expect(await db.query("SELECT id FROM messages WHERE NOT processed")).toHaveLength(0);
  });

  it("模型若接到已拒絕的任務，程式會另開新任務，不會併入", async () => {
    const { task } = await shapeB();
    await must(task.id, "reject", { end_reason: "unclear" });
    await send({ images: 1, text: "請依附圖調整範例表格標題" });
    const { sent } = await supplement(task, { title: "調整範例標題" });
    const fresh = await latestTask();
    expect(fresh).toMatchObject({ parent_id: task.id, status: "awaiting_approval" });
    expect(await approveAndRun(fresh.id)).toMatchObject({ status: "ready", error: null, images: sent });
  });
});
