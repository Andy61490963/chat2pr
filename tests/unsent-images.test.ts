import {
  databaseErrors, queuedAt, queuedOperations, groupGate, waitForBlockedStatement, withTransactionOrder,
} from "./transaction-order.js";
import { createHash, createHmac } from "node:crypto";
import { reviewDecision } from "./review-fixture.js";
import sharp from "sharp";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerPostbackData } from "../server/answers.js";
import { buildApp } from "../server/app.js";
import { Budget } from "../server/budget.js";
import { discordId } from "../server/chat-platform.js";
import { handleDiscordInteraction } from "../server/discord-interactions.js";
import { DiscordChatPlatform } from "../server/discord-platform.js";
import { ingestDiscord, startDiscord, type DiscordGateway } from "../server/discord.js";
import { Execution, type PhaseResult, type Runner } from "../server/execution.js";
import { classifyFailure } from "../server/failure.js";
import { BranchUnavailable, GitHub } from "../server/github.js";
import { answerAck, answerHeldAck, staleAnswerAck } from "../server/group-replies.js";
import {
  getTaskImages, imageLimits, ImagesBlocked, validateTaskImages, type ImageObservationDraft,
} from "../server/image-context.js";
import { runTriageJob } from "../server/jobs.js";
import { Line } from "../server/line.js";
import { cleanup, downloadPendingImages } from "../server/maintenance.js";
import { AppError } from "../server/policy.js";
import { Retrieval, requestBackfill } from "../server/retrieval.js";
import { NeedsProjectInput } from "../server/project-context.js";
import { ProjectSetup } from "../server/project-setup.js";
import { markRepoMissing, repoFound } from "../server/repo-missing.js";
import { Triage, type Classifier } from "../server/triage.js";
import { emptyContext } from "../shared/project-context.js";
import { parseFailure, primaryFix } from "../shared/failure-text.js";
import { imageBlockerText } from "../shared/status-glossary.js";
import type { InputQuestion } from "../shared/project-context.js";
import type { Action, ImageBlocker, Message, Task, TriageDecision } from "../shared/types.js";
import { db, fixture, reset, session } from "./helpers.js";

