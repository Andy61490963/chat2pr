import { createHash, createHmac } from "node:crypto";
import sharp from "sharp";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerPostbackData } from "../server/answers.js";
import { buildApp } from "../server/app.js";
import { Budget } from "../server/budget.js";
import { discordId } from "../server/chat-platform.js";
import { handleDiscordInteraction } from "../server/discord-interactions.js";
import { DiscordChatPlatform } from "../server/discord-platform.js";
import { ingestDiscord } from "../server/discord.js";
import { Execution, type PhaseResult, type Runner } from "../server/execution.js";
import { classifyFailure } from "../server/failure.js";
import { GitHub } from "../server/github.js";
import { answerAck, answerHeldAck } from "../server/group-replies.js";
import {
  getTaskImages, imageLimits, ImagesBlocked, validateTaskImages, type ImageObservationDraft,
} from "../server/image-context.js";
import { Line } from "../server/line.js";
import { downloadPendingImages } from "../server/maintenance.js";
import { AppError } from "../server/policy.js";
import { Triage, type Classifier } from "../server/triage.js";
import { parseFailure, primaryFix } from "../shared/failure-text.js";
import { imageBlockerNext } from "../shared/status-glossary.js";
import type { Action, ImageBlocker, Message, Task, TriageDecision } from "../shared/types.js";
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
    imageBlockers: ImageBlocker[];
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
async function run(id: string, during: { base?: () => Promise<unknown>; code?: () => Promise<unknown> } = {}) {
  const seen = { code: 0, issues: 0, images: [] as string[], documents: [] as unknown[] };
  const github = new GitHub();
  github.base = async () => {
    await during.base?.();
    return "base-sha";
  };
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
        await during.code?.();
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

const resend = "請先結束這題，再請成員重新送出完整文字和最多 6 張圖片（合計 30 MB 以內）；需要更多圖片時，請拆成獨立需求。";
const unsentReason = `有 1 張圖片沒有交給 AI。${resend}`;
const limitReason = `這題用了 7 張圖片，超過單次 6 張或合計 30 MB 的上限。${resend}`;
const imageBlocked = { approve: 409, error: unsentReason };
const noRuns = async () => expect(await db.query("SELECT id FROM runs")).toEqual([]);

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

describe("這些做法不能讓舊任務執行，核准前會說明原因", () => {
  it("形狀 A：引用第 7 張會變成 7 筆引用，核准前說明超過上限", async () => {
    const { task, unsent } = await shapeA();
    await send({ text: "這是剛才沒有看到的內容", quote: unsent });
    await supplement(task);
    expect((await detail(task.id)).images).toHaveLength(7);
    expect(await approveAndRun(task.id)).toEqual({ approve: 409, error: limitReason });
    await noRuns();
  });

  it("切換類型、改分支、重新開啟與修改需求都不會移除來源，核准前一律擋下", async () => {
    const { task } = await shapeB();
    vi.spyOn(GitHub.prototype, "base").mockResolvedValue("base-sha");
    await must(task.id, "assign");
    await must(task.id, "mode", { mode: "query" });
    await must(task.id, "mode", { mode: "change" });
    await must(task.id, "target", { target_branch: "develop" });
    await must(task.id, "reject", { end_reason: "unclear" });
    await must(task.id, "reopen");
    expect((await detail(task.id)).task.source_ids).toEqual(task.source_ids);
    expect(await approveAndRun(task.id)).toEqual(imageBlocked);
    await must(task.id, "amend", amendment);
    expect(await approveAndRun(task.id)).toEqual(imageBlocked);
    await noRuns();
  });

  it("把查詢改接到另一題會保留改接結果並等待確認，不會自動排程", async () => {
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
    expect(relinked.json()).toMatchObject({ status: "awaiting_approval" });
    expect((await detail(task.id)).task).toMatchObject({
      parent_id: parent.id, version: version + 1, status: "awaiting_approval", approved_version: null,
    });
    expect(await approveAndRun(task.id)).toEqual(imageBlocked);
    expect(await db.query("SELECT id FROM runs WHERE task_id=$1", [task.id])).toEqual([]);
  });

  it.each(["下載失敗", "總容量超過上限"])("不只 6 張上限：%s也會在核准前擋下", async (reason) => {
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
    expect(await approveAndRun((await latestTask()).id)).toEqual(imageBlocked);
    await noRuns();
  });

  it.each(["change", "query"] as const)("送出回答（%s）後缺漏仍在；核准先說明圖片原因，修改後也擋下", async (mode) => {
    const { task } = await shapeB(mode);
    await must(task.id, "assign");
    const { version } = (await detail(task.id)).task;
    const answered = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/answer`, headers,
      payload: { version, text: "不需要那張圖片" } });
    expect(answered.json()).toMatchObject({ status: "awaiting_approval" });
    expect((await detail(task.id)).task.missing.length).toBeGreaterThan(0);
    // 補缺漏解決不了圖片問題，先說圖片原因才不會讓管理者白改一次。
    expect((await act(task.id, "approve")).json().error).toBe(unsentReason);
    expect(await approveAndRun(task.id)).toEqual(imageBlocked);
    await noRuns();
  });

  it("背景下載讓看板看得到原圖，但沒有圖片參考，核准前仍擋下", async () => {
    const { task, unsent } = await shapeB();
    await downloadPendingImages(db, line);
    const view = await detail(task.id);
    expect(view.sources.find((source) => source.id === unsent)).toMatchObject({ has_image: true });
    expect(view.images).toEqual([]);
    expect(await approveAndRun(task.id)).toEqual(imageBlocked);
    await noRuns();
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

  it("群組開啟回覆時，核准被擋下不會把系統錯誤送到群組", async () => {
    await db.query("UPDATE groups SET reply_mode='results'");
    const { task } = await shapeB();
    expect(await approveAndRun(task.id)).toEqual(imageBlocked);
    expect(await db.query("SELECT text FROM notifications WHERE kind IN ('failed','group_failed')")).toEqual([]);
    await noRuns();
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

/** 被擋下時都不能改變的資料。 */
async function stored() {
  const rows: Record<string, unknown> = {};
  for (const table of ["tasks", "task_versions", "task_project_confirmations", "task_image_refs", "audit", "reservations", "runs", "notifications"])
    rows[table] = (await db.query(`SELECT to_jsonb(x) AS row FROM ${table} x ORDER BY to_jsonb(x)::text`)).map((r) => r.row);
  return rows;
}
async function refused(id: string, action: Action, reason: string, body: object = {}) {
  const before = await stored();
  const response = await act(id, action, body);
  expect([response.statusCode, response.json().error]).toEqual([409, reason]);
  expect(await stored()).toEqual(before);
}
/** 圖片都交給 AI 看過、已指定專案的待確認任務。 */
async function ready(mode: Mode = "change", images = 1) {
  await send({ images, text: "請依附圖調整範例表格欄寬" });
  await triage((fresh) => [decision(ids(fresh), { taskType: mode })]);
  const { id } = await latestTask();
  await must(id, "assign");
  return (await detail(id)).task;
}
const explicitQuery = (fresh: Message[], extra: Partial<TriageDecision> = {}) =>
  decision(ids(fresh), {
    taskType: "query", projectId,
    routing: { status: "clear", basis: "explicit", reason: "訊息指名專案",
      evidence: [{ kind: "message", sourceId: fresh.find((m) => m.type === "text")!.id, quote: "測試專案" }] },
    ...extra,
  });
const expire = () => db.query("UPDATE messages SET received_at=now()-interval '31 days' WHERE type='image'");
const approvals = (id: string) => db.query(
  `SELECT (SELECT count(*)::int FROM task_project_confirmations a WHERE a.task_id=t.id AND a.version=t.version) AS confirmed,
     (SELECT approved_by FROM task_versions v WHERE v.task_id=t.id AND v.version=t.version) AS approved_by,
     t.status,t.approved_version FROM tasks t WHERE t.id=$1`, [id]);
const held = [{ confirmed: 0, approved_by: null, status: "awaiting_approval", approved_version: null }];
const expiredReason = `有 1 張圖片不能使用（圖片已到期）。${resend}`;

describe("人工操作：圖片不能用時回覆原因，資料與執行紀錄都不變", () => {
  it.each(combinations)("核准（%s，%s）", async (where, mode) => {
    await start(where);
    const { task } = await shapeB(mode);
    await must(task.id, "assign");
    await must(task.id, "amend", amendment);
    await refused(task.id, "approve", unsentReason);
    await must(task.id, "reject", { end_reason: "unclear" });
    await noRuns();
  });

  it("採用方案：圖片可用時照常排程", async () => {
    const suggestions = JSON.stringify([{ label: "方案一", summary: "改寬", acceptance: ["欄寬為 360px"] }]);
    const { task } = await shapeB();
    await must(task.id, "assign");
    await db.query("UPDATE tasks SET suggestions=$2,question=NULL WHERE id=$1", [task.id, suggestions]);
    await refused(task.id, "adopt", unsentReason, { index: 0 });

    const usable = await ready();
    await db.query("UPDATE tasks SET suggestions=$2 WHERE id=$1", [usable.id, suggestions]);
    await must(usable.id, "adopt", { index: 0 });
    expect((await detail(usable.id)).task).toMatchObject({ status: "queued", approved_version: usable.version + 1 });
  });

  it.each(["failed", "budget_wait"])("重試（%s）：圖片可用時照常排程", async (status) => {
    const task = await ready();
    await must(task.id, "approve");
    await db.query("UPDATE tasks SET status=$2 WHERE id=$1", [task.id, status]);
    await expire();
    await refused(task.id, "retry", expiredReason);
    await db.query("UPDATE messages SET received_at=now()");
    await must(task.id, "retry");
    expect((await detail(task.id)).task.status).toBe("queued");
  });

  it.each([
    ["line", "撤回", "圖片已撤回"], ["discord", "撤回", "圖片已撤回"], ["discord", "編輯並換圖", "圖片已撤回"],
    ["discord", "編輯後重新取圖前", "圖片尚未取得"], ["line", "到期", "圖片已到期"], ["line", "內容變更", "圖片內容已變更"],
  ] as const)("核准：%s 圖片%s", async (where, change, reason) => {
    await start(where);
    const task = await ready();
    const image = (await detail(task.id)).images[0].id;
    const message = image.replace(/^discord:|:image:.*$/g, "");
    const update = { type: "update" as const, id: message, channel, botId, editedAt: "2026-12-01T01:00:00.000Z" };
    if (change === "撤回" && where === "line") await webhook({ type: "unsend", unsend: { messageId: image } });
    else if (change === "撤回") await ingestDiscord(db, { type: "delete", id: message, channel });
    else if (change === "編輯並換圖")
      await ingestDiscord(db, { ...update, images: [`https://cdn.discordapp.com/attachments/${channel}/${nextId()}/new.png`] });
    else if (change === "編輯後重新取圖前") {
      const [{ image_source_url: url }] = await db.query("SELECT image_source_url FROM messages WHERE id=$1", [image]);
      await ingestDiscord(db, { ...update, text: "改寫後的說明", images: [`${url}?ex=2`] });
    } else if (change === "到期") await expire();
    else await db.query("UPDATE messages SET image=image || decode('00','hex') WHERE id=$1", [image]);
    expect((await detail(task.id)).images).toMatchObject([{ id: image, valid: false, reason }]);
    await refused(task.id, "approve", `有 1 張圖片不能使用（${reason}）。${resend}`);
  });

  it("同時有多種原因時一次列出", async () => {
    const task = await ready("change", 2);
    const [first] = (await detail(task.id)).images;
    await db.query("DELETE FROM task_image_refs WHERE message_id=$1", [first.id]);
    await expire();
    await refused(task.id, "approve",
      `有 1 張圖片沒有交給 AI；有 1 張圖片不能使用（圖片已到期）。${resend}`);
  });

  it("群組停用時請管理者恢復設定，啟用後同一題可以核准", async () => {
    const task = await ready();
    await db.query("UPDATE groups SET enabled=false");
    await refused(task.id, "approve",
      "有 1 張圖片不能使用（群組或專案綁定已停用）。請管理者到群組頁啟用群組並確認專案綁定，再回來處理這題。");
    await db.query("UPDATE groups SET enabled=true");
    await must(task.id, "approve");
  });

  it("合計剛好 30 MB 可以核准，多 1 位元組就擋下", async () => {
    const task = await ready("change", 3);
    // 換掉原圖與固定雜湊，只留下容量這一項差異。
    const resize = async (extra: number) => {
      await db.query("UPDATE messages SET image=decode(repeat('00',$1::int),'hex') WHERE type='image'", [10 * 1024 * 1024]);
      if (extra) await db.query(
        "UPDATE messages SET image=image || decode('00','hex') WHERE id=(SELECT min(id) FROM messages WHERE type='image')");
      await db.query(
        "UPDATE task_image_refs r SET source_hash=encode(sha256(m.image),'hex') FROM messages m WHERE m.id=r.message_id");
    };
    await resize(1);
    await refused(task.id, "approve", limitReason.replace("7 張", "3 張"));
    await resize(0);
    expect((await detail(task.id)).imageBlockers).toEqual([]);
    await must(task.id, "approve");
  });

  it("升級前留下的 A、B 形狀任務不用遷移：擋下後仍可結束", async () => {
    for (const count of [7, 1]) {
      const images = Array.from({ length: count }, nextId);
      for (const id of images)
        await db.query("INSERT INTO messages(id,group_id,type,processed) VALUES($1,$2,'image',true)", [id, group]);
      const [{ id }] = await db.query<{ id: string }>(
        `INSERT INTO tasks(project_id,group_id,title,summary,acceptance,source_ids,dedupe_key,mode)
         VALUES($1,$2,'舊需求','調整範例表格','["欄寬為 360px"]',$3,$4,'change') RETURNING id`,
        [projectId, group, images, images[0]]);
      if (count === 7) await db.query(
        `INSERT INTO task_image_refs(task_id,task_version,message_id,source_hash,mime,origin)
         SELECT $1,1,unnest($2::text[]),repeat('a',64),'image/png','direct'`, [id, images.slice(0, 6)]);
      await db.migrate();
      await refused(id, "approve", count === 7
        ? `有 1 張圖片沒有交給 AI；有 6 張圖片不能使用（圖片尚未取得）。${resend}` : unsentReason);
      await must(id, "reject", { end_reason: "unclear" });
      expect((await detail(id)).task).toMatchObject({ status: "rejected", version: 1 });
    }
    await noRuns();
  });

  it("沒有圖片或圖片都可用時，核准與執行結果和原本相同", async () => {
    for (const images of [0, 6]) {
      const task = await ready("change", images);
      await must(task.id, "approve");
      expect(await approvals(task.id)).toEqual([
        { confirmed: 1, approved_by: expect.any(String), status: "queued", approved_version: task.version }]);
      expect(await run(task.id)).toMatchObject({ status: "ready", error: null });
    }
  });
});

const questionMessage = "300000000000000001";
/** 查詢已具備自動繼續的條件，只差一個回答。 */
async function waitingQuery(image: "沒有送出" | "可用") {
  let id: string;
  if (image === "可用") ({ id } = await ready("query"));
  else {
    ({ task: { id } } = await shapeB("query"));
    await must(id, "assign");
  }
  const [task] = await db.query<Task>(
    `UPDATE tasks SET missing='[]',question='{"text":"要查哪一月？","choices":["六月"]}',
     project_routing='{"status":"clear","basis":"explicit","reason":"","evidence":[],"bindingVersion":1}' WHERE id=$1 RETURNING *`, [id]);
  await db.query("DELETE FROM notifications WHERE task_id=$1 AND kind='group_question'", [id]);
  await db.query(
    `INSERT INTO notifications(task_id,group_id,kind,dedupe_key,text,sent_at,sent_message_id)
     VALUES($1,$2,'group_question',$3,'要查哪一月？',now(),$4)`,
    [id, group, `group:question:${id}:${task.version}`, discordId(questionMessage)]);
  return task;
}

describe("自動排程：先存內容與圖片引用，可用才排程", () => {
  const answers = ["看板回答", "LINE 引用回答", "LINE 按鈕", "Discord 引用回答", "Discord 按鈕"] as const;
  it.each(answers.flatMap((way) => (["沒有送出", "可用"] as const).map((image) => [way, image] as const)))(
    "%s：圖片%s", async (way, image) => {
      await start(way.startsWith("Discord") ? "discord" : "line");
      const task = await waitingQuery(image);
      await db.query("UPDATE groups SET reply_mode='results'");
      const replies: string[] = [];
      vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
        const { hostname, pathname } = new URL(input);
        if (hostname !== "api.line.me" || !pathname.endsWith("/message/reply")) throw new Error("測試不可連線到其他主機");
        replies.push(JSON.parse(String(init!.body)).messages[0].text);
        return new Response("{}");
      });
      const data = answerPostbackData(task, 0);
      const common = { id: nextId(), channel, name: "範例伺服器／#需求", botId };
      const author = { id: "100000000000000003", name: "小林" };
      const lineEvent = { webhookEventId: "answer", replyToken: "fictionalreply" };
      const rest = {
        get: async () => ({}), put: async () => null, post: async () => null,
        patch: async (_route: string, { body }: { body: { content: string } }) => {
          replies.push(body.content);
          return { id: "300000000000000002" };
        },
      };
      const send = {
        "看板回答": () => app.inject({ method: "POST", url: `/api/tasks/${task.id}/answer`, headers,
          payload: { version: task.version, text: "六月" } }),
        "LINE 引用回答": () => webhook({ ...lineEvent, type: "message",
          message: { id: "line-answer", type: "text", text: "六月", quotedMessageId: discordId(questionMessage) } }),
        "LINE 按鈕": () => webhook({ ...lineEvent, type: "postback", postback: { data } }),
        "Discord 引用回答": () => ingestDiscord(db, { ...common, type: "create", author, text: "六月", images: [], quotedId: questionMessage }),
        "Discord 按鈕": () => handleDiscordInteraction(db, new DiscordChatPlatform(rest as never),
          { ...common, kind: "answer", data, token: "fictionaltoken", applicationId: botId, member: author }),
      }[way];
      const result = await send();
      const usable = image === "可用";
      expect(await approvals(task.id)).toEqual(usable
        ? [{ confirmed: 1, approved_by: expect.any(String), status: "queued", approved_version: task.version + 1 }] : held);
      const after = (await detail(task.id)).task;
      expect(after).toMatchObject({ version: task.version + 1, question: null, summary: expect.stringContaining("回答：六月") });
      if (way === "Discord 引用回答") expect(result).toEqual({ answer: after.status });
      else if (way !== "看板回答") expect(replies).toEqual([usable ? answerAck : answerHeldAck]);
      // 重複送達、重複點擊收斂到同一結果。
      await send();
      expect((await detail(task.id)).task).toEqual(after);
      await noRuns();
    });

  it.each(["line", "discord"] as const)("新查詢與補圖併入的圖片都可用時照常自動排程（%s）", async (where) => {
    await start(where);
    await send({ images: 1, text: "測試專案：請查附圖的欄寬" });
    await triage((fresh) => [explicitQuery(fresh)]);
    const created = await latestTask();
    const queued = { confirmed: 1, approved_by: "系統規則", status: "queued" };
    expect(await approvals(created.id)).toEqual([{ ...queued, approved_version: 1 }]);
    expect(await run(created.id)).toMatchObject({ status: "answered", error: null });

    await send({ images: 1, text: "測試專案：請查另一張附圖" });
    await triage((fresh) => [explicitQuery(fresh, { ...askForImage, title: "另一題" })]);
    const task = await latestTask();
    await send({ images: 1, text: "測試專案：這是補充的圖片" });
    await triage((fresh) => [explicitQuery(fresh, { relatedTaskId: task.id, title: "另一題" })]);
    expect(await approvals(task.id)).toEqual([{ ...queued, approved_version: 2 }]);
    expect((await run(task.id)).images).toHaveLength(2);
  });

  it.each(["line", "discord"] as const)("補圖後共 7 張：保留 7 筆引用並待確認，重複送達不改變結果（%s）", async (where) => {
    await start(where);
    await db.query("UPDATE groups SET reply_mode='all'");
    await send({ images: 6, text: "測試專案：請查六張附圖" });
    await triage((fresh) => [explicitQuery(fresh, { ...askForImage, question: null })]);
    const task = await latestTask();
    const before = sequence;
    await send({ images: 1, text: "測試專案：補上第七張" });
    await triage((fresh) => [explicitQuery(fresh, { relatedTaskId: task.id })]);
    expect(await approvals(task.id)).toEqual(held);
    const view = await detail(task.id);
    expect(view.task).toMatchObject({ version: 2, missing: [], risk_reasons: [] });
    expect(view.images).toHaveLength(7);
    expect(view.imageBlockers).toEqual([{ kind: "limit", count: 7, sourceIds: view.images.map((image) => image.id) }]);
    // 只有第一次判讀的補問與「等管理者確認」，沒有任何已開始處理的訊息。
    expect(await db.query("SELECT DISTINCT kind FROM notifications WHERE group_id IS NOT NULL ORDER BY kind"))
      .toEqual([{ kind: "group_question" }, { kind: "group_received" }]);
    expect(await db.query("SELECT detail FROM audit WHERE kind='merged'")).toEqual([
      { detail: "已併入群組補充訊息，存成需求版本 2，等待審核" }]);

    const saved = await stored();
    sequence = before;
    await send({ images: 1, text: "測試專案：補上第七張" });
    await new Triage(db, { classify: async () => { throw new Error("重複送達不可再次判讀"); } },
      new GitHub(), line, new Budget(db)).process(group);
    expect(await stored()).toEqual(saved);
    await refused(task.id, "approve", limitReason);
    await noRuns();
  });

  it("新查詢的圖片超過執行上限時維持待確認", async () => {
    const bytes = imageLimits.bytes;
    await send({ images: 1, text: "測試專案：請查附圖的欄寬" });
    try {
      // 判讀挑圖用同一組上限，正常不會走到；縮小上限來證明建立任務也會檢查。
      await triage((fresh) => {
        imageLimits.bytes = 1;
        return [explicitQuery(fresh)];
      });
      expect(await approvals((await latestTask()).id)).toEqual(held);
    } finally {
      imageLimits.bytes = bytes;
    }
  });

  it("圖片可用時，敏感查詢仍要人工審核", async () => {
    await send({ images: 1, text: "測試專案：請列出金鑰" });
    await triage((fresh) => [explicitQuery(fresh)]);
    const task = await latestTask();
    expect(task.risk_reasons).toHaveLength(1);
    expect(await approvals(task.id)).toEqual(held);
  });

  it("沒有圖片的查詢照常自動排程；圖片可用時改接也照常排程", async () => {
    await send({ text: "測試專案：請查範例表格設定" });
    await triage((fresh) => [explicitQuery(fresh)]);
    const parent = await latestTask();
    expect(await approvals(parent.id)).toEqual([
      { confirmed: 1, approved_by: "系統規則", status: "queued", approved_version: 1 }]);
    expect(await run(parent.id)).toMatchObject({ status: "answered" });
    const task = await ready("query");
    const relinked = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/relink`, headers,
      payload: { version: task.version, parent_id: parent.id } });
    expect(relinked.json()).toMatchObject({ status: "queued" });
    expect(await approvals(task.id)).toMatchObject([{ confirmed: 1, approved_version: task.version + 1 }]);
  });

  it("改接到另一個已綁定的專案時，依改接後的專案檢查圖片", async () => {
    const task = await ready("query");
    await must(task.id, "approve");
    expect(await run(task.id)).toMatchObject({ status: "answered" });
    const [other] = await db.query<{ id: string }>(
      "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('示範專案','test/other',true,now()) RETURNING id");
    await db.query("INSERT INTO group_projects(group_id,project_id) VALUES($1,$2)", [group, other.id]);
    await db.query("DELETE FROM group_projects WHERE project_id=$1", [projectId]);
    const [parent] = await db.query<{ id: string }>(
      `INSERT INTO tasks(project_id,group_id,title,summary,acceptance,status,mode,dedupe_key)
       VALUES($1,$2,'上一題','說明','[]','answered','query','relink-parent') RETURNING id`, [other.id, group]);
    const relinked = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/relink`, headers,
      payload: { version: task.version, parent_id: parent.id } });
    expect(relinked.json()).toEqual({ id: task.id, status: "queued" });
  });
});

describe("檢查與狀態變更之間的競爭", () => {
  const blocked = () => vi.waitFor(async () => expect((await db.one<{ n: number }>(
    "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).n).toBe(1));

  it.each(["核准", "重試", "回答", "改接"] as const)(
    "%s時另一個交易正在撤回圖片：等待後依最新狀態擋下，不會互相卡死", async (way) => {
      await send({ text: "請查範例表格設定" });
      await triage((fresh) => [decision(ids(fresh), { taskType: "query" })]);
      const parent = await latestTask();
      expect(await approveAndRun(parent.id)).toMatchObject({ status: "answered" });
      const task = way === "回答" ? await waitingQuery("可用") : await ready("query");
      if (way === "重試") {
        await must(task.id, "approve");
        await db.query("UPDATE tasks SET status='failed' WHERE id=$1", [task.id]);
      }
      const image = (await detail(task.id)).images[0].id;
      const post = (path: string, payload: object) =>
        app.inject({ method: "POST", url: `/api/tasks/${task.id}/${path}`, headers, payload: { version: task.version, ...payload } });
      const request = {
        "核准": () => act(task.id, "approve"),
        "重試": () => act(task.id, "retry"),
        "回答": () => post("answer", { text: "六月" }),
        "改接": () => post("relink", { parent_id: parent.id }),
      }[way];

      const c = await db.pool.connect();
      let response: ReturnType<typeof request>;
      try {
        // 和收訊撤回一樣依序鎖群組、訊息、任務。
        await c.query("BEGIN");
        await c.query("SELECT 1 FROM groups WHERE id=$1 FOR UPDATE", [group]);
        await c.query("UPDATE messages SET revoked=true,image=NULL,image_mime=NULL WHERE id=$1", [image]);
        response = request();
        await blocked();
        await c.query("SELECT 1 FROM tasks WHERE id=$1 FOR UPDATE", [task.id]);
        await c.query("COMMIT");
      } finally {
        c.release();
      }
      const result = await response;
      if (way === "核准" || way === "重試") {
        expect([result.statusCode, result.json().error]).toEqual([409, `有 1 張圖片不能使用（圖片已撤回）。${resend}`]);
        expect((await detail(task.id)).task).toMatchObject({
          version: task.version, status: way === "重試" ? "failed" : "awaiting_approval" });
      } else {
        expect(result.json()).toEqual({ id: task.id, status: "awaiting_approval" });
        expect(await approvals(task.id)).toEqual(held);
      }
      expect(await db.query("SELECT id FROM runs WHERE task_id=$1", [task.id])).toEqual([]);
    });

  it.each(["核准", "回答"] as const)("%s檢查後到提交前，圖片不能被改掉", async (way) => {
    const task = way === "核准" ? await ready() : await waitingQuery("可用");
    const image = (await detail(task.id)).images[0].id;
    const c = await db.pool.connect();
    try {
      // 稽核在檢查之後才寫入；擋住它，就停在檢查完成、尚未提交的時間點。
      await c.query("BEGIN");
      await c.query("LOCK TABLE audit IN SHARE ROW EXCLUSIVE MODE");
      const response = way === "核准" ? act(task.id, "approve")
        : app.inject({ method: "POST", url: `/api/tasks/${task.id}/answer`, headers,
          payload: { version: task.version, text: "六月" } });
      await blocked();
      await expect(db.query("SELECT id FROM messages WHERE id=$1 FOR UPDATE NOWAIT", [image]))
        .rejects.toMatchObject({ code: "55P03" });
      await c.query("COMMIT");
      expect((await response).json()).toMatchObject({ status: "queued" });
    } finally {
      c.release();
    }
  });
});

describe("核准後圖片才失效", () => {
  const groupNotice = [{ text: "這則需求目前不能處理：有 1 張圖片不能使用（圖片已到期）。請等管理者結束這題，再重新送出完整文字和最多 6 張圖片（合計 30 MB 以內）；需要更多圖片時，請拆成獨立需求。" }];

  it.each(combinations.flatMap((c) => (["results", "off"] as const).map((replies) => [...c, replies] as const)))(
    "開始前失效：說明原因且不建立執行紀錄（%s，%s，群組回覆 %s）", async (where, mode, replies) => {
      await start(where);
      const task = await ready(mode);
      await must(task.id, "approve");
      await db.query("UPDATE groups SET reply_mode=$1", [replies]);
      await expire();
      const error = `需求問題（準備環境階段）：有 1 張圖片不能使用（圖片已到期）。\n建議：${resend}`;
      expect(await run(task.id)).toMatchObject({ status: "failed", code: 0, issues: 0, error });
      await noRuns();
      expect(await db.query("SELECT id FROM reservations WHERE task_id=$1", [task.id])).toEqual([]);
      expect(await db.query("SELECT text FROM notifications WHERE kind='failed'")).toEqual([
        { text: `工作需要處理：${error}` }]);
      expect(await db.query("SELECT text FROM notifications WHERE kind='group_failed'"))
        .toEqual(replies === "off" ? [] : groupNotice);
      const parsed = parseFailure(error);
      expect([parsed?.category, primaryFix(parsed)]).toEqual(["request", { kind: "detail" }]);
      await refused(task.id, "retry", expiredReason);
      // 同一份派工工作重複送達時，不再改變狀態或通知。
      const before = await stored();
      await run(task.id);
      expect(await stored()).toEqual(before);
    });

  it("自動重試過一次後圖片才失效時，不說成重試仍然失敗", async () => {
    const task = await ready();
    await must(task.id, "approve");
    await db.query("INSERT INTO audit(task_id,kind,detail) VALUES($1,'auto_retry',$2)",
      [task.id, `暫時性錯誤（需求版本 ${task.version}，第 1 次）`]);
    await expire();
    expect((await run(task.id)).error).toBe(`需求問題（準備環境階段）：有 1 張圖片不能使用（圖片已到期）。\n建議：${resend}`);
    await noRuns();
  });

  it.each(["直接檢查到", "停止容器後"])("執行中失效（%s）：最後檢查仍停止，不自動重試，也不顯示系統錯誤", async (how) => {
    const task = await ready();
    await must(task.id, "approve");
    await db.query("UPDATE groups SET reply_mode='results'");
    const result = await run(task.id, how === "直接檢查到" ? { base: expire } : {
      code: async () => {
        await expire();
        throw new AppError(409, "工作已取消");
      },
    });
    expect(result).toMatchObject({
      status: "failed",
      error: `需求問題（${how === "直接檢查到" ? "同步 Issue" : "Codex 修改程式"}階段）：有 1 張圖片不能使用（圖片已到期）。\n建議：${resend}`,
    });
    expect(await db.query("SELECT id FROM runs")).toHaveLength(1);
    expect(await db.query("SELECT id FROM audit WHERE kind IN ('auto_retry','auto_resume')")).toEqual([]);
    expect(await db.query("SELECT text FROM notifications WHERE kind='group_failed'")).toEqual(groupNotice);
  });

  it("只依錯誤型別判斷：文字相同的其他錯誤仍是原本的分類", () => {
    expect(classifyFailure(expiredReason).category).toBe("system");
  });

  it("執行檢查與核准前檢查的原因相同", async () => {
    const { task } = await shapeB();
    const check = validateTaskImages(db, task.id, task.version);
    await expect(check).rejects.toBeInstanceOf(ImagesBlocked);
    await expect(check).rejects.toThrow(unsentReason);
    await must(task.id, "reject", { end_reason: "unclear" });
    const limited = await shapeA();
    await send({ text: "這是剛才沒有看到的內容", quote: limited.unsent });
    await supplement(limited.task);
    const { version } = (await detail(limited.task.id)).task;
    await expect(validateTaskImages(db, limited.task.id, version)).rejects.toThrow(limitReason);
    await expire();
    await expect(getTaskImages(db, limited.task.id, version)).rejects.toThrow("有 7 張圖片不能使用（圖片已到期）");
  });
});

describe("任務詳情的圖片原因", () => {
  it.each(["line", "discord"] as const)("只回傳種類、數量與看得到的來源，成員與管理者相同（%s）", async (where) => {
    await start(where);
    const { task, unsent } = await shapeA();
    const admin = await detail(task.id);
    expect(admin.imageBlockers).toEqual([{ kind: "unbound", count: 1, sourceIds: [unsent] }]);
    expect(admin.sources.map((source) => source.id)).toContain(unsent);

    await db.query("INSERT INTO members(github_id,login,role) VALUES('1000002','小林','member')");
    await db.query(
      "INSERT INTO sessions(id_hash,user_id,csrf,expires_at,created_at) VALUES($1,'1000002','member-csrf',now()+interval '1 hour',now())",
      [createHash("sha256").update("member-session").digest("hex")]);
    const url = `/api/tasks/${task.id}`;
    const member = await app.inject({ url, headers: { cookie: "af_session=member-session" } });
    expect(member.statusCode).toBe(200);
    expect(member.json().imageBlockers).toEqual(admin.imageBlockers);
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/state", headers })).body).not.toContain("imageBlockers");
  });

  it("失效圖片列出已回傳的來源；任務結束後不再提示", async () => {
    const task = await ready();
    await expire();
    const view = await detail(task.id);
    expect(view.imageBlockers).toEqual([{
      kind: "invalid", count: 1, sourceIds: [view.images[0].id], reasons: ["圖片已到期"], groupUnavailable: false,
    }]);
    await must(task.id, "reject", { end_reason: "unclear" });
    expect((await detail(task.id)).imageBlockers).toEqual([]);
  });

  it("下一步的張數與容量和執行上限相同，也不建議沒有用的做法", () => {
    expect(resend).toContain(`最多 ${imageLimits.count} 張圖片（合計 ${imageLimits.bytes / 1024 ** 2} MB 以內）`);
    for (const inGroup of [false, true]) {
      const next = imageBlockerNext([{ kind: "unbound", count: 1, sourceIds: [] }], inGroup);
      expect(next).toContain("最多 6 張圖片（合計 30 MB 以內）");
      expect(next).not.toMatch(/重試|修改|補充|不是給 AI|還沒定案/);
    }
  });
});