// #318：沒送給 AI 的圖片留在需求來源裡。所有名稱、憑證與圖片都是虛構資料。
vi.mock("../server/config.js", async (original) => ({
  ...(await original<typeof import("../server/config.js")>()),
  secrets: () => ({ lineSecret: "ExampleSecret318", lineToken: "ExampleToken318", githubWebhookSecret: "Example321" }),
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
async function triage(decide: (fresh: Message[]) => TriageDecision[] | Promise<TriageDecision[]>, imageIntent: ImageObservationDraft["intent"] = "change_request") {
  let input!: Parameters<Classifier["classify"]>[0];
  const github = new GitHub();
  github.context = async () => ({ sha: "base", paths: [], files: {}, truncated: false,
    branches: { names: ["main"], defaultBranch: "main", truncated: false }, branchError: null });
  await new Triage(db, { classify: async (request) => {
    input = request;
    const decisions = await decide(request.messages.filter((m) => !m.contextOnly));
    const ignored = new Set(decisions.filter((d) => d.kind === "ignore").flatMap((d) => d.sourceIds));
    const observations = request.messages.filter((m) => m.image).map((m): ImageObservationDraft => ({
      sourceId: m.id, summary: "範例表格截圖", text: "", uncertainties: [],
      intent: ignored.has(m.id) ? "reference" : imageIntent,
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
const post = (task: Task, path: string, payload: object) => app.inject({
  method: "POST", url: `/api/tasks/${task.id}/${path}`, headers, payload: { version: task.version, ...payload },
});
async function actionBody(id: string) {
  const { task, projectReview } = await detail(id);
  return { version: task.version, project_id: task.project_id ?? projectId,
    target_branch: task.target_branch ?? undefined, binding_version: projectReview.binding_version,
    config_version: projectReview.config_version ?? undefined };
}
async function act(id: string, action: Action, body: object = {}) {
  return app.inject({ method: "POST", url: `/api/tasks/${id}/actions`, headers,
    payload: { ...await actionBody(id), action, ...body } });
}
async function must(id: string, action: Action, body: object = {}) {
  const response = await act(id, action, body);
  expect(response.statusCode, response.body).toBe(200);
}
const amendment = { summary: "把範例表格欄寬改為 360px。", acceptance: ["欄寬為 360px"] };

/** 真正的執行流程與檢查；只替換 GitHub 和工作容器。 */
async function run(id: string, during: { [at in "findPr" | "base" | "code" | "publish"]?: () => Promise<unknown> } = {}, questions?: (string | InputQuestion)[]) {
  const seen = { code: 0, issues: 0, published: 0, images: [] as string[], documents: [] as unknown[] };
  const github = new GitHub();
  github.base = async () => {
    await during.base?.();
    return "base-sha";
  };
  github.archive = async () => new Blob(["archive"]).stream();
  github.ensureIssue = async () => { seen.issues++; return { number: 1, url: "https://github.com/test/repo/issues/1" }; };
  github.findPr = async () => {
    await during.findPr?.();
    return undefined!;
  };
  github.publish = async (_project, _task, _files, _report, guard) => {
    await during.publish?.();
    await guard?.();
    seen.published++;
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
        result.stdout = JSON.stringify({ final: questions
          ? "AGENTFLOW_NEEDS_INPUT:" + JSON.stringify({ questions: questions.map(question => typeof question === "string" ? { kind: "information", question } : question) })
          : "範例表格已處理完成。" });
      }
      if (path === "phase" && body.phase === "collect")
        result.stdout = JSON.stringify({ files: [{ path: "src/table.ts", content: "YQ==", mode: "100644" }] });
      if (path === "phase" && body.phase === "review")
        result.stdout = JSON.stringify({ final: JSON.stringify(reviewDecision()) });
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
  await triage((fresh) => [decision(ids(fresh), { taskType: mode, projectId })]);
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
    const adopted = (await detail(usable.id)).task;
    expect(adopted).toMatchObject({ status: "queued", approved_version: usable.version + 1, question: null });
    expect(usable.auto_continue_version).toBe(usable.version);
    expect(adopted.auto_continue_version).not.toBe(adopted.version);
    expect((await post(adopted, "answer", { text: "六月" })).statusCode).toBe(409);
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
async function waitingQuery(image: "沒有送出" | "可用", images = 1, mode: Mode = "query") {
  let id: string;
  if (image === "可用") ({ id } = await ready(mode, images));
  else {
    ({ task: { id } } = await shapeB("query"));
    await must(id, "assign");
  }
  const [task] = await db.query<Task>(
    `UPDATE tasks SET auto_continue_version=version,missing='[]',question='{"text":"要查哪一月？","choices":["六月"]}',
     project_routing=jsonb_build_object('status','clear','basis','explicit','reason','','evidence','[]'::jsonb,
       'bindingVersion',(SELECT binding_version FROM groups WHERE id=group_id)) WHERE id=$1 RETURNING *`, [id]);
  await db.query("DELETE FROM notifications WHERE task_id=$1 AND kind='group_question'", [id]);
  await db.query(
    `INSERT INTO notifications(task_id,group_id,kind,dedupe_key,text,sent_at,sent_message_id)
     VALUES($1,$2,'group_question',$3,'要查哪一月？',now(),$4)`,
    [id, group, `group:question:${id}:${task.version}`, discordId(questionMessage)]);
  return task;
}

/** 每個入口都經過真正的收訊函式；同一組重複呼叫就是重複送達。 */
function answering(task: Task, replies: string[] = [], memberId = "100000000000000003", eventId = nextId()) {
  const data = answerPostbackData(task, 0);
  const common = { id: eventId, channel, name: "範例伺服器／#需求", botId };
  const author = { id: memberId, name: "小林" };
  const lineEvent = { webhookEventId: eventId, replyToken: "fictionalreply", source: { type: "group", groupId: group, userId: memberId } };
  const lineMessage = { id: nextId(), type: "text", text: "六月", quotedMessageId: discordId(questionMessage) };
  const rest = {
    get: async () => ({}), put: async () => null, post: async () => null,
    patch: async (_route: string, { body }: { body: { content: string } }) => {
      replies.push(body.content);
      return { id: "300000000000000002" };
    },
  };
  return {
    "看板回答": () => post(task, "answer", { text: "六月" }),
    "LINE 引用回答": () => webhook({ ...lineEvent, type: "message", message: lineMessage }),
    "LINE 按鈕": () => webhook({ ...lineEvent, type: "postback", postback: { data } }),
    "Discord 引用回答": () => ingestDiscord(db, {
      ...common, type: "create", author, text: "六月", images: [], quotedId: questionMessage }),
    "Discord 按鈕": () => handleDiscordInteraction(db, new DiscordChatPlatform(rest as never),
      { ...common, kind: "answer", data, token: "fictionaltoken", applicationId: botId, member: author }),
  };
}
const memberAnswer = (task: Task, way: keyof ReturnType<typeof answering>): Promise<unknown> =>
  Promise.resolve(answering(task)[way]());
/** 可以改接的上一題。 */
async function answeredParent() {
  await send({ text: "請查範例表格設定" });
  await triage((fresh) => [decision(ids(fresh), { taskType: "query", title: "上一題" })]);
  const parent = await latestTask();
  expect(await approveAndRun(parent.id)).toMatchObject({ status: "answered" });
  return parent;
}

describe("按鈕回答後的純文字任務", () => {
  const entries = ["LINE 按鈕", "LINE 引用回答", "Discord 按鈕", "Discord 引用回答", "看板回答"] as const;
  const question = { text: "要查哪一月？", choices: ["六月"] };
  it("查詢只附開發方案而沒有問題，回答系統補出的通用問題後仍須確認", async () => {
    await send({ text: "測試專案：請查報表" });
    await triage(fresh => [explicitQuery(fresh, { suggestions: [
      { label: "調整欄位", summary: "調整欄寬", acceptance: ["表格可讀"] },
    ] })]);
    const task = await latestTask();
    expect(task.question).toBeTruthy();
    expect(task.auto_continue_version).toBeNull();
    await memberAnswer(task, "看板回答");
    expect(await run(task.id)).toMatchObject({ status: "awaiting_approval", code: 0 });
  });
  it.each(["request", "clarification"] as const)("依賴未提供的歷史規格，模型原先選 %s 仍不可只靠作答繼續", async kind => {
    await send({ text: "測試專案：請依上次的規格查報表" });
    await triage(fresh => [explicitQuery(fresh, { kind, question })]);
    const task = await latestTask();
    expect(task.auto_continue_version).toBeNull();
    await memberAnswer(task, "看板回答");
    expect(await run(task.id)).toMatchObject({ status: "awaiting_approval", code: 0 });
  });
  async function deliverQuestion(task: Task) {
    await db.query("UPDATE notifications SET sent_at=now(),sent_message_id=$2 WHERE task_id=$1 AND kind='group_question'", [task.id, discordId(questionMessage)]);
  }
  it.each([
    ["缺說明", "請補充需求說明"],
    ["缺驗收", "請補充可測試的驗收條件"],
    ["附件不支援", "來源含無法辨識的附件，請補充內容"],
    ["圖片意圖", "圖片未表達明確修改意圖，請補充需求"],
    ["引用不到", "指令引用的訊息無法讀取，可能尚未收到、已撤回或到期，請重新提供"],
    ["圖片不唯一", "無法唯一確認參考圖片，請重新提供圖片或明確引用"],
    ["歷史圖片", "需求引用的歷史圖片尚未確認，請明確引用或重新提供原圖"],
    ["片段逾時", "訊息看起來沒有說完，請確認需求"],
  ])("問題等於伺服器缺漏：%s，清除缺漏不等於核准", async (reason, text) => {
    if (reason === "圖片意圖") await send({ images: 1 });
    else await send({ text: reason === "歷史圖片" ? "測試專案：請查昨天的圖片" : "測試專案：請查報表",
      quote: reason === "引用不到" ? nextId() : undefined });
    if (reason === "附件不支援") await webhook({ type: "message", message: { id: nextId(), type: "audio", duration: 1000 } });
    if (reason === "片段逾時") await db.query("UPDATE messages SET received_at=now()-interval '16 minutes' WHERE group_id=$1", [group]);
    await triage(fresh => {
      const extra: Partial<TriageDecision> = { question: { text, choices: [] },
        ...(reason === "缺說明" && { summary: "" }), ...(reason === "缺驗收" && { acceptance: [] }),
        ...(reason === "圖片不唯一" && { imageReferenceResolution: "ambiguous" as const }),
        ...(reason === "片段逾時" && { kind: "defer" as const }) };
      return [reason === "圖片意圖" ? decision(ids(fresh), { taskType: "query", projectId, ...extra }) : explicitQuery(fresh, extra)];
    }, "uncertain");
    const task = await latestTask();
    expect(task.missing).toContain(text);
    expect(task.question?.text).toBe(text);
    expect(task.auto_continue_version).toBeNull();
    expect((await post(task, "answer", { text: "六月" })).statusCode).toBe(200);
    expect(await latestTask()).toMatchObject({ missing: [], question: null, approved_version: null, status: "awaiting_approval" });
  });
  it.each([["clarification", ["請確認部門"]], ["request", ["缺少月份與部門", "部門"]]] as const)(
    "%s沒有提問：回答自動顯示的缺漏後仍然待確認（%s）", async (kind, missing) => {
      await send({ text: "測試專案：請查報表" });
      await triage(fresh => [explicitQuery(fresh, { kind, missing: [...missing] })]);
      const task = await latestTask();
      expect(task.question?.text).toBe(missing[0]);
      expect(task.auto_continue_version).toBeNull();
      expect((await post(task, "answer", { text: "六月" })).statusCode).toBe(200);
      expect(await latestTask()).toMatchObject({ missing: [], question: null, approved_version: null, status: "awaiting_approval" });
    });
  it.each((["看板回答", "LINE 引用回答", "Discord 引用回答"] as const).flatMap(entry =>
    (["分支明確", "分支未確認"] as const).map(branch => [entry, branch] as const)))(
    "需求只列一項缺漏且沒有提問，%s後是否繼續仍取決於%s", async (entry, branch) => {
      await start(entry.startsWith("Discord") ? "discord" : "line");
      await db.query("UPDATE groups SET reply_mode='all' WHERE id=$1", [group]);
      await send({ text: "測試專案：請查報表" });
      await triage(fresh => [explicitQuery(fresh, { kind: "request", missing: ["查哪個月份？"],
        ...(branch === "分支未確認" && { targetBranch: { name: "main", basis: "uncertain", reason: "分支待確認", evidence: [] } }) })]);
      const task = await latestTask();
      expect(task.question).toEqual({ text: "查哪個月份？", choices: [] });
      await deliverQuestion(task);
      await memberAnswer(task, entry);
      const after = await latestTask();
      expect(after.summary).toContain("回答：六月");
      expect(after.status).toBe(branch === "分支明確" ? "queued" : "awaiting_approval");
      expect(after.approved_version).toBe(branch === "分支明確" ? after.version : null);
    });
  it.each(["看板回答", "LINE 引用回答", "Discord 引用回答"] as const)(
    "未寫專案的查詢經指定及核准，執行補問的%s不取代專案證據", async entry => {
      await start(entry.startsWith("Discord") ? "discord" : "line");
      await db.query("UPDATE groups SET reply_mode='all' WHERE id=$1", [group]);
      await send({ text: "請查六月報表" });
      await triage(fresh => [decision(ids(fresh), { taskType: "query" })]);
      const task = await latestTask();
      expect(task.project_id).toBeNull();
      await must(task.id, "assign");
      await must(task.id, "approve");
      expect(await run(task.id, {}, ["要查哪個月份？"])).toMatchObject({ status: "awaiting_approval", code: 1 });
      const pending = await latestTask();
      expect(pending.project_routing?.status).toBe("uncertain");
      expect(pending.auto_continue_version).toBe(pending.version);
      await deliverQuestion(pending);
      await memberAnswer(pending, entry);
      const after = await latestTask();
      expect(after).toMatchObject({ summary: expect.stringContaining("回答：六月"), question: null,
        status: entry === "看板回答" ? "queued" : "awaiting_approval", approved_version: entry === "看板回答" ? after.version : null });
    });
  it.each(["建立", "併入"] as const)("%s時第二則來源才是已編輯的訊息，也不給許可", async operation => {
    await start("discord");
    let parentId: string | null = null;
    if (operation === "併入") {
      await send({ text: "測試專案：請查報表" });
      await triage(fresh => [explicitQuery(fresh, { question })]);
      parentId = (await latestTask()).id;
    }
    await send({ text: "表格補充" });
    let edited = "";
    await triage(fresh => { edited = fresh[0].id; return [decision([edited], { kind: "ignore" })]; });
    await ingestDiscord(db, { type: "update", channel, botId, id: edited.replace(/^discord:/, ""), text: "表格範圍補充", editedAt: new Date().toISOString() });
    await send({ text: "測試專案：請查報表" });
    await triage(fresh => [explicitQuery([...fresh.filter(source => source.id !== edited), ...fresh.filter(source => source.id === edited)],
      { relatedTaskId: parentId, question })]);
    const task = await latestTask();
    if (parentId) expect(task.id).toBe(parentId);
    expect(task.source_ids).toContain(edited);
    expect(task.auto_continue_version).toBeNull();
    await memberAnswer(task, "看板回答");
    expect(await approvals(task.id)).toEqual(held);
  });
  it("併入新的乾淨補充時，逐一檢查原有來源而不只檢查第一則", async () => {
    await start("discord");
    await send({ text: "範例報表補充" });
    let edited = "";
    await triage(fresh => { edited = fresh[0].id; return [decision([edited], { kind: "ignore" })]; });
    await ingestDiscord(db, { type: "update", channel, botId, id: edited.replace(/^discord:/, ""), text: "補充報表範圍", editedAt: new Date().toISOString() });
    await send({ text: "測試專案：請查報表" });
    await triage(fresh => [explicitQuery([...fresh.filter(source => source.id !== edited), ...fresh.filter(source => source.id === edited)], { question })]);
    const original = await latestTask();
    expect(original.source_ids).toEqual([expect.not.stringMatching(edited), edited]);
    await send({ text: "測試專案：再增加範例報表" });
    await triage(fresh => [explicitQuery(fresh, { relatedTaskId: original.id, question })]);
    const updated = await latestTask();
    expect(updated).toMatchObject({ id: original.id, version: original.version + 1, auto_continue_version: null });
    await memberAnswer(updated, "看板回答");
    expect(await approvals(updated.id)).toEqual(held);
  });
  it("併入前的來源列不存在，不授予新版許可", async () => {
    await send({ text: "測試專案：請查報表" });
    await triage(fresh => [explicitQuery(fresh, { question })]);
    const parent = await latestTask();
    expect(parent.auto_continue_version).toBe(parent.version);
    await db.query("DELETE FROM messages WHERE id=$1", [parent.source_ids[0]]);
    await send({ text: "測試專案：請補充報表範圍" });
    await triage(fresh => [explicitQuery(fresh, { relatedTaskId: parent.id, question })]);
    const task = await latestTask();
    expect(task).toMatchObject({ id: parent.id, auto_continue_version: null });
    await memberAnswer(task, "看板回答");
    expect(await approvals(task.id)).toEqual(held);
  });
  it.each((["自動排程", "人工核准分支"] as const).flatMap(approval =>
    (["看板回答", "LINE 引用回答", "Discord 引用回答"] as const).map(entry => [approval, entry] as const)))(
    "%s的查詢執行中兩次補問，%s各回答一次後完成", async (approval, entry) => {
      await start(entry.startsWith("Discord") ? "discord" : "line");
      await db.query("UPDATE groups SET reply_mode='all' WHERE id=$1", [group]);
      await send({ text: "測試專案：請查報表設定" });
      await triage(fresh => [explicitQuery(fresh, approval === "人工核准分支"
        ? { targetBranch: { name: "main", basis: "uncertain", reason: "請確認分支", evidence: [] } } : {})]);
      const task = await latestTask();
      if (approval === "人工核准分支") await must(task.id, "approve");
      for (const prompt of ["要查哪一月？", "要比較哪一月？"]) {
        expect(await run(task.id, {}, [prompt])).toMatchObject({ status: "awaiting_approval", code: 1 });
        const pending = await latestTask();
        expect(pending.question).toEqual({ text: prompt, choices: [] });
        expect(pending.auto_continue_version).toBe(pending.version);
        await deliverQuestion(pending);
        await memberAnswer(pending, entry);
        const answered = await latestTask();
        expect(answered).toMatchObject({ status: "queued", approved_version: answered.version, question: null });
        expect(answered.summary).toContain(prompt);
      }
      expect(await run(task.id)).toMatchObject({ status: "answered", code: 1 });
      expect(await db.query("SELECT version FROM runs WHERE task_id=$1", [task.id])).toHaveLength(3);
    });
  it.each(["撤銷核准", "專案確認失效", "還缺部門", "兩個問題", "修改任務"] as const)("執行中補問時%s不給新版許可", async reason => {
    await send({ text: "測試專案：請查報表設定" });
    await triage(fresh => [explicitQuery(fresh, reason === "修改任務" ? { taskType: "change" } : {})]);
    const task = await latestTask();
    if (reason === "修改任務") await must(task.id, "approve");
    const code = async () => {
      if (reason === "撤銷核准") await db.query("UPDATE tasks SET approved_version=NULL WHERE id=$1", [task.id]);
      if (reason === "專案確認失效") await db.query(`UPDATE tasks SET project_routing=project_routing||'{"status":"uncertain"}' WHERE id=$1`, [task.id]);
      if (reason === "還缺部門") await db.query(`UPDATE tasks SET missing='["請提供部門"]' WHERE id=$1`, [task.id]);
    };
    const result = await run(task.id, { code }, reason === "兩個問題" ? ["查哪一月？", "查哪個部門？"] : ["查哪一月？"]);
    if (reason === "專案確認失效") {
      expect(result).toMatchObject({ status: "failed", code: 1, error: expect.stringContaining("目標專案尚未確認或確認已失效") });
      expect((await latestTask()).question).toBeFalsy();
      return;
    }
    expect(result, result.error ?? undefined)
      .toMatchObject({ status: "awaiting_approval", code: 1 });
    const pending = await latestTask();
    expect(pending.auto_continue_version).toBeNull();
    await memberAnswer(pending, "看板回答");
    expect(await approvals(task.id)).toEqual(held);
  });
  it.each(["line", "discord"] as const)("%s：舊按鈕不能回答執行中的新問題，可引用新問題繼續", async where => {
    await start(where);
    await db.query("UPDATE groups SET reply_mode='all' WHERE id=$1", [group]);
    await send({ text: "測試專案：請查報表" });
    await triage(fresh => [explicitQuery(fresh, { question })]);
    const original = await latestTask();
    const button = where === "line" ? "LINE 按鈕" : "Discord 按鈕";
    await memberAnswer(original, button);
    expect(await run(original.id, {}, ["要比較哪個部門？"])).toMatchObject({ status: "awaiting_approval", code: 1 });
    const pending = await latestTask();
    expect(pending.question).toEqual({ text: "要比較哪個部門？", choices: [] });
    await memberAnswer(original, button);
    expect((await latestTask()).version).toBe(pending.version);
    await deliverQuestion(pending);
    await memberAnswer(pending, where === "line" ? "LINE 引用回答" : "Discord 引用回答");
    expect(await run(original.id)).toMatchObject({ status: "answered", code: 1 });
  });
  it("人工確認編輯過的來源後，執行中只缺一個答案，不重複要求核准來源", async () => {
    await start("discord");
    await send({ text: "測試專案：請查報表" });
    let source = "";
    await triage(fresh => { source = fresh[0].id; return [decision([source], { kind: "ignore" })]; });
    await ingestDiscord(db, { type: "update", channel, botId, id: source.replace(/^discord:/, ""), text: "測試專案：請查表格設定", editedAt: new Date().toISOString() });
    await triage(fresh => [explicitQuery(fresh)]);
    const task = await latestTask();
    expect(task).toMatchObject({ status: "awaiting_approval", auto_continue_version: null });
    await must(task.id, "approve");
    expect(await run(task.id, {}, ["要查哪個月份？"])).toMatchObject({ status: "awaiting_approval", code: 1 });
    const pending = await latestTask();
    expect(pending.auto_continue_version).toBe(pending.version);
    await memberAnswer(pending, "看板回答");
    expect(await run(task.id)).toMatchObject({ status: "answered", code: 1 });
  });
  function beforeInputCheck(point: "來源" | "圖片", operation: () => Promise<void>) {
    const intercept = vi.fn(operation);
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementation(work => transaction(client => {
      let savingInput = false;
      return work(new Proxy(client, { get(target, key) {
        if (key !== "query") return Reflect.get(target, key);
        return async (sql: string, params?: unknown[]) => {
          if (sql === "SELECT * FROM tasks WHERE id=$1 AND mode='query'") {
            savingInput = true;
            if (point === "來源") await intercept();
          }
          if (savingInput && point === "圖片" && sql === "SELECT * FROM tasks WHERE id=$1") {
            savingInput = false;
            await intercept();
          }
          return target.query(sql, params);
        };
      } }));
    }));
    return intercept;
  }
  it.each(["收回來源", "專案設定變更", "解除綁定", "其他錯誤"] as const)(
    "補問處理器讀圖片前%s，不覆寫新版本也不吞掉其他錯誤", async change => {
      await send({ text: "測試專案：請查範例報表" });
      await triage(fresh => [explicitQuery(fresh)]);
      const task = await latestTask();
      const otherError = new AppError(503, "範例圖片暫時無法讀取");
      const intercepted = beforeInputCheck("圖片", async () => {
        if (change === "其他錯誤") throw otherError;
        if (change === "收回來源") await webhook({ type: "unsend", unsend: { messageId: task.source_ids[0] } });
        if (change === "專案設定變更") await db.query("UPDATE projects SET config_version=config_version+1 WHERE id=$1", [projectId]);
        if (change === "解除綁定") await db.query("DELETE FROM group_projects WHERE group_id=$1 AND project_id=$2", [group, projectId]);
      });
      const execution = run(task.id, {}, ["要查哪一月？"]);
      if (change === "其他錯誤") await expect(execution).rejects.toBe(otherError);
      else {
        await expect(execution).resolves.toMatchObject({ status: "awaiting_approval" });
        const after = await latestTask();
        expect(after.version).toBeGreaterThan(task.version);
        expect(after.auto_continue_version).not.toBe(after.version);
        expect(after.question).toBeNull();
        expect(await db.query("SELECT id FROM notifications WHERE task_id=$1 AND kind='input_required'", [task.id])).toEqual([]);
      }
      expect(intercepted).toHaveBeenCalledTimes(1);
      expect(await db.query("SELECT completed_at IS NOT NULL AS finished FROM runs WHERE task_id=$1", [task.id])).toEqual([{ finished: true }]);
    });
  it.each(["驗證身分", "環境設定補問", "執行中新增風險", "來源在補問前到期"] as const)(
    "%s：保存問題時不給許可，保存答案後等待人工確認", async reason => {
      const question = reason === "驗證身分" ? "請到範例服務完成登入" : "請提供範例環境名稱";
      if (reason === "環境設定補問") {
        await db.query("UPDATE projects SET setup_mode='auto' WHERE id=$1", [projectId]);
        vi.spyOn(ProjectSetup.prototype, "resolve").mockRejectedValue(new NeedsProjectInput(question));
      }
      await send({ text: "測試專案：請查範例報表" });
      await triage(fresh => [explicitQuery(fresh)]);
      const task = await latestTask();
      if (reason === "來源在補問前到期" || reason === "執行中新增風險") {
        beforeInputCheck("來源", async () => {
          if (reason === "來源在補問前到期") await db.query("UPDATE messages SET received_at=now()-interval '60 days' WHERE id=$1", [task.source_ids[0]]);
          else await db.query(`UPDATE tasks SET risk_reasons='["範例風險"]' WHERE id=$1`, [task.id]);
        });
      }
      const result = await run(task.id, {}, [{ kind: reason === "驗證身分" ? "authentication" : "information", question }]);
      expect(result).toMatchObject({ code: reason === "環境設定補問" ? 0 : 1, status: "awaiting_approval" });
      const pending = await latestTask();
      expect(pending.question?.text).toBe(reason === "驗證身分" ? question + " 請在服務本身完成，不要貼上驗證碼。" : question);
      expect(pending.auto_continue_version).toBeNull();
      await memberAnswer(pending, "看板回答");
      expect(await latestTask()).toMatchObject({ status: "awaiting_approval", approved_version: null, question: null, summary: expect.stringContaining("回答：六月") });
    });
  it.each(["query", "change"] as const)("%s：以 SQL 模擬未找到正常入口的執行中舊缺漏，回答後可以人工核准", async taskType => {
    await send({ text: "測試專案：整理範例報表" });
    await triage(fresh => [explicitQuery(fresh, { taskType })]);
    const task = await latestTask();
    if (taskType === "change") await must(task.id, "approve");
    const code = () => db.query(`UPDATE tasks SET missing='["升級前留下的缺漏"]' WHERE id=$1`, [task.id]);
    expect(await run(task.id, { code }, ["要查哪一月？"])).toMatchObject({ status: "awaiting_approval" });
    const pending = await latestTask();
    expect(pending.auto_continue_version).toBeNull();
    await memberAnswer(pending, "看板回答");
    const after = await latestTask();
    expect(after).toMatchObject({ status: "awaiting_approval", approved_version: null, missing: [], question: null });
    await must(task.id, "approve");
  });
  it.each(["專案確認", "圖片內容"] as const)("執行已提出問題、儲存前%s才失效，不能用派工時的資料", async reason => {
    await send({ text: "測試專案：請查報表設定", images: reason === "圖片內容" ? 1 : 0 });
    await triage(fresh => [explicitQuery(fresh)]);
    const task = await latestTask();
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      const execution = run(task.id, { code: async () => {
        await client.query("LOCK TABLE task_context_evidence IN ACCESS EXCLUSIVE MODE");
      } }, ["查哪一月？"]);
      try {
        await vi.waitFor(async () => {
          expect(await db.query("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT s.id,%'")).toHaveLength(1);
        }, { timeout: 5000 });
        if (reason === "專案確認") await client.query(`UPDATE tasks SET project_routing=project_routing||'{"status":"uncertain"}' WHERE id=$1`, [task.id]);
        else await client.query("UPDATE messages SET image_mime='image/webp' WHERE group_id=$1 AND type='image'", [group]);
      } finally {
        await client.query("COMMIT");
        await execution;
      }
      expect(await latestTask()).toMatchObject({ status: "awaiting_approval", auto_continue_version: null, question: { text: "查哪一月？" } });
    } finally {
      client.release();
    }
  });
  it("問題與新版許可寫進同一列更新，不能事後補寫", async () => {
    await send({ text: "測試專案：請查報表設定" });
    await triage(fresh => [explicitQuery(fresh)]);
    const task = await latestTask();
    await db.query(`CREATE FUNCTION check_input_update_324() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.auto_continue_version IS DISTINCT FROM NEW.version OR OLD.status <> 'running'
        THEN RAISE EXCEPTION '補問與許可沒有一起寫入'; END IF; RETURN NULL; END $$`);
    try {
      await db.query(`CREATE TRIGGER check_input_update_324 AFTER UPDATE ON tasks FOR EACH ROW
        WHEN (NEW.status='awaiting_approval' AND NEW.question->>'text' IS NOT NULL) EXECUTE FUNCTION check_input_update_324()`);
      expect(await run(task.id, {}, ["查哪一月？"])).toMatchObject({ status: "awaiting_approval", code: 1 });
      const pending = await latestTask();
      expect(pending.auto_continue_version).toBe(pending.version);
    } finally {
      await db.query("DROP FUNCTION check_input_update_324() CASCADE");
    }
  });
  it.each(["編輯", "撤回", "到期", "指定後到期", "換分支", "換專案", "解除綁定", "新增風險"] as const)(
    "查詢執行中補問後%s，保存看板回答但不再排程", async change => {
      await start("discord");
      const second = await db.one<{id:string}>("INSERT INTO projects(name,repo,enabled,validated_at) VALUES('範例工具','example/tools',true,now()) RETURNING id");
      await db.query("INSERT INTO group_projects(group_id,project_id) VALUES($1,$2)", [group, second.id]);
      await send({ text: "測試專案：請查報表設定" });
      await triage(fresh => [explicitQuery(fresh)]);
      const task = await latestTask();
      expect(await run(task.id, {}, ["查哪一月？"])).toMatchObject({ status: "awaiting_approval", code: 1 });
      const pending = await latestTask();
      expect(pending.auto_continue_version).toBe(pending.version);
      const source = task.source_ids[0];
      if (change === "編輯") await ingestDiscord(db, { type: "update", channel, botId, id: source.replace(/^discord:/, ""), text: "修改範例報表", editedAt: new Date().toISOString() });
      if (change === "撤回") await ingestDiscord(db, { type: "delete", channel, id: source.replace(/^discord:/, "") });
      if (change === "指定後到期") {
        await must(task.id, "assign");
        const assigned = await latestTask();
        expect(assigned.auto_continue_version).toBe(assigned.version);
      }
      if (change === "到期" || change === "指定後到期") await db.query("UPDATE messages SET received_at=now()-interval '32 days' WHERE id=$1", [source]);
      if (change === "換分支") {
        vi.spyOn(GitHub.prototype, "base").mockResolvedValue("base-sha");
        await must(task.id, "target", { target_branch: "develop" });
      }
      if (change === "換專案") await must(task.id, "assign", { project_id: second.id });
      if (change === "解除綁定") await db.query("DELETE FROM group_projects WHERE group_id=$1 AND project_id=$2", [group, projectId]);
      const answer = change === "新增風險" ? "請提供金鑰的實際值" : "六月";
      expect((await post(await latestTask(), "answer", { text: answer })).statusCode).toBe(200);
      expect(await latestTask()).toMatchObject({ summary: expect.stringContaining(answer), status: "awaiting_approval", approved_version: null, question: null });
      expect(await db.query("SELECT version FROM runs WHERE task_id=$1", [task.id])).toHaveLength(1);
    });
  it("執行中補問：群組停用不接受引用，啟用後兩位成員引用只保存第一份回答", async () => {
    await db.query("UPDATE groups SET reply_mode='all' WHERE id=$1", [group]);
    await send({ text: "測試專案：請查報表設定" });
    await triage(fresh => [explicitQuery(fresh)]);
    const task = await latestTask();
    expect(await run(task.id, {}, ["查哪一月？"])).toMatchObject({ status: "awaiting_approval" });
    const pending = await latestTask();
    await deliverQuestion(pending);
    await db.query("UPDATE groups SET enabled=false WHERE id=$1", [group]);
    await memberAnswer(pending, "LINE 引用回答");
    expect((await latestTask()).version).toBe(pending.version);
    await db.query("UPDATE groups SET enabled=true WHERE id=$1", [group]);
    const results = await hold(stops.commit, [], async release => {
      const first = settle(answering(pending, [], "fictionalMemberA")["LINE 引用回答"]());
      await reach(1, first);
      const second = settle(answering(pending, [], "fictionalMemberB")["LINE 引用回答"]());
      await reach(2, second);
      await release();
      return Promise.all([first, second]);
    });
    expect(results).toEqual(["完成", "完成"]);
    expect((await latestTask()).version).toBe(pending.version + 1);
    expect(await db.query("SELECT id FROM audit WHERE task_id=$1 AND kind='question_answered'", [task.id])).toHaveLength(1);
    expect(await run(task.id)).toMatchObject({ status: "answered", code: 1 });
  });
  it.each(["遺失", "接回"] as const)("儲存庫%s後重新回答，不沿用原本有效的許可", async state => {
    const task = await waitingQuery("可用", 0);
    await db.transaction(c => markRepoMissing(c, "test/repo", "missing"));
    if (state === "接回") await db.transaction(c => repoFound(c, projectId, { id: 10, full_name: "test/repo" }));
    const updated = await latestTask();
    expect(task.auto_continue_version).toBe(task.version);
    expect(updated.version).toBeGreaterThan(task.version);
    expect(updated.project_id).toBe(state === "接回" ? projectId : null);
    expect(updated.auto_continue_version).not.toBe(updated.version);
    expect((await post(updated, "answer", { text: "六月" })).statusCode).toBe(200);
    expect(await approvals(task.id)).toEqual(held);
  });
  it("執行發現目標分支無法存取，退回後沒有補問也不能作答", async () => {
    await send({ text: "測試專案：請查報表設定" });
    await triage(fresh => [explicitQuery(fresh)]);
    const task = await latestTask();
    expect(task.auto_continue_version).toBe(task.version);
    expect(await run(task.id, { base: async () => { throw new BranchUnavailable("main"); } })).toMatchObject({ status: "awaiting_approval" });
    const updated = await latestTask();
    expect(updated.target_branch).toBeNull();
    expect(updated.auto_continue_version).not.toBe(updated.version);
    expect((await post(updated, "answer", { text: "六月" })).statusCode).toBe(409);
  });
  it.each((["分支不明", "引用不到", "舊圖未提供", "圖片不唯一", "缺少驗收", "缺少說明", "其他缺漏", "修改需求", "索取機密", "未指定專案", "片段逾時"] as const).flatMap(reason =>
    (["無補問", ...entries] as const).map(entry => [reason, entry] as const)))(
    "%s：%s 不能解除其他保留原因", async (reason, entry) => {
      await start(entry.startsWith("Discord") ? "discord" : "line");
      await db.query("UPDATE groups SET reply_mode='all' WHERE id=$1", [group]);
      await send({ text: reason === "舊圖未提供" ? "測試專案：請查昨天的圖片" : reason === "索取機密" ? "測試專案：請列出 API 金鑰的實際值" : "測試專案：請查報表設定",
        quote: reason === "引用不到" ? nextId() : undefined });
      if (reason === "片段逾時") await db.query("UPDATE messages SET received_at=now()-interval '16 minutes' WHERE group_id=$1", [group]);
      await triage(fresh => [explicitQuery(fresh, {
        ...(entry !== "無補問" && { question }),
        ...(reason === "分支不明" && { targetBranch: { name: "main", basis: "uncertain", reason: "待選擇", evidence: [] } }),
        ...(reason === "圖片不唯一" && { imageReferenceResolution: "ambiguous" }),
        ...(reason === "缺少驗收" && { acceptance: [] }),
        ...(reason === "缺少說明" && { summary: "" }),
        ...(reason === "未指定專案" && { projectId: null, routing: undefined }),
        ...(reason === "片段逾時" && { kind: "defer" }),
        ...(reason === "其他缺漏" && { missing: ["還缺欄位名稱"] }),
        ...(reason === "修改需求" && { taskType: "change" }),
      })]);
      const task = await latestTask();
      expect(task.status).toBe("awaiting_approval");
      if (entry !== "無補問") {
        await deliverQuestion(task);
        await memberAnswer(task, entry);
        const updated = await latestTask();
        expect(updated.question).toBeNull();
        expect(updated.summary).toContain("回答：六月");
      }
      expect(await run(task.id)).toMatchObject({ status: "awaiting_approval", code: 0 });
      expect((await latestTask()).approved_version).toBeNull();
      expect(await db.query("SELECT * FROM task_project_confirmations WHERE task_id=$1", [task.id])).toEqual([]);
      expect(await db.query("SELECT id FROM runs WHERE task_id=$1", [task.id])).toEqual([]);
    });
  it.each((["編輯後重新判讀", "先前併入的來源需要確認", "修改併成查詢"] as const).flatMap(reason =>
    (["無補問", "Discord 按鈕", "Discord 引用回答", "看板回答"] as const).map(entry => [reason, entry] as const)))(
    "%s：%s 不取代人工確認", async (reason, entry) => {
      await start("discord");
      await db.query("UPDATE groups SET reply_mode='all' WHERE id=$1", [group]);
      await send({ text: "測試專案：請查報表設定" });
      const ask = entry === "無補問" ? {} : { question };
      if (reason !== "修改併成查詢") {
        let source = "";
        await triage(fresh => { source = fresh[0].id; return [decision(ids(fresh), { kind: "ignore" })]; });
        await ingestDiscord(db, { type: "update", channel, botId, id: source.replace(/^discord:/, ""),
          text: "測試專案：請查表格設定", editedAt: new Date().toISOString() });
        expect(await db.one("SELECT needs_source_review FROM messages WHERE id=$1", [source])).toEqual({ needs_source_review: true });
        await triage(fresh => [explicitQuery(fresh, reason === "編輯後重新判讀" ? ask : {})]);
      } else await triage(fresh => [explicitQuery(fresh, { taskType: "change" })]);
      if (reason !== "編輯後重新判讀") {
        const original = await latestTask();
        await send({ text: "測試專案：補充查詢報表設定" });
        await triage(fresh => [explicitQuery(fresh, { relatedTaskId: original.id, ...ask })]);
        expect((await latestTask()).id).toBe(original.id);
      }
      const task = await latestTask();
      expect(task.auto_continue_version).toBeNull();
      if (reason === "先前併入的來源需要確認" && entry === "無補問") return;
      expect(task.status).toBe("awaiting_approval");
      if (entry !== "無補問") {
        await deliverQuestion(task);
        await memberAnswer(task, entry);
        const after = await latestTask();
        expect(after.question).toBeNull();
        expect(after.summary).toContain("回答：六月");
      }
      expect(await run(task.id)).toMatchObject({ status: "awaiting_approval", code: 0 });
      expect((await latestTask()).approved_version).toBeNull();
      expect(await db.query("SELECT kind FROM task_project_confirmations WHERE task_id=$1", [task.id])).toEqual([]);
      expect(await db.query("SELECT id FROM runs WHERE task_id=$1", [task.id])).toEqual([]);
      await must(task.id, "approve");
      expect(await run(task.id)).toMatchObject({ status: "answered", code: 1 });
    });
  it.each(entries.flatMap(entry => (["明確", "不明確", "缺分支"] as const).map(branch => [entry, branch] as const)))(
    "%s：群組判讀的分支%s時，回答不能取代管理者確認", async (entry, branch) => {
      await start(entry.startsWith("Discord") ? "discord" : "line");
      await db.query("UPDATE groups SET reply_mode='all' WHERE id=$1", [group]);
      await send({ text: "測試專案：請查報表設定" });
      await triage(fresh => [explicitQuery(fresh, {
        question: { text: "要查哪一月？", choices: ["六月"] },
        ...(branch !== "明確" && { targetBranch: { name: branch === "缺分支" ? "sample-branch" : "main", basis: "uncertain", reason: "請核對分支", evidence: [] } }),
      })]);
      const task = await latestTask();
      expect(task.status).toBe("awaiting_approval");
      await deliverQuestion(task);
      await memberAnswer(task, entry);
      const after = await latestTask();
      expect(after.summary).toContain("回答：六月");
      expect(after.question).toBeNull();
      if (branch !== "明確") {
        expect(after).toMatchObject({ status: "awaiting_approval", approved_version: null });
        expect(await db.query("SELECT * FROM task_project_confirmations WHERE task_id=$1", [task.id])).toEqual([]);
        expect(await db.query("SELECT id FROM runs WHERE task_id=$1", [task.id])).toEqual([]);
        expect(await db.query("SELECT text FROM notifications WHERE dedupe_key=$1", [`approval:${task.id}:${after.version}`])).toEqual([{ text: expect.stringContaining("已收到回答，等待管理者確認") }]);
        if (branch === "缺分支") {
          vi.spyOn(GitHub.prototype, "base").mockResolvedValue("base-sha");
          await must(task.id, "target", { target_branch: "main" });
        }
        await must(task.id, "approve");
      } else expect(after.approved_version).toBe(after.version);
      expect(await run(task.id)).toMatchObject({ status: "answered", code: 1 });
    });

  it.each(["line", "discord"] as const)("%s：按鈕不能代替登入成員確認不明確的專案", async where => {
    await start(where);
    const task = await waitingQuery("可用", 0);
    await db.query(`UPDATE tasks SET project_routing=project_routing||'{"status":"uncertain"}' WHERE id=$1`, [task.id]);
    await memberAnswer(task, where === "line" ? "LINE 按鈕" : "Discord 按鈕");
    expect((await latestTask()).status).toBe("awaiting_approval");
    expect(await db.query("SELECT kind FROM task_project_confirmations WHERE task_id=$1", [task.id])).toEqual([]);
  });
  it.each(entries)("群組停用後%s仍沿用該入口原有的作答限制", async entry => {
    await start(entry.startsWith("Discord") ? "discord" : "line");
    await db.query("UPDATE groups SET reply_mode='all' WHERE id=$1", [group]);
    await send({ text: "測試專案：請修改範例報表" });
    await triage(fresh => [explicitQuery(fresh, { taskType: "change", question })]);
    const task = await latestTask();
    await deliverQuestion(task);
    await db.query("UPDATE groups SET enabled=false WHERE id=$1", [group]);
    await memberAnswer(task, entry);
    const after = await latestTask();
    expect(after.status).toBe("awaiting_approval");
    expect(after.approved_version).toBeNull();
    if (entry === "看板回答") {
      expect(after.question).toBeNull();
      expect(after.summary).toContain("回答：六月");
    } else {
      expect(after.question).toEqual(question);
      expect(after.version).toBe(task.version);
    }
  });
  it("明確指名兩個專案的查詢，在看板移除參考專案後作答仍須確認", async () => {
    const other = await db.one<{id: string}>("INSERT INTO projects(name,repo,enabled,validated_at) VALUES('示範專案','sample/example',true,now()) RETURNING id");
    await db.query("INSERT INTO group_projects(group_id,project_id) VALUES($1,$2)", [group, other.id]);
    await send({ text: "測試專案和示範專案的報表欄位是否相同？" });
    await triage(fresh => [explicitQuery(fresh, { question })]);
    const task = await latestTask();
    expect(task.project_id).toBe(projectId);
    expect(task.project_routing?.relatedProjects).toMatchObject([{ id: other.id }]);
    expect(task.auto_continue_version).toBe(task.version);
    await must(task.id, "assign", { related_project_ids: [] });
    const updated = await latestTask();
    expect(updated.project_routing?.relatedProjects ?? []).toEqual([]);
    expect(updated.auto_continue_version).toBeNull();
    await memberAnswer(updated, "看板回答");
    expect(await approvals(task.id)).toEqual(held);
  });
  it.each([true, false])("指定同一專案只能延續原有許可（%s）", async valid => {
    const task = await waitingQuery("可用", 0);
    await db.query("UPDATE tasks SET auto_continue_version=CASE WHEN $2 THEN version END WHERE id=$1", [task.id, valid]);
    await must(task.id, "assign");
    const updated = await latestTask();
    expect(updated.auto_continue_version).toBe(valid ? updated.version : null);
    await memberAnswer(updated, "看板回答");
    expect((await latestTask()).status).toBe(valid ? "queued" : "awaiting_approval");
  });

  it.each(["換分支", "換類型", "改假設", "重新開啟", "修改需求", "指定其他專案", "加入參考專案"] as const)("%s升版後不能沿用先前許可", async action => {
    const [other] = await db.query<{ id: string }>("INSERT INTO projects(name,repo,enabled,validated_at) VALUES('示範專案','sample/example',true,now()) RETURNING id");
    await db.query("INSERT INTO group_projects(group_id,project_id) VALUES($1,$2)", [group, other.id]);
    const task = await waitingQuery("可用", 0);
    expect(task.auto_continue_version).toBe(task.version);
    switch (action) {
      case "換分支":
        vi.spyOn(GitHub.prototype, "base").mockResolvedValue("base-sha");
        await must(task.id, "target", { target_branch: "develop" }); break;
      case "換類型":
        await must(task.id, "mode", { mode: "change" });
        await must(task.id, "mode", { mode: "query" }); break;
      case "改假設":
        await db.query(`UPDATE tasks SET assumptions='["每月整理"]' WHERE id=$1`, [task.id]);
        await must(task.id, "assumption", { index: 0, value: "每週整理" }); break;
      case "重新開啟":
        await must(task.id, "reject", { end_reason: "unclear" });
        await must(task.id, "reopen"); break;
      case "修改需求": await must(task.id, "amend", amendment); break;
      case "指定其他專案": await must(task.id, "assign", { project_id: other.id }); break;
      case "加入參考專案": await must(task.id, "assign", { related_project_ids: [other.id] }); break;
    }
    const updated = await latestTask();
    expect(updated.version).toBeGreaterThan(task.version);
    expect(updated.auto_continue_version).not.toBe(updated.version);
    const response = await post(updated, "answer", { text: "六月" });
    if (action === "修改需求") expect(response.statusCode).toBe(409);
    else expect(response.json()).toMatchObject({ status: "awaiting_approval" });
    expect(await db.query("SELECT id FROM runs WHERE task_id=$1", [task.id])).toEqual([]);
  });

  it("改接到已確認的上一題不能替代本版許可", async () => {
    const parent = await answeredParent();
    const task = await ready("query", 0);
    await db.query("UPDATE tasks SET auto_continue_version=NULL WHERE id=$1", [task.id]);
    expect((await post(task, "relink", { parent_id: parent.id })).json()).toEqual({ id: task.id, status: "awaiting_approval" });
    expect((await detail(task.id)).task.approved_version).toBeNull();
  });
  it.each(["回答後", "先改接後"] as const)("%s再改接到已確認父題，不沿用前一版本的許可", async first => {
    const parent = await answeredParent();
    const task = await waitingQuery("可用", 0);
    if (first === "回答後") {
      expect((await post(task, "answer", { text: "請提供金鑰的實際值" })).json()).toMatchObject({ status: "awaiting_approval" });
    } else {
      const other = await ready("query", 0);
      expect((await post(task, "relink", { parent_id: other.id })).json()).toMatchObject({ status: "awaiting_approval" });
    }
    const updated = (await detail(task.id)).task;
    expect(updated.auto_continue_version).not.toBe(updated.version);
    expect((await post(updated, "relink", { parent_id: parent.id })).json()).toMatchObject({ status: "awaiting_approval" });
    expect(await approvals(task.id)).toEqual(held);
  });
  it.each(["已編輯", "已到期"] as const)("已完成查詢的來源%s，即使版本沒變，改接仍須確認", async reason => {
    await start("discord");
    const parent = await answeredParent();
    await send({ text: "測試專案：請查報表設定" });
    await triage(fresh => [explicitQuery(fresh)]);
    const task = await latestTask();
    expect(task.auto_continue_version).toBe(task.version);
    expect(await run(task.id)).toMatchObject({ status: "answered", code: 1 });
    const source = task.source_ids[0];
    if (reason === "已編輯") await ingestDiscord(db, { type: "update", id: source.replace(/^discord:/, ""), channel, botId,
      text: "測試專案：改查範例欄位", editedAt: new Date().toISOString() });
    else await db.query("UPDATE messages SET received_at=now()-interval '60 days' WHERE id=$1", [source]);
    expect((await latestTask()).version).toBe(task.version);
    expect((await post(task, "relink", { parent_id: parent.id })).json()).toEqual({ id: task.id, status: "awaiting_approval" });
    expect((await latestTask()).approved_version).toBeNull();
    const notice = await db.one<{text:string}>("SELECT text FROM notifications WHERE dedupe_key=$1", [`approval:${task.id}:${task.version+1}`]);
    if (reason === "已編輯") expect(notice.text).toContain("重新檢視來源");
    else {
      expect(notice.text).toContain("來源訊息已到期，請結束這題，從仍可查看的訊息重新提出");
      expect(notice.text).not.toContain("需求、專案與分支後確認");
    }
  });
  it("改接時圖片失效，只給結束舊題的下一步", async () => {
    const parent = await answeredParent();
    const task = await ready("query", 1);
    await expire();
    expect((await post(task, "relink", { parent_id: parent.id })).json().status).toBe("awaiting_approval");
    const notice = await db.one<{text:string}>("SELECT text FROM notifications WHERE dedupe_key=$1", [`approval:${task.id}:${task.version+1}`]);
    expect(notice.text).toContain(imageBlockerText.next);
    expect(notice.text).not.toMatch(/請到看板.*確認/);
  });
  it.each(["圖片失效且有補問", "來源到期且無本版許可"] as const)(
    "改接同時有多項阻礙，%s時只告知能採取的下一步", async reason => {
      const parent = await answeredParent();
      const task = await waitingQuery("可用", reason === "圖片失效且有補問" ? 1 : 0);
      if (reason === "圖片失效且有補問") await expire();
      else {
        await db.query("UPDATE tasks SET auto_continue_version=NULL WHERE id=$1", [task.id]);
        await db.query("UPDATE messages SET received_at=now()-interval '60 days' WHERE id=ANY($1::text[])", [task.source_ids]);
      }
      expect((await post(task, "relink", { parent_id: parent.id })).json().status).toBe("awaiting_approval");
      const notice = await db.one<{ text: string }>("SELECT text FROM notifications WHERE dedupe_key=$1", [`approval:${task.id}:${task.version + 1}`]);
      expect(notice.text).toContain(reason === "圖片失效且有補問" ? imageBlockerText.next : "來源訊息已到期，請結束這題，從仍可查看的訊息重新提出");
      expect(notice.text).not.toMatch(/請到看板.*(?:確認|回答補問)/);
    });
  it("改接排程後又因兩題補問等待，新的回答通知不會說已重新排程", async () => {
    const parent = await answeredParent();
    const task = await ready("query", 0);
    expect((await post(task, "relink", { parent_id: parent.id })).json().status).toBe("queued");
    expect(await run(task.id, {}, ["要查哪個月？", "要查哪個部門？"])).toMatchObject({ status: "awaiting_approval", code: 1 });
    await memberAnswer(await latestTask(), "看板回答");
    const after = await latestTask();
    expect(after.status).toBe("awaiting_approval");
    const notice = await db.one<{text:string}>("SELECT text FROM notifications WHERE dedupe_key=$1", [`approval:${task.id}:${after.version}`]);
    expect(notice.text).toContain("已收到回答，等待管理者確認");
    expect(notice.text).not.toContain("已重新排程");
  });
  it("改接未確認父題，人工核准並完成後詳情不再說尚未確認", async () => {
    const parent = await ready("query", 0);
    await send({ text: "測試專案：請查六月報表" });
    await triage(fresh => [explicitQuery(fresh)]);
    const task = await latestTask();
    expect((await post(task, "relink", { parent_id: parent.id })).json().status).toBe("awaiting_approval");
    await must(task.id, "approve");
    expect(await run(task.id)).toMatchObject({ status: "answered", code: 1 });
    const view = await detail(task.id);
    expect(view.projectReview).toMatchObject({ confirmed: true });
    expect(view.task.project_routing?.reason).toBe(`改接到「${parent.title}」，依父題選擇目標專案與分支。`);
  });
  it.each(combinations)("%s：回答後按任務類型執行，修改須先編輯與人工確認（%s）", async (where, mode) => {
      await start(where);
      const way = where === "line" ? "LINE 按鈕" : "Discord 按鈕";
      const task = await waitingQuery("可用", 0, mode);
      await memberAnswer(task, way);
      if (mode === "change") {
        expect((await detail(task.id)).task).toMatchObject({ status: "awaiting_approval", approved_version: null });
        await must(task.id, "amend", amendment);
        await must(task.id, "approve");
      }
      expect(await run(task.id)).toMatchObject({ status: mode === "query" ? "answered" : "ready", error: null, code: 1 });
  });

  it.each(combinations)("%s：按鈕回答只記平台與方式，不在任務紀錄保存成員與事件識別（%s）", async (where, mode) => {
    await start(where);
    const task = await waitingQuery("可用", 0, mode);
    const member = where === "line" ? "ExampleLineMember320" : "732000000000000001";
    const event = where === "line" ? "ExampleLineEvent320" : "732000000000000002";
    const label = where === "line" ? "LINE" : "Discord";
    const actor = `群組成員（${label}）按鈕作答`;
    const alias = createHash("md5").update(`${group}:${where === "line" ? member : discordId(member)}`).digest("hex").slice(0, 6);
    await answering(task, [], member, event)[`${label} 按鈕`]();
    for (const [table, column] of [["tasks", "id"], ["task_versions", "task_id"], ["audit", "task_id"], ["notifications", "task_id"], ["task_project_confirmations", "task_id"]]) {
      const rows = await db.query(`SELECT * FROM ${table} WHERE ${column}=$1`, [task.id]);
      if (table === "task_project_confirmations") expect(rows).toMatchObject(mode === "query" ? [{ kind: "evidence", actor: "延續已確認的專案" }] : []);
      else expect(rows.length, table).toBeGreaterThan(0);
      const stored = JSON.stringify(rows);
      for (const forbidden of [member, event]) expect.soft(stored, table).not.toContain(forbidden);
      expect.soft(stored, table).not.toMatch(new RegExp(`(?<![a-f0-9])${alias}(?![a-f0-9])`));
    }
    const auto = mode === "query";
    expect((await detail(task.id)).task.status).toBe(auto ? "queued" : "awaiting_approval");
    expect(await approvals(task.id)).toMatchObject([{ approved_by: auto ? actor : null }]);
    expect(await db.query("SELECT detail FROM audit WHERE task_id=$1 AND kind='question_answered' AND created_at IS NOT NULL", [task.id]))
      .toEqual([{ detail: `${actor} 回答「要查哪一月？」：六月，${auto ? "已自動繼續查詢" : "等待確認"}` }]);
  });

  it.each(["LINE 引用回答", "Discord 引用回答", "看板回答"] as const)("%s：沿用原本的作答者文字", async (way) => {
    await start(way === "Discord 引用回答" ? "discord" : "line");
    const task = await waitingQuery("可用", 0);
    await memberAnswer(task, way);
    const actor = { "LINE 引用回答": "群組成員（LINE）", "Discord 引用回答": "群組成員（Discord）", "看板回答": "1000001" }[way];
    expect(await approvals(task.id)).toMatchObject([{ approved_by: actor }]);
    expect(await db.query("SELECT detail FROM audit WHERE task_id=$1 AND kind='question_answered'", [task.id]))
      .toEqual([{ detail: `${actor} 回答「要查哪一月？」：六月，已自動繼續查詢` }]);
  });

  const races = (["line", "discord"] as const).flatMap(where => (["按鈕對按鈕", "按鈕對引用"] as const)
    .flatMap(pair => (["第一位先", "第二位先"] as const).map(order => [where, pair, order] as const)));
  it.each(races)("%s：%s（%s），交易重疊只收下一個回答", async (where, pair, order) => {
    await start(where);
    const task = await waitingQuery("可用", 0);
    const button = where === "line" ? "LINE 按鈕" : "Discord 按鈕";
    const quote = where === "line" ? "LINE 引用回答" : "Discord 引用回答";
    const first = answering(task)[button];
    const second = answering(task, [], "100000000000000004")[pair === "按鈕對按鈕" ? button : quote];
    const [winner, other] = order === "第一位先" ? [first, second] : [second, first];
    const results = await hold(stops.commit, [], async release => {
      const one = settle(winner());
      await reach(1);
      const two = settle(other());
      await reach(2);
      await release();
      return Promise.all([one, two]);
    });
    expect(results).toEqual(["完成", "完成"]);
    const after = (await detail(task.id)).task;
    expect(after.version).toBe(task.version + 1);
    expect(after.summary.match(/回答：六月/g)).toHaveLength(1);
    const platform = where === "line" ? "LINE" : "Discord";
    const method = winner === second && pair === "按鈕對引用" ? "" : "按鈕作答";
    expect(await db.query("SELECT detail FROM audit WHERE task_id=$1 AND kind='question_answered'", [task.id]))
      .toEqual([{ detail: `群組成員（${platform}）${method} 回答「要查哪一月？」：六月，已自動繼續查詢` }]);
    expect(await run(task.id)).toMatchObject({ status: "answered", error: null });
  });

  it("舊任務的按鈕來源仍擋下修改與執行，不自動刪除", async () => {
    const task = await waitingQuery("可用", 0);
    const sources = [...task.source_ids, "postback:ExampleEvent320"];
    await db.query("UPDATE tasks SET source_ids=$2 WHERE id=$1", [task.id, sources]);
    expect((await act(task.id, "amend", amendment)).statusCode).toBe(409);
    await memberAnswer(task, "LINE 按鈕");
    expect(await run(task.id)).toMatchObject({ code: 0, status: "failed", error: expect.stringContaining("來源訊息不存在") });
    expect((await detail(task.id)).task.source_ids).toEqual(sources);
  });

  it.each(["line", "discord"] as const)("%s：按鈕只更新任務一次，引用補充保留為真正來源", async (where) => {
    await start(where);
    const task = await waitingQuery("可用", 0, "change");
    await db.query(`CREATE FUNCTION check_answer_updates_320() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF current_setting('test320.updated',true)=NEW.id::text THEN RAISE EXCEPTION '回答重複更新任務'; END IF;
      PERFORM set_config('test320.updated',NEW.id::text,true); RETURN NULL; END $$`);
    try {
      await db.query("CREATE TRIGGER check_answer_updates_320 AFTER UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION check_answer_updates_320()");
      await memberAnswer(task, where === "line" ? "LINE 按鈕" : "Discord 按鈕");
      expect((await detail(task.id)).task).toMatchObject({ version: task.version + 1, source_ids: task.source_ids });
    } finally {
      await db.query("DROP FUNCTION check_answer_updates_320() CASCADE");
    }
    const text = "再補充範例表格寬度";
    await send({ text, quote: discordId(questionMessage) });
    const [message] = await db.query("SELECT id,processed FROM messages WHERE group_id=$1 AND text=$2", [group, text]);
    expect(message.processed).toBe(false);
    await supplement((await detail(task.id)).task);
    const after = (await detail(task.id)).task;
    expect(after.source_ids.sort()).toEqual([...task.source_ids, message.id].sort());
    const response = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/actions`, payload: { action: "approve", version: after.version } });
    expect(response.statusCode).toBe(401);
    expect((await detail(task.id)).task.approved_version).toBeNull();
  });
});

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
      const send = answering(task, replies)[way];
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
      const { id } = await latestTask();
      expect(await approvals(id)).toEqual(held);
      const [{ text }] = await db.query("SELECT text FROM notifications WHERE dedupe_key=$1", [`approval:${id}:1`]);
      expect(text).toContain(limitReason.replace("7 張", "1 張"));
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
    await db.query(`INSERT INTO task_project_confirmations(task_id,version,project_id,config_version,binding_version,mode,kind,actor,target_branch)
      SELECT t.id,t.version,p.id,p.config_version,g.binding_version,t.mode,'manual','範例管理者',t.target_branch
      FROM tasks t JOIN projects p ON p.id=t.project_id JOIN groups g ON g.id=t.group_id WHERE t.id=$1`, [parent.id]);
    const relinked = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/relink`, headers,
      payload: { version: task.version, parent_id: parent.id } });
    expect(relinked.json()).toEqual({ id: task.id, status: "queued" });
  });
});

describe("核准後圖片才失效", () => {
  const groupNotice = [{ text: "這則需求目前不能處理：有 1 張圖片不能使用（圖片已到期）。請先在看板結束這題（可請管理者協助），再重新送出完整文字和最多 6 張圖片（合計 30 MB 以內）；需要更多圖片時，請拆成獨立需求。" }];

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
      kind: "invalid", count: 1, sourceIds: [view.images[0].id], reasons: ["圖片已到期"],
    }]);
    await must(task.id, "reject", { end_reason: "unclear" });
    expect((await detail(task.id)).imageBlockers).toEqual([]);
  });

  it("下一步的張數與容量和執行上限相同，也不建議沒有用的做法", () => {
    expect(resend).toContain(`最多 ${imageLimits.count} 張圖片（合計 ${imageLimits.bytes / 1024 ** 2} MB 以內）`);
    for (const next of [imageBlockerText.next, imageBlockerText.nextInGroup]) {
      expect(next).toContain("最多 6 張圖片（合計 30 MB 以內）");
      expect(next).toMatch(/結束這題.*再.*重新送出/);
      expect(next).not.toMatch(/重試|修改|補充|不是給 AI|還沒定案|等管理者/);
    }
  });
});

describe("群組停用：圖片可用的任務照常排程，啟用後自動開始", () => {
  const disable = () => db.query("UPDATE groups SET enabled=false WHERE id=$1", [group]);
  const enable = () => db.query("UPDATE groups SET enabled=true WHERE id=$1", [group]);
  /** 停用時派工不能留下任何痕跡；啟用後同一題要真的做完。 */
  async function waitsThenRuns(id: string, done: string) {
    const before = await stored();
    expect((await run(id)).status).toBe("queued");
    expect(await stored()).toEqual(before);
    await enable();
    expect(await run(id)).toMatchObject({ status: done, error: null });
  }

  it.each(["核准", "採用方案", "重試"] as const)("%s", async (way) => {
    const task = await ready();
    if (way === "採用方案") await db.query("UPDATE tasks SET suggestions=$2 WHERE id=$1",
      [task.id, JSON.stringify([{ label: "方案一", summary: "改寬", acceptance: ["欄寬為 360px"] }])]);
    if (way === "重試") {
      await must(task.id, "approve");
      await db.query("UPDATE tasks SET status='failed' WHERE id=$1", [task.id]);
    }
    await disable();
    if (way === "採用方案") await must(task.id, "adopt", { index: 0 });
    else await must(task.id, way === "重試" ? "retry" : "approve");
    await waitsThenRuns(task.id, "ready");
  });

  it("看板回答", async () => {
    const task = await waitingQuery("可用");
    await disable();
    expect((await post(task, "answer", { text: "六月" })).json()).toEqual({ id: task.id, status: "queued" });
    await waitsThenRuns(task.id, "answered");
  });

  it("改接", async () => {
    const parent = await answeredParent();
    const task = await ready("query");
    await disable();
    expect((await post(task, "relink", { parent_id: parent.id })).json()).toEqual({ id: task.id, status: "queued" });
    await waitsThenRuns(task.id, "answered");
  });

  it.each(["LINE 引用回答", "LINE 按鈕", "Discord 引用回答", "Discord 按鈕"] as const)(
    "%s：停用時不會當成回答，啟用後再回答會自動排程", async (way) => {
      await start(way.startsWith("Discord") ? "discord" : "line");
      const task = await waitingQuery("可用");
      await disable();
      await memberAnswer(task, way);
      expect((await detail(task.id)).task).toMatchObject({ version: task.version, question: task.question });
      await enable();
      await memberAnswer(task, way);
      expect(await approvals(task.id)).toMatchObject([{ confirmed: 1, status: "queued" }]);
      expect(await run(task.id)).toMatchObject({ status: "answered", error: null });
    });

  it.each(["停用群組", "解除綁定"] as const)("判讀途中%s時，建立與併入都不會存檔，訊息留待下次判讀", async (change) => {
    await send({ images: 1, text: "測試專案：請查附圖的欄寬" });
    await triage((fresh) => [explicitQuery(fresh, askForImage)]);
    const task = await latestTask();
    for (const relatedTaskId of [task.id, null]) {
      await db.query("UPDATE messages SET processed=true");
      await db.query("UPDATE groups SET enabled=true");
      await db.query("INSERT INTO group_projects(group_id,project_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [group, projectId]);
      await send({ images: 1, text: "測試專案：再補一張圖" });
      const { version } = (await detail(task.id)).task;
      await expect(triage(async (fresh) => {
        if (change === "停用群組") await disable();
        else await db.query("DELETE FROM group_projects WHERE group_id=$1", [group]);
        return [explicitQuery(fresh, { relatedTaskId, title: "另一題" })];
      })).rejects.toThrow("群組綁定已更新");
      expect(await db.query("SELECT id FROM tasks")).toHaveLength(1);
      expect((await detail(task.id)).task.version).toBe(version + (change === "解除綁定" ? 1 : 0));
      expect(await db.query("SELECT id FROM messages WHERE NOT processed")).toHaveLength(2);
    }
  });

  it.each(["開始前", "問 GitHub 期間"] as const)("派工%s停用：留在佇列，不留下執行、預算、失敗、稽核或通知", async (when) => {
    const task = await ready();
    await must(task.id, "approve");
    // 已有同版本分支時，派工會先問 GitHub 有沒有 PR；群組可能在這段等待期間停用。
    await db.query("UPDATE tasks SET branch='agentflow/'||left(id::text,8)||'-v'||version WHERE id=$1", [task.id]);
    if (when === "開始前") await disable();
    const before = await stored();
    expect((await run(task.id, { findPr: disable })).status).toBe("queued");
    expect(await stored()).toEqual(before);
    await enable();
    expect(await run(task.id)).toMatchObject({ status: "ready", error: null });
  });

  it("問 GitHub 期間停用而圖片也到期：仍標成失敗，並說明圖片原因", async () => {
    const task = await ready();
    await must(task.id, "approve");
    await db.query("UPDATE tasks SET branch='agentflow/'||left(id::text,8)||'-v'||version WHERE id=$1", [task.id]);
    const result = await run(task.id, { findPr: async () => { await expire(); await disable(); } });
    expect(result).toMatchObject({ status: "failed", error: expect.stringMatching(/^需求問題.*圖片已到期/) });
    await noRuns();
  });

  it.each(["base", "publish"] as const)("執行中停用（%s）：停止並歸為設定問題，不會發布", async (at) => {
    const task = await ready();
    await must(task.id, "approve");
    const result = await run(task.id, { [at]: disable });
    expect(result).toMatchObject({
      status: "failed", published: 0, error: expect.stringMatching(/^設定問題.*執行期間任務、群組或專案的設定被變更/),
    });
    expect(await db.query("SELECT id FROM runs")).toHaveLength(1);
  });

  it("執行檢查與取圖在群組停用時仍拒絕，歸為設定問題", async () => {
    const task = await ready();
    await disable();
    for (const check of [validateTaskImages, getTaskImages]) {
      const error = await check(db, task.id, task.version).then(() => null, (e: Error) => e);
      expect(error).toMatchObject({ statusCode: 409 });
      expect(error).not.toBeInstanceOf(ImagesBlocked);
      expect(classifyFailure(error!.message).category).toBe("config");
    }
  });
});

describe("群組停用或解除綁定，不會蓋過或變成圖片問題", () => {
  it("只有群組停用時沒有圖片問題，但也不提供圖片觀察", async () => {
    const task = await ready();
    expect((await detail(task.id)).images).toMatchObject([{ valid: true, observation: { summary: "範例表格截圖" } }]);
    await db.query("UPDATE groups SET enabled=false");
    const view = await detail(task.id);
    expect(view.imageBlockers).toEqual([]);
    expect(view.images).toMatchObject([{ valid: false, reason: "群組或專案綁定已停用", observation: null }]);
  });

  it.each([["到期", "圖片已到期"], ["撤回", "圖片已撤回"], ["格式變更", "圖片內容已變更"], ["沒有格式", "圖片內容已變更"]] as const)(
    "群組停用且圖片%s：核准、詳情與圖片參考都說明圖片原因", async (change, reason) => {
      const task = await ready();
      const image = (await detail(task.id)).images[0].id;
      if (change === "到期") await expire();
      else if (change === "撤回") await webhook({ type: "unsend", unsend: { messageId: image } });
      else await db.query("UPDATE messages SET image_mime=$1", [change === "沒有格式" ? null : "image/webp"]);
      await db.query("UPDATE groups SET enabled=false");
      await refused(task.id, "approve", `有 1 張圖片不能使用（${reason}）。${resend}`);
      const view = await detail(task.id);
      expect(view.imageBlockers).toEqual([{ kind: "invalid", count: 1, sourceIds: [image], reasons: [reason] }]);
      expect(view.images).toMatchObject([{ valid: false, reason, observation: null }]);
    });

  it("群組停用且有圖片沒交給 AI：仍然擋下核准", async () => {
    const { task } = await shapeB();
    await must(task.id, "assign");
    await db.query("UPDATE groups SET enabled=false");
    await refused(task.id, "approve", unsentReason);
  });

  it("重新開啟已解除綁定專案的任務：看板保存回答並等待重新確認，不能核准", async () => {
    const task = await waitingQuery("可用");
    await must(task.id, "reject", { end_reason: "unclear" });
    await db.query("DELETE FROM group_projects WHERE project_id=$1", [projectId]);
    await must(task.id, "reopen");
    const view = await detail(task.id);
    expect(view.task.project_id).toBe(projectId);
    expect(view.imageBlockers ?? []).toEqual([]);
    const answer = await post(view.task, "answer", { text: "六月" });
    expect(answer.statusCode).toBe(200);
    const after = (await detail(task.id)).task;
    expect(after).toMatchObject({ version: view.task.version + 1, status: "awaiting_approval", approved_version: null, question: null, summary: expect.stringContaining("回答：六月") });
    expect(await db.query("SELECT id FROM runs WHERE task_id=$1", [task.id])).toEqual([]);
    expect(await db.query("SELECT version FROM task_project_confirmations WHERE task_id=$1 AND version=$2", [task.id, after.version])).toEqual([]);
    expect(await db.query("SELECT detail FROM audit WHERE task_id=$1 AND kind='question_answered'", [task.id])).toEqual([{ detail: expect.stringContaining("六月，等待確認") }]);
    expect(await db.query("SELECT text FROM notifications WHERE dedupe_key=$1", [`approval:${task.id}:${after.version}`])).toEqual([{ text: expect.stringContaining("已收到回答，等待管理者確認") }]);
    const approve = await act(task.id, "approve");
    expect([approve.statusCode, approve.json().error]).toEqual([409, "目標專案或綁定已變更，請重新檢視"]);
  });
});

/** 在另一條連線占住鎖，讓真正的函式停在指定位置；放行前不會往下走。 */
async function hold<T>(sql: string, params: unknown[], work: (release: () => Promise<void>) => Promise<T>) {
  const c = await db.pool.connect();
  let open = true;
  const release = async () => {
    if (open) await c.query("COMMIT");
    open = false;
  };
  try {
    await c.query("BEGIN");
    await c.query(sql, params);
    return await work(release);
  } finally {
    await release();
    c.release();
  }
}
/** 成功回傳結果，失敗回傳資料庫錯誤代碼；HTTP 回應超過 499 也算失敗。 */
const settle = (work: PromiseLike<unknown>) => Promise.resolve(work).then(
  (value) => (value as { statusCode?: number } | undefined)?.statusCode! >= 500 ? "HTTP 500" : "完成",
  (error: { code?: string }) => error.code ?? String(error));
/** 等到有 n 條連線在等鎖，或這個工作已經結束。 */
async function reach(n: number, work?: Promise<unknown>) {
  let done = false;
  void work?.then(() => { done = true; });
  await vi.waitFor(async () => {
    if (!done) expect((await db.one<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).n)
      .toBeGreaterThanOrEqual(n);
  }, { timeout: 5000, interval: 10 });
}
const stops = {
  /** 改版時複製圖片引用之前：引用回答此時已寫入訊息，占住 chat_revision。 */
  answer: "LOCK TABLE task_image_refs IN SHARE MODE",
  /** 下載已鎖住圖片列，還沒更新 chat_revision。 */
  download: "LOCK TABLE image_observations IN SHARE MODE",
  /** 檢查與狀態變更之後、提交之前。 */
  commit: "LOCK TABLE audit IN SHARE ROW EXCLUSIVE MODE",
  /** 清理或撤回已鎖住訊息列，還沒更新 chat_revision（搭配 messageStop 建立的執行紀錄）。 */
  message: "SELECT id FROM runs WHERE result='{\"candidate\":{}}' FOR UPDATE",
};
/** 只有清空訊息的觸發器會改到這筆執行紀錄；清理前面的步驟不會碰它。 */
const messageStop = (id: string) => db.query(
  `INSERT INTO runs(id,task_id,version,model,deadline,workspace,completed_at,result)
   VALUES(gen_random_uuid(),$1,0,'test',now(),'test',now(),'{"candidate":{}}')`, [id]);

async function deletedRepoEvent(repo = "test/repo") {
  const payload = JSON.stringify({ action: "deleted", repository: { full_name: repo } });
  const response = await app.inject({
    method: "POST", url: "/webhooks/github", payload,
    headers: {
      "content-type": "application/json", "x-github-event": "repository",
      "x-github-delivery": "Deleted" + nextId(),
      "x-hub-signature-256": "sha256=" + createHmac("sha256", "Example321").update(payload).digest("hex"),
    },
  });
  expect(response.statusCode).toBe(200);
  return response.statusCode;
}

it.each(["批次結束", "遺失"])(
  "兩群組的批次結束與儲存庫遺失交錯，%s先開始",
  async (first) => {
    const a = await ready("change", 0);
    await db.query(
      "INSERT INTO groups(id,name) VALUES('group-0','第二範例群組')",
    );
    await db.query(
      "INSERT INTO group_projects(group_id,project_id) VALUES('group-0',$1)",
      [projectId],
    );
    const b = await db.one<Task>(
      `INSERT INTO tasks(group_id,project_id,title,summary,status,dedupe_key)
    VALUES('group-0',$1,'第二範例任務','整理範例資料','awaiting_approval','Batch329') RETURNING *`,
      [projectId],
    );
    const end = () =>
      app
        .inject({
          method: "POST",
          url: "/api/tasks/batch-end",
          headers,
          payload: {
            tasks: [b, a].map(({ id, status, version }) => ({
              id,
              status,
              version,
            })),
            end_reason: "duplicate",
            notify: false,
          },
        })
        .then((r) => {
          expect(r.statusCode).toBe(200);
          return r.json();
        });
    const pair =
      first === "批次結束"
        ? ([end, deletedRepoEvent] as const)
        : ([deletedRepoEvent, end] as const);
    expect(
      await db.query(
        "SELECT id FROM groups WHERE id IN ('group-a','group-0') ORDER BY ctid",
      ),
    ).toEqual([{ id: "group-a" }, { id: "group-0" }]);
    const result = await queuedOperations(
      groupGate,
      "group-a",
      pair,
      async () => {
        expect(
          await db.query(
            "SELECT id FROM groups WHERE id='group-0' FOR UPDATE SKIP LOCKED",
          ),
        ).toEqual([]);
      },
      true,
    );
    expect(result[first === "批次結束" ? 0 : 1]).toEqual(
      first === "批次結束"
        ? { ended: 2, skipped: 0 }
        : { ended: 0, skipped: 2 },
    );
    for (const old of [a, b]) {
      const saved = (await detail(old.id)).task;
      expect(saved.status).toBe(
        first === "批次結束" ? "rejected" : "awaiting_approval",
      );
      expect(saved.approved_version).toBeNull();
      expect(
        await db.query(
          "SELECT id FROM audit WHERE task_id=$1 AND kind='reject'",
          [old.id],
        ),
      ).toHaveLength(first === "批次結束" ? 1 : 0);
    }
    expect(
      await db.query(
        "SELECT id FROM projects WHERE id=$1 AND repo_missing_at IS NOT NULL AND NOT enabled",
        [projectId],
      ),
    ).toHaveLength(1);
    expect(
      await db.query("SELECT id FROM notifications WHERE kind='repo_missing'"),
    ).toHaveLength(1);
  },
);

describe("專案資訊和同群組任務同時更新", () => {
  const cases = (["解除綁定", "撤回"] as const).flatMap((change) =>
    (["設定", "群組"] as const).map((first) => ({ change, first })),
  );
  it.each(cases)(
    "$change遇到儲存專案資訊，$first先開始，兩筆任務都需重新確認",
    async ({ change, first }) => {
      if (change === "撤回") await start("discord");
      const task = await ready("change", 0);
      const twin = await db.one<Task>(
        `INSERT INTO tasks(project_id,group_id,title,summary,source_ids,status,mode,dedupe_key)
      SELECT project_id,group_id,'範例第二題',summary,source_ids,status,mode,'Twin329' FROM tasks WHERE id=$1 RETURNING *`,
        [task.id],
      );
      const p = await db.one<{ config_version: number }>(
        "SELECT config_version FROM projects WHERE id=$1",
        [projectId],
      );
      const source = task.source_ids[0];
      const save = () =>
        app
          .inject({
            method: "PUT",
            url: `/api/projects/${projectId}/context`,
            headers,
            payload: {
              configVersion: p.config_version,
              context: { ...emptyContext, notes: "範例盤點說明" },
            },
          })
          .then((r) => expect(r.statusCode).toBe(200));
      const update = async () => {
        if (change === "撤回")
          await ingestDiscord(db, {
            type: "delete",
            id: source.replace(/^discord:/, ""),
            channel,
          });
        else
          expect(
            (
              await app.inject({
                method: "PUT",
                url: `/api/groups/${group}`,
                headers,
                payload: { name: "範例群組", project_ids: [], enabled: false },
              })
            ).statusCode,
          ).toBe(200);
      };
      const pair =
        first === "設定"
          ? ([save, update] as const)
          : ([update, save] as const);
      await queuedAt(groupGate, group, pair[0], pair[1]);
      expect(
        await db.one(
          "SELECT project_context->>'notes' AS notes,config_version FROM projects WHERE id=$1",
          [projectId],
        ),
      ).toEqual({
        notes: "範例盤點說明",
        config_version: p.config_version + 1,
      });
      for (const prior of [task, twin]) {
        const after = (await detail(prior.id)).task;
        expect(after).toMatchObject({
          status: "awaiting_approval",
          approved_version: null,
          source_ids: [source],
          project_id: change === "撤回" ? projectId : null,
          version:
            prior.version + (change === "解除綁定" && first === "群組" ? 1 : 2),
        });
        if (change === "撤回") {
          expect(
            await db.query(
              "SELECT id FROM notifications WHERE task_id=$1 AND kind='unsend'",
              [prior.id],
            ),
          ).toHaveLength(1);
          expect(
            await db.query(
              "SELECT id FROM audit WHERE task_id=$1 AND kind='unsend'",
              [prior.id],
            ),
          ).toHaveLength(1);
        }
      }
      if (change === "撤回")
        expect(
          await db.one("SELECT revoked,text FROM messages WHERE id=$1", [
            source,
          ]),
        ).toEqual({ revoked: true, text: null });
      else
        expect(
          await db.query("SELECT 1 FROM group_projects WHERE group_id=$1", [
            group,
          ]),
        ).toEqual([]);
    },
  );
});

describe("背景索引與同群組操作", () => {
  const index = () =>
    new Retrieval(db, {
      embed: async (texts) => texts.map(() => Array<number>(1024).fill(1)),
    }).indexBatch();
  async function startIndex() {
    await db.query(
      "UPDATE settings SET value=jsonb_set(value,'{rag_enabled}','true')",
    );
    await requestBackfill(db);
  }
  it.each(["追問", "撤回", "遺失"])(
    "兩個共用群組的專案同時遺失，六個入口由%s先開始",
    async (first) => {
      await start("discord");
      const parent = await answeredParent();
      const task = await ready("change", 0);
      const second = await db.one<{ id: string }>(
        "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('範例乙','example/second',true,now()) RETURNING id",
      );
      await db.query(
        "INSERT INTO group_projects(group_id,project_id) VALUES($1,$2),('group-a',$2)",
        [group, second.id],
      );
      const source = task.source_ids[0];
      await startIndex();
      const follow = () =>
        post(parent, "followup", { text: "範例追問" }).then(
          (r) => r.statusCode,
        );
      const loss = () => deletedRepoEvent();
      const withdraw = () =>
        ingestDiscord(db, {
          type: "delete",
          id: source.replace(/^discord:/, ""),
          channel,
        });
      const lead =
        first === "追問"
          ? ([follow, withdraw, loss] as const)
          : first === "撤回"
            ? ([withdraw, follow, loss] as const)
            : ([loss, withdraw, follow] as const);
      const results = await queuedOperations(groupGate, group, [
        ...lead,
        () => deletedRepoEvent("example/second"),
        () => send({ text: "範例成員補充" }),
        index,
      ]);
      const followStatus = results[lead.indexOf(follow)];
      const children = await db.query(
        "SELECT summary,approved_version,status FROM tasks WHERE parent_id=$1",
        [parent.id],
      );
      if (followStatus === 409) {
        expect(first).toBe("遺失");
        expect(children).toEqual([]);
      } else {
        expect(followStatus).toBe(200);
        expect(children).toEqual([
          {
            summary: "範例追問",
            approved_version: null,
            status: "awaiting_approval",
          },
        ]);
      }
      expect(
        await db.query(
          "SELECT id FROM projects WHERE repo_missing_at IS NOT NULL AND NOT enabled",
        ),
      ).toHaveLength(2);
      expect(await db.query("SELECT project_id FROM group_projects")).toEqual(
        [],
      );
      expect(
        await db.one("SELECT revoked,text FROM messages WHERE id=$1", [source]),
      ).toEqual({ revoked: true, text: null });
      expect(
        await db.query("SELECT id FROM messages WHERE text='範例成員補充'"),
      ).toHaveLength(1);
      expect(
        await db.query("SELECT id FROM tasks WHERE status='queued'"),
      ).toEqual([]);
      expect(
        await db.query(
          "SELECT id FROM notifications WHERE kind='repo_missing'",
        ),
      ).toHaveLength(2);
      expect(
        await db.query(
          "SELECT id FROM audit WHERE task_id=$1 AND kind='unsend'",
          [task.id],
        ),
      ).toHaveLength(1);
      await index();
      expect(await index()).toBe(0);
    },
  );
  const cases = (["Discord 刪除", "儲存庫遺失", "改接"] as const).flatMap(
    (change) =>
      (["索引", "成員操作"] as const).map((first) => ({ change, first })),
  );
  it.each(cases)(
    "任務及跨群組訊息索引遇到$change，$first先開始，工作最後都能完成",
    async ({ change, first }) => {
      await send({ text: "另一群組的範例報表" });
      await start("discord");
      const parent = change === "改接" ? await answeredParent() : undefined;
      const task = await ready("query", 0);
      const id = task.source_ids[0];
      await startIndex();
      const operate = async () => {
        if (change === "儲存庫遺失") {
          await deletedRepoEvent();
          return;
        }
        if (change === "改接") {
          expect(
            (await post(task, "relink", { parent_id: parent!.id })).statusCode,
          ).toBe(200);
          return;
        }
        await ingestDiscord(db, {
          type: "delete",
          id: id.replace(/^discord:/, ""),
          channel,
        });
      };
      const pair =
        first === "索引"
          ? ([index, operate] as const)
          : ([operate, index] as const);
      await queuedAt(groupGate, group, pair[0], pair[1]);
      await index();
      expect(await index()).toBe(0);
      const saved = (await detail(task.id)).task;
      if (change === "儲存庫遺失") {
        expect(saved).toMatchObject({
          status: "awaiting_approval",
          project_id: null,
          approved_version: null,
        });
        expect(
          await db.query(
            "SELECT id FROM notifications WHERE kind='repo_missing'",
          ),
        ).toHaveLength(1);
        expect(
          await db.query(
            "SELECT id FROM projects WHERE repo_missing_at IS NOT NULL",
          ),
        ).toEqual([{ id: projectId }]);
      } else if (change === "改接") {
        expect(saved).toMatchObject({
          parent_id: parent!.id,
          version: task.version + 1,
        });
        expect(
          await db.query(
            "SELECT id FROM audit WHERE task_id=$1 AND kind='relinked'",
            [task.id],
          ),
        ).toHaveLength(1);
      } else {
        expect(
          await db.one("SELECT revoked,text FROM messages WHERE id=$1", [id]),
        ).toEqual({ revoked: true, text: null });
        expect(saved.approved_version).toBeNull();
        expect(
          await db.query(
            "SELECT id FROM embeddings WHERE kind='message' AND ref_id=$1",
            [id],
          ),
        ).toEqual([]);
        expect(
          await db.query(
            "SELECT id FROM audit WHERE task_id=$1 AND kind='unsend'",
            [task.id],
          ),
        ).toHaveLength(1);
      }
      expect(
        await db.query(
          "SELECT group_id,project_id FROM embeddings WHERE kind='task' AND ref_id=$1",
          [task.id],
        ),
      ).toEqual([{ group_id: group, project_id: saved.project_id }]);
      expect(
        await db.query(
          "SELECT group_id FROM embeddings WHERE kind='message' AND group_id='group-a'",
        ),
      ).toHaveLength(1);
    },
  );
});

it("LINE 引用回答在提交前失敗，重送相同事件只記錄一次回答", async () => {
  const task = await waitingQuery("可用", 0);
  const answer = answering(task)["LINE 引用回答"];
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, "transaction").mockImplementationOnce(work => transaction(async c => {
    await work(c);
    throw new Error("虛構的資料庫交易失敗");
  }));
  await expect(answer()).rejects.toThrow(/500/);
  expect(await db.query("SELECT id FROM messages WHERE text='六月'")).toHaveLength(0);
  await answer();
  await answer();
  expect((await detail(task.id)).task).toMatchObject({ version: task.version + 1, question: null, summary: expect.stringContaining("回答：六月") });
  expect(await db.query("SELECT id FROM messages WHERE text='六月'")).toHaveLength(1);
  expect(await db.query("SELECT id FROM audit WHERE task_id=$1 AND kind='question_answered'", [task.id])).toHaveLength(1);
});

it("Discord 收訊交易回滾後，後續事件與重新連線都沒有補收先前的引用回答", async () => {
  await start("discord");
  const task = await waitingQuery("可用", 0);
  let callbacks!: Parameters<DiscordGateway["start"]>[1];
  const service = startDiscord(db, "Example321", () => ({
    start: (_token, handlers) => { callbacks = handlers; }, stop: async () => {},
  }));
  try {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(work => transaction(async c => {
      await work(c);
      throw new Error("虛構的資料庫交易失敗");
    }));
    const event = { type: "create" as const, id: nextId(), channel, botId, name: "範例頻道",
      author: { id: "100000000000000003", name: "小林" }, images: [], text: "六月", quotedId: questionMessage };
    await callbacks.event(event);
    await callbacks.health("disconnected");
    await callbacks.health("connected");
    await callbacks.event({ ...event, id: nextId(), text: "另一則訊息", quotedId: undefined });
    expect(warn).toHaveBeenCalledWith("無法保存 Discord 訊息，請確認資料庫連線。");
    expect(await db.query("SELECT text FROM messages WHERE text IN ('六月','另一則訊息')")).toEqual([{ text: "另一則訊息" }]);
    expect((await detail(task.id)).task.question).toEqual(task.question);
    await callbacks.event(event);
    await callbacks.event(event);
    expect((await detail(task.id)).task).toMatchObject({ version: task.version + 1, question: null });
    expect(await db.query("SELECT id FROM audit WHERE task_id=$1 AND kind='question_answered'", [task.id])).toHaveLength(1);
  } finally {
    await service.stop();
  }
});

it("LINE 撤回在提交前失敗，重送相同事件仍能清除來源且只通知一次", async () => {
  const task = await ready("change", 0);
  await must(task.id, "approve");
  const id = task.source_ids[0];
  const withdraw = () => webhook({ type: "unsend", webhookEventId: "Withdraw322", unsend: { messageId: id } });
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, "transaction").mockImplementationOnce(work => transaction(async c => {
    await work(c);
    throw new Error("虛構的交易中斷");
  }));
  await expect(withdraw()).rejects.toThrow(/500/);
  expect(await db.one("SELECT revoked FROM messages WHERE id=$1", [id])).toEqual({ revoked: false });
  expect((await detail(task.id)).task).toMatchObject({ status: "queued", approved_version: task.version });
  await withdraw();
  await withdraw();
  expect(await db.one("SELECT revoked,text FROM messages WHERE id=$1", [id])).toEqual({ revoked: true, text: null });
  expect((await detail(task.id)).task).toMatchObject({ status: "awaiting_approval", approved_version: null, version: task.version + 1 });
  for (const table of ["audit", "notifications"])
    expect(await db.query(`SELECT id FROM ${table} WHERE task_id=$1 AND kind='unsend'`, [task.id])).toHaveLength(1);
});

it("兩個成員同時核准同一版本，只有一筆核准與稽核", async () => {
  const task = await ready("change", 0);
  const body = { ...await actionBody(task.id), action: "approve" };
  const approve = () => post(task, "actions", body).then(r => r.statusCode);
  const results = await queuedAt("SELECT pg_backend_pid() AS pid FROM tasks WHERE id=$1 FOR UPDATE", task.id, approve, approve);
  expect(results.toSorted()).toEqual([200, 409]);
  expect(await db.query("SELECT id FROM audit WHERE task_id=$1 AND kind='approve'", [task.id])).toHaveLength(1);
  expect(await approvals(task.id)).toMatchObject([{ status: "queued", approved_version: task.version, confirmed: 1 }]);
});

describe.each(["鎖順序", "操作結果"])("%s：儲存庫遺失與成員操作的先後順序", kind => {
  const ways = ["核准", "採用", "重試", "LINE 引用回答", "LINE 按鈕", "Discord 引用回答", "Discord 按鈕", "判讀建立", "判讀併入"] as const;
  it.each(ways.flatMap(way => [true, false].map(missingFirst => ({ way, missingFirst }))))(
    "$way，儲存庫遺失先開始 $missingFirst", async ({ way, missingFirst }) => {
      await start(way.startsWith("Discord") ? "discord" : "line");
      const isAnswer = way.startsWith("LINE") || way.startsWith("Discord");
      const task = isAnswer ? await waitingQuery("可用", 0) : await ready("change", 0);
      if (way === "採用") await db.query("UPDATE tasks SET suggestions=$2 WHERE id=$1",
        [task.id, JSON.stringify([{ label: "第一案", summary: "調整欄寬", acceptance: ["可讀取"] }])]);
      if (way === "重試") {
        await must(task.id, "approve");
        await db.query("UPDATE tasks SET status='failed' WHERE id=$1", [task.id]);
      }
      const body = await actionBody(task.id);
      const replies: string[] = [];
      const answers = answering(task, replies);
      const decide = () => triage(fresh => [explicitQuery(fresh, { relatedTaskId: way === "判讀併入" ? task.id : null })])
        .then(() => 200, error => {
          if (error instanceof AppError && error.statusCode === 409) return 409;
          throw error;
        });
      const isTriage = way.startsWith("判讀");
      if (isTriage) await send({ text: "測試專案：請補上範例寬度" });
      const operate = {
        ...answers, "判讀建立": decide, "判讀併入": decide,
        "核准": () => post(task, "actions", { ...body, action: "approve" }).then(r => r.statusCode),
        "採用": () => post(task, "actions", { ...body, action: "adopt", index: 0 }).then(r => r.statusCode),
        "重試": () => post(task, "actions", { ...body, action: "retry" }).then(r => r.statusCode),
      }[way];
      const pair = missingFirst ? [deletedRepoEvent, operate] as const : [operate, deletedRepoEvent] as const;
      const results = await queuedAt(groupGate, group, pair[0], pair[1], kind === "鎖順序"
        ? () => db.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE NOWAIT", [projectId]) : undefined);
      if (kind === "鎖順序") return;
      if (!isAnswer) expect(results[missingFirst ? 1 : 0]).toBe(missingFirst ? 409 : 200);
      const saved = (await detail(task.id)).task;
      expect(saved).toMatchObject({ project_id: null, status: "awaiting_approval", approved_version: null });
      const revised = !missingFirst && (isAnswer || way === "採用" || way === "判讀併入");
      expect(saved.version).toBe(task.version + 2 + Number(revised));
      expect(saved.source_ids).toEqual(expect.arrayContaining(task.source_ids));
      expect(await approvals(task.id)).toEqual(held);
      expect(await db.query("SELECT id FROM audit WHERE kind='repo_missing' AND task_id IS NULL")).toHaveLength(1);
      expect(await db.query("SELECT id FROM notifications WHERE kind='repo_missing'")).toHaveLength(1);
      if (isAnswer) {
        await operate();
        expect(await db.query("SELECT id FROM audit WHERE kind='question_answered' AND task_id=$1", [task.id])).toHaveLength(missingFirst ? 0 : 1);
        expect(saved.question).toEqual(missingFirst ? task.question : null);
        if (!missingFirst) expect(saved.summary).toContain("回答：六月");
        if (way.endsWith("引用回答")) {
          const messages = await db.query("SELECT id,text,processed FROM messages WHERE text='六月'");
          expect(messages).toMatchObject([{ processed: !missingFirst }]);
          expect(saved.source_ids.includes(String(messages[0].id))).toBe(!missingFirst);
        }
        if (way === "Discord 按鈕") expect(replies[0]).toBe(missingFirst ? staleAnswerAck : answerAck);
      }
      if (isTriage) {
        expect(await db.query("SELECT processed FROM messages WHERE text='測試專案：請補上範例寬度'")).toEqual([{ processed: !missingFirst }]);
        expect(await db.query("SELECT id FROM tasks")).toHaveLength(way === "判讀建立" && !missingFirst ? 2 : 1);
      }
      expect(await db.query("SELECT id FROM tasks WHERE status='queued'")).toEqual([]);
    });
});

describe.each(["鎖順序", "操作結果"])("%s：追問與追加修改遇到來源撤回或編輯", suite => {
  const changes = ["LINE 撤回", "Discord 刪除", "Discord 編輯"] as const;
  it.each(changes.flatMap(change => ["追問", "追加修改"].flatMap(way =>
    [true, false].map(followFirst => ({ change, way, followFirst })))))(
    "$way、$change，追問或追加先開始 $followFirst", async ({ change, way, followFirst }) => {
      await start(change === "LINE 撤回" ? "line" : "discord");
      const parent = await ready(way === "追問" ? "query" : "change", 0);
      await db.query("UPDATE tasks SET status=$2,answer=$3 WHERE id=$1",
        [parent.id, way === "追問" ? "answered" : "ready", way === "追問" ? "原回答" : null]);
      const id = parent.source_ids[0].replace(/^discord:/, "");
      const revoke = {
        "LINE 撤回": () => webhook({ type: "unsend", webhookEventId: "withdraw321", unsend: { messageId: id } }),
        "Discord 刪除": () => ingestDiscord(db, { type: "delete", id, channel }),
        "Discord 編輯": () => ingestDiscord(db, { type: "update", id, channel, botId, text: "修正後的範例文字", editedAt: "2026-12-01T01:00:00Z" }),
      }[change];
      const follow = () => post(parent, "followup", { text: "補充範例內容" }).then(r => r.statusCode);
      const pair = followFirst ? [follow, revoke] as const : [revoke, follow] as const;
      const results = await queuedAt(groupGate, group, pair[0], pair[1], suite === "鎖順序"
        ? () => db.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE NOWAIT", [parent.id]) : undefined);
      if (suite === "鎖順序") return;
      expect(results[followFirst ? 0 : 1]).toBe(200);
      await revoke();
      const edited = change === "Discord 編輯";
      expect(await db.query("SELECT revoked,text FROM messages WHERE id=$1", [parent.source_ids[0]])).toEqual([
        { revoked: !edited, text: edited ? "修正後的範例文字" : null },
      ]);
      const kind = edited ? "message_edit" : "unsend";
      for (const table of ["audit", "notifications"])
        expect(await db.query(`SELECT id FROM ${table} WHERE task_id=$1 AND kind=$2`, [parent.id, kind])).toHaveLength(1);
      const query = way === "追問";
      const children = await db.query("SELECT id,summary,source_ids,version,approved_version,status,task_project_confirmed(id) AS confirmed FROM tasks WHERE parent_id=$1", [parent.id]);
      expect(children).toEqual([{ id: expect.any(String), summary: "補充範例內容", source_ids: [], version: 1,
        status: query ? "queued" : "awaiting_approval", approved_version: query ? 1 : null, confirmed: query }]);
      expect(await db.query("SELECT id FROM audit WHERE kind='followup' AND task_id=$1", [children[0].id])).toHaveLength(1);
      expect((await detail(parent.id)).task).toMatchObject({ version: parent.version, answer: query ? "原回答" : null });
    });
});

it("改接到另一個專案時，先到的儲存庫遺失使改接回到版本確認", async () => {
  const parent = await answeredParent();
  const other = await db.one<{ id: string }>(
    "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('另一個範例','example/other',true,now()) RETURNING id");
  await db.query("INSERT INTO group_projects(group_id,project_id) VALUES($1,$2)", [group, other.id]);
  const task = await ready("query", 0);
  await db.query("UPDATE tasks SET project_id=$2 WHERE id=$1", [task.id, other.id]);
  const missing = () => db.transaction(c => markRepoMissing(c, "test/repo", "missing"));
  const relink = () => post(task, "relink", { parent_id: parent.id }).then(r => r.statusCode);
  const results = await queuedAt(groupGate, group, missing, relink);
  expect(results[1]).toBe(409);
  expect((await detail(task.id)).task).toMatchObject({ parent_id: null, project_id: other.id, approved_version: null });
  expect(await db.query("SELECT id FROM audit WHERE kind='relinked' AND task_id=$1", [task.id])).toHaveLength(0);
});

it("盤點群組後才新增的綁定，會重新檢查看不到的儲存庫", async () => {
  await db.query("INSERT INTO groups(id,name) VALUES('group-new','範例新群組')");
  const missing = () => db.transaction(c => markRepoMissing(c, "test/repo", "missing"));
  const bind = () => app.inject({
    method: "PUT", url: "/api/groups/group-new", headers,
    payload: { name: "範例新群組", project_ids: [projectId], enabled: true },
  }).then(r => r.statusCode);
  const results = await queuedAt("SELECT pg_backend_pid() AS pid FROM projects WHERE id=$1 FOR UPDATE", projectId, missing, bind);
  expect(results[1]).toBe(409);
  expect(await db.query("SELECT project_id FROM group_projects WHERE group_id='group-new'")).toEqual([]);
  expect(await db.query("SELECT id FROM audit WHERE kind='group_settings'")).toHaveLength(0);
});

it("同時儲存舊的專案啟用選項，不能重新啟用已遺失的儲存庫", async () => {
  const original = await db.one("SELECT * FROM projects WHERE id=$1", [projectId]);
  const missing = () => db.transaction(c => markRepoMissing(c, "test/repo", "missing"));
  const save = () => app.inject({ method: "PUT", url: `/api/projects/${projectId}`, headers,
    payload: { ...original, name: "範例新名稱" } }).then(r => r.statusCode);
  const results = await queuedAt("SELECT pg_backend_pid() AS pid FROM projects WHERE id=$1 FOR UPDATE", projectId, missing, save);
  expect(results[1]).toBe(409);
  expect(await db.one("SELECT enabled,validated_at FROM projects WHERE id=$1", [projectId]))
    .toEqual({ enabled: false, validated_at: null });
});

it("綁定並指定先等綁定表，同版本只會一次更改群組並保留人工核准", async () => {
  const task = await ready("change", 0);
  const other = await db.one<{ id: string; config_version: number }>(
    "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('範例乙','example/binding',true,now()) RETURNING id,config_version");
  await db.query("UPDATE tasks SET project_id=NULL,project_routing=$2 WHERE id=$1", [task.id,
    JSON.stringify({ unboundSuggestions: [{ projectId: other.id, configVersion: other.config_version }] })]);
  const bind = () => post(task, "actions", { action: "bind_assign", project_id: other.id }).then(r => r.statusCode);
  const results = await withTransactionOrder(() =>
    queuedAt("LOCK TABLE group_projects IN SHARE MODE", null, bind, bind,
      () => db.query("SELECT id FROM groups WHERE id=$1 FOR UPDATE NOWAIT", [group])),
    /LOCK TABLE group_projects IN ROW EXCLUSIVE MODE/i, /FROM groups g .*FOR UPDATE OF g/i, /FROM tasks WHERE id=\$1 FOR UPDATE/i);
  // 兩個綁定寫入者的表鎖相容，放行後由先取得群組列的請求完成指定。
  expect(results.toSorted()).toEqual([200, 409]);
  expect(await db.query("SELECT group_id FROM group_projects WHERE project_id=$1", [other.id])).toEqual([{ group_id: group }]);
  expect((await detail(task.id)).task).toMatchObject({ project_id: other.id, approved_version: null, status: "awaiting_approval" });
  expect(await db.query("SELECT id FROM audit WHERE task_id=$1 AND kind='bind_assign'", [task.id])).toHaveLength(1);
});

it.each(["變更環境", "刪除專案"])("專案設定的%s先等群組，才更新專案與任務", async way => {
  if (way === "刪除專案") await db.transaction(c => markRepoMissing(c, "test/repo", "missing"));
  const project = await db.one("SELECT * FROM projects WHERE id=$1", [projectId]);
  const update = () => app.inject(way === "變更環境"
    ? { method: "PUT", url: `/api/projects/${projectId}`, headers, payload: { ...project, enabled: false, base_branch: "example" } }
    : { method: "DELETE", url: `/api/projects/${projectId}`, headers }).then(r => r.statusCode);
  const results = await queuedAt(groupGate, group, update, update,
    () => db.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE NOWAIT", [projectId]));
  expect(results.toSorted()).toEqual([200, way === "變更環境" ? 409 : 404]);
  if (way === "變更環境") {
    expect(await db.one("SELECT enabled,validated_at,base_branch FROM projects WHERE id=$1", [projectId]))
      .toEqual({ enabled: false, validated_at: null, base_branch: "example" });
  } else {
    expect(await db.query("SELECT id FROM projects WHERE id=$1", [projectId])).toHaveLength(0);
    expect(await db.query("SELECT id FROM audit WHERE kind='project_deleted'")).toHaveLength(1);
  }
});

it("兩個群組的任務在同一筆交易停下，接回時每筆都要重新核准", async () => {
  await db.query("INSERT INTO groups(id,name,enabled) VALUES('group-b','範例乙群組',true)");
  await db.query("INSERT INTO group_projects(group_id,project_id) VALUES('group-b',$1)", [projectId]);
  for (const groupId of [group, "group-b"]) {
    await db.query(`INSERT INTO tasks(group_id,project_id,status,version,approved_version,title,summary,dedupe_key)
      SELECT $1,$2,'queued',1,1,'範例需求','範例內容',$1||n::text FROM generate_series(1,2) AS n`, [groupId, projectId]);
  }
  const rows = () => db.query("SELECT group_id,project_id,status,version,approved_version FROM tasks ORDER BY group_id,id");
  const before = await rows();
  await expect(db.transaction(async c => {
    await markRepoMissing(c, "test/repo", "access");
    throw new Error("虛構的交易中斷");
  })).rejects.toThrow("虛構的交易中斷");
  expect(await rows()).toEqual(before);
  expect(await db.query("SELECT id FROM notifications WHERE kind='repo_missing'")).toHaveLength(0);
  await db.transaction(c => markRepoMissing(c, "test/repo", "access"));
  expect(await rows()).toEqual(before.map(r => ({ ...r, project_id: null, status: "awaiting_approval", version: 3, approved_version: null })));
  await db.transaction(c => repoFound(c, projectId, { id: 17, full_name: "test/repo" }));
  expect(await rows()).toEqual(before.map(r => ({ ...r, status: "awaiting_approval", version: 5, approved_version: null })));
  expect(await db.query("SELECT id FROM notifications WHERE kind IN ('repo_found','repo_missing')")).toHaveLength(2);
});

it("同一事件移除兩個儲存庫，等第二個群組時尚未修改第一個專案", async () => {
  await db.query("INSERT INTO groups(id,name) VALUES('group-b','範例乙群組')");
  const other = await db.one<{ id: string }>(
    "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('範例乙','example/second',true,now()) RETURNING id");
  await db.query("INSERT INTO group_projects(group_id,project_id) VALUES('group-b',$1)", [other.id]);
  vi.spyOn(GitHub.prototype, "locateRepo").mockResolvedValue(null);
  const payload = JSON.stringify({ action: "removed", repositories_removed: [{ full_name: "test/repo" }, { full_name: "example/second" }] });
  const deliver = () => app.inject({ method: "POST", url: "/webhooks/github", payload, headers: {
    "content-type": "application/json", "x-github-event": "installation_repositories", "x-github-delivery": "Example321",
    "x-hub-signature-256": "sha256=" + createHmac("sha256", "Example321").update(payload).digest("hex"),
  } }).then(r => r.statusCode);
  const results = await queuedAt(groupGate, "group-b", deliver, deliver,
    () => db.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE NOWAIT", [projectId]));
  expect(results).toEqual([200, 200]);
  expect(await db.query("SELECT id FROM projects WHERE repo_missing_at IS NOT NULL")).toHaveLength(2);
  expect(await db.query("SELECT group_id FROM group_projects")).toHaveLength(0);
  expect(await db.query("SELECT id FROM notifications WHERE kind='repo_missing'")).toHaveLength(2);
});

it("接回時先鎖已暫時解除的群組，重複接回只恢復一次", async () => {
  await db.transaction(c => markRepoMissing(c, "test/repo", "missing"));
  const found = () => db.transaction(c => repoFound(c, projectId, { id: 17, full_name: "test/repo" }));
  await queuedAt(groupGate, group, found, found,
    () => db.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE NOWAIT", [projectId]));
  expect(await db.query("SELECT group_id FROM group_projects WHERE project_id=$1", [projectId])).toEqual([{ group_id: group }]);
  expect(await db.query("SELECT id FROM notifications WHERE kind='repo_found'")).toHaveLength(1);
});

it("執行中儲存庫遺失，版本失效後不能發布，接回後維持未指定且不會繼續舊執行", async () => {
  const task = await ready("change", 0);
  await must(task.id, "approve");
  const result = await run(task.id, { code: () => db.transaction(c => markRepoMissing(c, "test/repo", "access")) });
  expect(result).toMatchObject({ published: 0, status: "awaiting_approval" });
  expect((await detail(task.id)).task).toMatchObject({ approved_version: null, project_id: null });
  await db.transaction(c => repoFound(c, projectId, { id: 17, full_name: "test/repo" }));
  expect((await detail(task.id)).task).toMatchObject({ status: "awaiting_approval", approved_version: null, project_id: null });
  expect((await run(task.id)).code).toBe(0);
  expect(await db.query("SELECT id FROM runs WHERE task_id=$1 AND completed_at IS NULL", [task.id])).toEqual([]);
});

describe("鎖順序：真正的交易同時進行，不會互相卡死或遺失回答", () => {
  const ways = ["LINE 引用回答", "Discord 引用回答"] as const;
  const both = ways.flatMap((way) => (["回答先", "對方先"] as const).map((first) => [way, first] as const));
  async function racing(way: (typeof ways)[number]) {
    await start(way.startsWith("Discord") ? "discord" : "line");
    const task = await waitingQuery("可用");
    return { task, image: (await detail(task.id)).images[0].id };
  }
  async function answerSaved(id: string, version: number) {
    expect(await approvals(id)).toEqual(held);
    expect((await detail(id)).task).toMatchObject({
      version: version + 1, question: null, summary: expect.stringContaining("回答：六月") });
    expect(await db.query("SELECT id FROM messages WHERE text='六月'")).toHaveLength(1);
  }

  it.each(both)("%s與圖片下載（%s）", async (way, first) => {
    const { task, image } = await racing(way);
    await db.query("UPDATE messages SET image=NULL,image_mime=NULL,content_attempts=0 WHERE id=$1", [image]);
    const work = { answer: () => settle(memberAnswer(task, way)), download: () => settle(downloadPendingImages(db, line)) };
    const [a, b] = first === "回答先" ? (["answer", "download"] as const) : (["download", "answer"] as const);
    const results = await hold(stops[a], [], async (release) => {
      const one = work[a]();
      await reach(1);
      const two = work[b]();
      await reach(2, two);
      await release();
      return Promise.all([one, two]);
    });
    expect(results).toEqual(["完成", "完成"]);
    // 下載失敗只會寫入健康狀態，不會丟出錯誤，所以也要確認圖片真的存好。
    expect(await db.query("SELECT ok FROM service_health WHERE name='images' AND NOT ok")).toEqual([]);
    await answerSaved(task.id, task.version);
    expect((await detail(task.id)).imageBlockers).toEqual([]);
    await must(task.id, "approve");
  });

  it.each(both)("%s與到期清理（%s）", async (way, first) => {
    const { task, image } = await racing(way);
    await expire();
    await messageStop(task.id);
    const work = { answer: () => settle(memberAnswer(task, way)), message: () => settle(cleanup(db)) };
    const [a, b] = first === "回答先" ? (["answer", "message"] as const) : (["message", "answer"] as const);
    const results = await hold(stops[a], [], async (release) => {
      const one = work[a]();
      await reach(1);
      const two = work[b]();
      await reach(2, two);
      await release();
      return Promise.all([one, two]);
    });
    expect(results).toEqual(["完成", "完成"]);
    await answerSaved(task.id, task.version);
    expect(await db.query("SELECT image FROM messages WHERE id=$1", [image])).toEqual([{ image: null }]);
  });

  it.each(["核准", "重試", "改接", "看板回答"] as const)("%s與清理多張圖片：鎖定順序相反也不會卡死", async (way) => {
    const parent = way === "改接" ? await answeredParent() : null;
    for (const id of ["image-c", "image-b", "image-a"])
      await webhook({ type: "message", message: { id, type: "image" } });
    const task = way === "看板回答" ? await waitingQuery("可用", 0) : await ready("query", 0);
    expect((await detail(task.id)).images.map((i) => i.id)).toEqual(["image-a", "image-b", "image-c"]);
    if (way === "重試") {
      await must(task.id, "approve");
      await db.query("UPDATE tasks SET status='failed' WHERE id=$1", [task.id]);
    }
    await expire();
    // 清理依資料列的實體順序加鎖。先壓實資料表再依序改寫，並確認和識別碼順序相反，避免測試失去作用。
    await db.query("VACUUM FULL messages");
    for (const id of ["image-c", "image-b", "image-a"])
      await db.query("UPDATE messages SET processed=processed WHERE id=$1", [id]);
    expect((await db.query("SELECT id FROM messages WHERE type='image' ORDER BY ctid")).map((r) => r.id))
      .toEqual(["image-c", "image-b", "image-a"]);
    const request = {
      "核准": () => act(task.id, "approve"), "重試": () => act(task.id, "retry"),
      "改接": () => post(task, "relink", { parent_id: parent!.id }),
      "看板回答": () => post(task, "answer", { text: "六月" }),
    }[way];
    let response: Awaited<ReturnType<typeof request>> | undefined;
    const results = await hold("SELECT id FROM messages WHERE id='image-b' FOR UPDATE", [], async (release) => {
      const clean = settle(cleanup(db));
      await reach(1);
      const action = settle(request().then((r) => (response = r)));
      await reach(2, action);
      await release();
      return Promise.all([clean, action]);
    });
    expect(results).toEqual(["完成", "完成"]);
    const human = way === "核准" || way === "重試";
    expect(response!.statusCode).toBe(human ? 409 : 200);
    if (human) expect(response!.json().error).toBe(expiredReason.replace("有 1 張", "有 3 張"));
    expect((await detail(task.id)).task.status).toBe(way === "重試" ? "failed" : "awaiting_approval");
  });

  it("Discord 引用回答自己附上圖片與文件：只有文字成為來源，照常排程", async () => {
    await start("discord");
    const task = await waitingQuery("可用");
    const id = nextId();
    await ingestDiscord(db, { type: "create", id, channel, botId, author: { id: "100000000000000003", name: "小林" },
      name: "範例伺服器／#需求", text: "六月", quotedId: questionMessage,
      images: [`https://cdn.discordapp.com/attachments/${channel}/${nextId()}/extra.png`],
      documents: [{ url: `https://cdn.discordapp.com/attachments/${channel}/${nextId()}/spec.txt`, name: "範例.txt", size: 12 }] });
    expect(await db.query("SELECT type FROM messages WHERE discord_message_id=$1 ORDER BY type", [discordId(id)]))
      .toEqual([{ type: "document" }, { type: "image" }, { type: "text" }]);
    expect((await detail(task.id)).task.source_ids).toEqual([...task.source_ids, discordId(id)]);
    expect(await approvals(task.id)).toMatchObject([{ confirmed: 1, status: "queued" }]);
  });

  it.each(["改接", "看板回答"] as const)("%s與儲存庫遺失同時進行：後到的請求看到版本已更新", async (way) => {
    const parent = way === "改接" ? await answeredParent() : null;
    const task = way === "看板回答" ? await waitingQuery("可用") : await ready("query");
    let response: Awaited<ReturnType<typeof post>> | undefined;
    const results = await hold(stops.commit, [], async (release) => {
      const missing = settle(db.transaction((c) => markRepoMissing(c, "test/repo", "deleted")));
      await reach(1);
      const action = settle((way === "改接" ? post(task, "relink", { parent_id: parent!.id })
        : post(task, "answer", { text: "六月" })).then((r) => (response = r)));
      await reach(2, action);
      await release();
      return Promise.all([missing, action]);
    });
    expect(results).toEqual(["完成", "完成"]);
    expect(response!.statusCode).toBe(409);
    expect((await detail(task.id)).task).toMatchObject({ status: "awaiting_approval", approved_version: null, project_id: null });
  });
});

describe("撤回與編輯不能穿過檢查和狀態變更", () => {
  const actions = ["核准", "重試", "看板回答", "改接"] as const;
  async function prepared(way: (typeof actions)[number]) {
    const parent = way === "改接" ? await answeredParent() : null;
    const task = way === "看板回答" ? await waitingQuery("可用") : await ready("query");
    if (way === "重試") {
      await must(task.id, "approve");
      await db.query("UPDATE tasks SET status='failed' WHERE id=$1", [task.id]);
    }
    const image = (await detail(task.id)).images[0].id;
    // 先讀好目前版本；之後送出的請求才會真的和撤回競爭。
    const body = await actionBody(task.id);
    const request = {
      "核准": () => post(task, "actions", { ...body, action: "approve" }),
      "重試": () => post(task, "actions", { ...body, action: "retry" }),
      "看板回答": () => post(task, "answer", { text: "六月" }),
      "改接": () => post(task, "relink", { parent_id: parent!.id }),
    }[way];
    return { task, image, request };
  }
  const message = (image: string) => image.replace(/^discord:|:image:.*$/g, "");
  const revokes = {
    "LINE 撤回": (image: string) => webhook({ type: "unsend", unsend: { messageId: image } }),
    "Discord 刪除": (image: string) => ingestDiscord(db, { type: "delete", id: message(image), channel }),
    "Discord 編輯": (image: string) => ingestDiscord(db, { type: "update", id: message(image), channel, botId,
      editedAt: "2026-12-01T01:00:00.000Z", images: [] }),
  };
  const changes = Object.keys(revokes) as (keyof typeof revokes)[];
  it.each(changes)("按鈕回答後原始圖片遇到 %s，已取得的核准失效", async (change) => {
    await start(change.startsWith("Discord") ? "discord" : "line");
    const task = await waitingQuery("可用");
    await memberAnswer(task, platform === "line" ? "LINE 按鈕" : "Discord 按鈕");
    expect((await detail(task.id)).task.status).toBe("queued");
    await revokes[change]((await detail(task.id)).images[0].id);
    await voided(task.id);
  });
  /** 最後一定回到待確認：沒有有效核准，也不會開始執行。 */
  async function voided(id: string) {
    expect(await approvals(id)).toMatchObject([{ confirmed: 0, status: "awaiting_approval", approved_version: null }]);
    expect((await detail(id)).imageBlockers).toMatchObject([{ kind: "invalid" }]);
    expect((await run(id)).status).toBe("awaiting_approval");
    expect(await db.query("SELECT id FROM runs WHERE task_id=$1 AND version>0", [id])).toEqual([]);
  }

  it.each(actions.flatMap((way) => changes.map((change) => [way, change] as const)))(
    "%s檢查後、提交前遇到 %s：撤回要等提交，再撤銷核准", async (way, change) => {
      await start(change.startsWith("Discord") ? "discord" : "line");
      const { task, image, request } = await prepared(way);
      const results = await hold(stops.commit, [], async (release) => {
        const action = settle(request());
        await reach(1);
        const revoke = settle(revokes[change](image));
        await reach(2);
        await release();
        return Promise.all([action, revoke]);
      });
      expect(results).toEqual(["完成", "完成"]);
      await voided(task.id);
    });

  it.each(actions.flatMap((way) => changes.map((change) => [way, change] as const)))(
    "%s時 %s 已寫入但還沒提交：最後仍不會留下核准", async (way, change) => {
      await start(change.startsWith("Discord") ? "discord" : "line");
      const { task, image, request } = await prepared(way);
      await messageStop(task.id);
      const results = await hold(stops.message, [], async (release) => {
        const revoke = settle(revokes[change](image));
        await reach(1);
        const action = settle(request());
        await reach(2, action);
        await release();
        return Promise.all([revoke, action]);
      });
      expect(results).toEqual(["完成", "完成"]);
      await voided(task.id);
    });

  it.each(changes.flatMap((change) => (["回答先", "對方先"] as const).map((first) => [change, first] as const)))(
    "成員引用回答與 %s（%s）：回答不會遺失，也不會留下核准", async (change, first) => {
      const way = change.startsWith("Discord") ? "Discord 引用回答" : "LINE 引用回答";
      await start(way.startsWith("Discord") ? "discord" : "line");
      const task = await waitingQuery("可用");
      const image = (await detail(task.id)).images[0].id;
      await messageStop(task.id);
      const answer = () => settle(memberAnswer(task, way));
      const revoke = () => settle(revokes[change](image));
      const [one, two] = first === "回答先" ? [answer, revoke] : [revoke, answer];
      const results = await hold(first === "回答先" ? stops.answer : stops.message, [], async (release) => {
        const a = one();
        await reach(1);
        const b = two();
        await reach(2);
        await release();
        return Promise.all([a, b]);
      });
      expect(results).toEqual(["完成", "完成"]);
      await voided(task.id);
      const { summary } = (await detail(task.id)).task;
      const saved = await db.one<{ processed: boolean }>("SELECT processed FROM messages WHERE text='六月'");
      // 撤回先完成時補問版本已過期，回答改當成補充訊息，留給下次判讀。
      expect([summary.includes("回答：六月"), saved.processed]).toEqual(first === "回答先" ? [true, true] : [false, false]);
    });
});

describe("派工前失敗的版本與通知", () => {
  it("同一版本恢復後再次失敗：群組每次各收到一則，重複派工不會重送", async () => {
    await db.query("UPDATE groups SET reply_mode='results'");
    const task = await ready();
    await must(task.id, "approve");
    const notices = async () => (await db.one<{ admin: number; chat: number }>(
      `SELECT count(*) FILTER (WHERE kind='failed')::int AS admin,count(*) FILTER (WHERE kind='group_failed')::int AS chat
       FROM notifications WHERE task_id=$1`, [task.id]));
    for (const times of [1, 2]) {
      await expire();
      expect((await run(task.id)).status).toBe("failed");
      const once = await stored();
      await run(task.id);
      expect(await stored()).toEqual(once);
      expect(await notices()).toEqual({ admin: times, chat: times });
      // 管理者通知沿用原本的規則：同一任務 30 分鐘內只送一次。
      await db.query("UPDATE notifications SET created_at=now()-interval '31 minutes'");
      await db.query("UPDATE messages SET received_at=now()");
      if (times === 1) await must(task.id, "retry");
    }
    expect((await detail(task.id)).task.version).toBe(task.version);
    await noRuns();
  });

  it("檢查後、標成失敗前已核准新版本：新版本留在佇列", async () => {
    const task = await ready();
    await must(task.id, "approve");
    await expire();
    await hold("UPDATE tasks SET version=version+1,approved_version=version+1 WHERE id=$1", [task.id], async (release) => {
      const work = run(task.id);
      await reach(1);
      await release();
      expect((await work).status).toBe("queued");
    });
    expect((await detail(task.id)).task).toMatchObject({ status: "queued", version: task.version + 1, last_error: null });
    expect(await db.query("SELECT id FROM notifications WHERE kind='failed'")).toEqual([]);
  });
});

describe("因圖片停止自動排程時的待確認通知", () => {
  const usual = "請到看板檢視需求、專案與分支後確認。";
  const notice = async (id: string) => (await db.query<{ text: string }>(
    "SELECT n.text FROM notifications n JOIN tasks t ON t.id=n.task_id WHERE t.id=$1 AND n.dedupe_key='approval:'||t.id||':'||t.version", [id]))[0].text;
  const received = () => db.query("SELECT text FROM notifications WHERE kind='group_received'");

  it("回答、改接與併入都附上相同的圖片原因與下一步", async () => {
    const waiting = await waitingQuery("沒有送出");
    const parent = await answeredParent();
    await post(waiting, "answer", { text: "六月" });
    expect(await notice(waiting.id)).toMatch(new RegExp(`\\n${unsentReason}$`));
    const answered = (await detail(waiting.id)).task;
    expect((await post(answered, "relink", { parent_id: parent.id })).json().status).toBe("awaiting_approval");
    expect(await notice(waiting.id)).toMatch(new RegExp(`\\n${unsentReason}$`));
    expect(await notice(waiting.id)).not.toContain(usual);
    await must(waiting.id, "reject", { end_reason: "unclear" });

    await send({ images: 6, text: "測試專案：請查六張附圖" });
    await triage((fresh) => [explicitQuery(fresh, askForImage)]);
    const merged = await latestTask();
    expect(await notice(merged.id)).toMatch(new RegExp(`\\n${usual}$`));
    await db.query("UPDATE groups SET reply_mode='all'");
    await send({ images: 1, text: "測試專案：補上第七張" });
    await triage((fresh) => [explicitQuery(fresh, { relatedTaskId: merged.id })]);
    expect(await notice(merged.id)).toContain(limitReason.slice(0, 10));
    expect(await notice(merged.id)).not.toContain(usual);
    expect((await received()).map((n) => n.text)).toEqual([
      expect.stringMatching(/這題用了 7 張圖片.*請先在看板結束這題（可請管理者協助），再重新送出/)]);
    expect((await received())[0].text).not.toContain("後開始處理");
  });

  it("本來就要人工確認的任務，通知不變", async () => {
    await db.query("UPDATE groups SET reply_mode='all'");
    const { task } = await shapeB("change");
    expect(await notice(task.id)).toMatch(new RegExp(`\\n${usual}$`));
    expect(await notice(task.id)).not.toContain("圖片");
    expect((await received()).map((n) => n.text)).toEqual([expect.stringMatching(/等管理者確認後開始處理。$/)]);
  });
});

describe("判讀或改派會鎖定多個專案，另一個群組同時解除綁定", () => {
  const small = "00000000-0000-4000-8000-00000000000a";
  const large = "ffffffff-ffff-4fff-bfff-fffffffffff0";
  /** 依指定順序新增專案列與兩個群組的綁定列。 */
  async function twoProjects(rows: readonly string[], bindings: readonly string[]) {
    await db.query("INSERT INTO groups(id,name,enabled) VALUES('group-b','範例乙群組',false)");
    for (const id of rows)
      await db.query(
        "INSERT INTO projects(id,name,repo,enabled,validated_at) VALUES($1,$2,$3,true,now())",
        id === small ? [id, "範例甲", "example/a"] : [id, "範例乙", "example/b"]);
    for (const name of ["group-a", "group-b"])
      for (const id of bindings) await db.query("INSERT INTO group_projects VALUES($1,$2)", [name, id]);
  }

  it.each([
    { label: "T1", rows: [large, small], bindings: [large, small], stop: small },
    { label: "T2", rows: [large, small], bindings: [small, large], stop: small },
    { label: "T3", rows: [small, large], bindings: [large, small], stop: large },
    { label: "T4", rows: [small, large], bindings: [small, large], stop: large },
  ])("$label：設定與判讀都完成，建立一個任務", async ({ rows, bindings, stop }) => {
    await twoProjects(rows, bindings);
    await send({ text: "請整理範例資料" });
    const errors = databaseErrors();
    const [saved] = await queuedOperations("SELECT id FROM projects WHERE id=$1 FOR UPDATE", stop, [
      () => app.inject({ method: "PUT", url: "/api/groups/group-b", headers,
        payload: { name: "範例乙群組", project_ids: [], enabled: false } }),
      () => triage((fresh) => [decision(ids(fresh), { taskType: "query" })]),
    ]);
    expect(errors).toEqual([]);
    expect(saved).toMatchObject({ statusCode: 200 });
    expect(await db.query("SELECT 1 FROM group_projects WHERE group_id='group-b'")).toEqual([]);
    expect(await db.query("SELECT id FROM tasks")).toHaveLength(1);
    expect(await db.query("SELECT processed FROM messages")).toEqual([{ processed: true }]);
  });

  it.each([
    { from: large, to: small, way: "單一專案" },
    { from: small, to: large, way: "單一專案" },
    { from: large, to: small, way: "加上參考專案" },
  ])("改派（$way，$from → $to）與設定都完成", async ({ from, to, way }) => {
    await twoProjects([large, small], [large, small]);
    const task = await db.one<Task>(
      `INSERT INTO tasks(group_id,project_id,title,summary,mode,status,dedupe_key)
       VALUES('group-a',$1,'範例任務','整理範例資料','query','awaiting_approval','Assign329') RETURNING *`, [from]);
    const body = { ...await actionBody(task.id), action: "assign", project_id: to,
      ...(way === "單一專案" ? {} : { related_project_ids: [from] }) };
    const errors = databaseErrors();
    const results = await queuedOperations("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", task.id, [
      () => app.inject({ method: "POST", url: `/api/tasks/${task.id}/actions`, headers, payload: body }),
      () => app.inject({ method: "PUT", url: "/api/groups/group-b", headers,
        payload: { name: "範例乙群組", project_ids: [], enabled: false } }),
    ]);
    expect(errors).toEqual([]);
    expect(results).toMatchObject([{ statusCode: 200 }, { statusCode: 200 }]);
    expect((await detail(task.id)).task).toMatchObject({ project_id: to, version: task.version + 1 });
  });

  it.each([1, 3])("判讀遇到 %i 次死結：訊息保留，之後重試只建立一個任務", async (failures) => {
    await twoProjects([small, large], [small, large]);
    await send({ text: "請整理範例資料" });
    const github = new GitHub();
    github.context = async () => ({ sha: "base", paths: [], files: {}, truncated: false,
      branches: { names: ["main"], defaultBranch: "main", truncated: false }, branchError: null });
    const service = new Triage(db, { classify: async ({ messages }) =>
      [decision(ids(messages.filter((m) => !m.contextOnly)), { taskType: "query" })],
    }, github, line, new Budget(db));
    const run = () => runTriageJob(db, service, group);
    const due = () => db.query(
      "UPDATE groups SET first_pending_at=now()-interval '10 minutes',last_pending_at=now()-interval '2 minutes',triage_retry_at=NULL WHERE id=$1",
      [group]);
    const state = async () => ({
      ...await db.one<{ triage_failures: number }>("SELECT triage_failures FROM groups WHERE id=$1", [group]),
      tasks: (await db.query("SELECT id FROM tasks")).length,
      processed: (await db.query("SELECT id FROM messages WHERE processed")).length,
    });
    /** 判讀已鎖住較小的專案並在等較大的；停點反向取得較小的專案，先開始等的判讀會被資料庫中止。 */
    const deadlock = async () => {
      const gate = await db.pool.connect();
      try {
        await gate.query("BEGIN");
        const { rows: [{ pid }] } = await gate.query(
          "SELECT pg_backend_pid() AS pid FROM projects WHERE id=$1 FOR UPDATE", [large]);
        const failed = run().then(() => undefined, (error: unknown) => error);
        await waitForBlockedStatement(pid, /FROM projects WHERE id=ANY/);
        await gate.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [small]);
        return await failed;
      } finally {
        await gate.query("ROLLBACK");
        gate.release();
      }
    };
    for (let n = 1; n <= failures; n++) {
      await due();
      expect(await deadlock()).toMatchObject({ code: "40P01" });
      expect(await state()).toEqual({ triage_failures: n, tasks: 0, processed: 0 });
      // 退避期間的排程不會重複判讀。
      await run();
      expect(await state()).toEqual({ triage_failures: n, tasks: 0, processed: 0 });
    }
    if (failures === 3) {
      await due();
      await run();
      expect(await state()).toEqual({ triage_failures: 3, tasks: 0, processed: 0 });
      expect(await db.query("SELECT 1 FROM notifications WHERE kind='triage'")).toHaveLength(1);
      expect((await app.inject({ method: "POST", url: `/api/groups/${group}/retry`, headers })).statusCode).toBe(200);
    }
    await due();
    await run();
    expect(await state()).toEqual({ triage_failures: 0, tasks: 1, processed: 1 });
  });
});
