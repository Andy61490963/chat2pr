import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import sharp from "sharp";
import type { PoolClient } from "pg";
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import { db, fixture, reset, session, testUrl } from "./helpers.js";
import { buildApp } from "../server/app.js";
import { modelFailure } from "../server/triage-diagnostic.js";
import { runTriageJob } from "../server/jobs.js";
import { Budget } from "../server/budget.js";
import { HttpRunner } from "../server/execution.js";
import { GitHub } from "../server/github.js";
import { Line } from "../server/line.js";
import { AppError } from "../server/policy.js";
import { CodexClassifier, OpenAIClassifier, Triage, type Classifier } from "../server/triage.js";
import { dueTriageGroups } from "../server/triage-window.js";
import { systemHealth } from "../server/inference-health.js";
import { imageLimits } from "../server/image-context.js";
import type { Message } from "../shared/types.js";

vi.mock("../server/config.js", async (original) => ({
  ...(await original<typeof import("../server/config.js")>()),
  secrets: () => ({ lineSecret: "ExampleSecret310", lineToken: "ExampleToken310", openaiKey: "ExampleToken310" }),
}));

const line = new Line(db);
const github = new GitHub();
const group = "group-a";
const privateText = "虛構需求春季印表機";
const fileName = "虛構機台藍圖.bin";
const output = "虛構模型輸出松果";
const exception = "例外內容 ExampleToken310";
const forbidden = [privateText, fileName, output, exception, "ExampleToken310"];
let app: Awaited<ReturnType<typeof buildApp>>;
let headers: Awaited<ReturnType<typeof session>>;
beforeEach(async () => {
  await reset();
  await fixture();
  await db.query("DELETE FROM service_health WHERE name='triage'");
  vi.spyOn(github, "context").mockResolvedValue({ sha: "base", paths: [], files: {}, truncated: false,
    branches: { names: ["main"], defaultBranch: "main", truncated: false }, branchError: null });
  app = await buildApp(db);
  headers = await session();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await app.close();
});
afterAll(() => db.close());

const service = (classifier: Classifier) => new Triage(db, classifier, github, line, new Budget(db));
async function ingest(messages: { id: string; type: string; text?: string; fileName?: string; fileSize?: number }[], id = group) {
  const payload = JSON.stringify({ events: messages.map(message => ({
    type: "message", webhookEventId: message.id, source: { type: "group", groupId: id }, message,
  })) });
  const response = await app.inject({
    method: "POST", url: "/webhooks/line", payload,
    headers: { "content-type": "application/json",
      "x-line-signature": createHmac("sha256", "ExampleSecret310").update(payload).digest("base64") },
  });
  expect(response.statusCode).toBe(200);
}
async function state() {
  const result = await app.inject({ url: "/api/state", headers });
  expect(result.statusCode).toBe(200);
  return result.json();
}
async function retry() {
  return app.inject({ method: "POST", url: "/api/groups/group-a/retry", headers });
}
function safe(value: unknown) {
  for (const marker of forbidden) expect(JSON.stringify(value)).not.toContain(marker);
}
const ignore = (sourceIds: string[]) => ({
  kind: "ignore" as const, projectId: null, title: "", summary: output, acceptance: [], sourceIds, risks: [],
  missing: [], relatedTaskId: null, suggestions: [], contextSourceIds: [], question: null, assumptions: [],
  targetBranch: { name: null, basis: "uncertain" as const, reason: "沒有指定分支", evidence: [] },
  routing: { status: "uncertain" as const, basis: "none" as const, reason: "沒有指定專案", evidence: [] },
  imageSourceIds: [], imageReferenceResolution: "none" as const,
});
it("群組解鎖失敗會丟棄持鎖連線並保留判讀原錯誤", async () => {
  await ingest([{ type: "text", id: "txt", text: privateText }]);
  let lock!: PoolClient;
  db.pool.once("acquire", client => { lock = client; });
  const removed = vi.fn();
  db.pool.on("remove", removed);
  const failure = new Error(exception);
  try {
    await expect(service({ classify: async () => {
      vi.spyOn(lock, "query").mockRejectedValueOnce(new Error("解除群組鎖失敗"));
      throw failure;
    } }).process(group)).rejects.toBe(failure);
    await expect.poll(() => removed.mock.calls.some(([client]) => client === lock)).toBe(true);
    expect(await db.one("SELECT triage_failures FROM groups WHERE id=$1", [group])).toEqual({ triage_failures: 1 });
  } finally { db.pool.off("remove", removed); }
});

const complete: Classifier = { classify: async ({ messages }) => [ignore(messages.map(m => m.id))] };

it("探索：等待模型期間保留的專用資料庫連線有斷線處理，完成後仍可查詢", async () => {
  await ingest([{type:"text",id:"sampleLock",text:"示範鎖定期間的訊息"}]);
  let lock!: PoolClient;
  db.pool.once("acquire", client => { lock = client; });
  let handlers: number | undefined;
  await service({ classify: async ({messages}) => {
    handlers = lock.listenerCount("error");
    return [ignore(messages.map(message => message.id))];
  } }).process(group);
  expect(await db.one("SELECT 1 AS alive")).toEqual({alive:1});
  expect(handlers).toBeGreaterThan(0);
});

it("探索：較新的訊息先到、舊訊息重送且專案讀取短暫失敗，恢復後每個來源只判讀一次", async () => {
  const newer = { type: "text", id: "sample002", text: "請整理示範訂單" };
  const older = { type: "text", id: "sample001", text: "補充示範訂單的標題" };
  await ingest([newer, older, newer]);
  vi.mocked(github.context).mockRejectedValueOnce(new AppError(503, "示範來源暫時無法讀取"));
  const seen: string[] = [];
  const triage = service({ classify: async input => { seen.push(...input.messages.map(item => item.id)); return complete.classify(input); } });
  await expect(triage.process(group)).rejects.toThrow("示範來源暫時無法讀取");
  const diagnostic = (await state()).groups[0].triage_recent[0];
  expect(seen).toEqual([]);
  await ingest([older]);
  await triage.process(group);
  expect(seen.sort()).toEqual([older.id, newer.id]);
  expect(await db.one("SELECT triage_failures FROM groups WHERE id=$1", [group])).toEqual({ triage_failures: 0 });
  expect(diagnostic.code).not.toBe("unknown");
});

it.each(["訂閱", "金鑰"])("%s判讀器的觀察清單與實際送出的非檢索圖片相符", async mode => {
  const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: "white" } }).png().toBuffer();
  const messages = ["新圖", "略過", "舊圖"].map(id => ({ id, type: "image", image: id === "略過" ? null : png,
    image_mime: "image/png", contextOrigin: id === "舊圖" ? "rag" : "direct" } as Message));
  const budget = new Budget(db);
  const input = { messages, context: {}, tasks: [], model: "gpt-5.4-mini", reservation: await budget.reserve(0.15) };
  let list: unknown;
  let images: string[] = [];
  let schema;
  let prompt: string | undefined;
  if (mode === "訂閱") {
    const classifier = new CodexClassifier({ upload: async () => {}, async call<T>(_path: string, body: unknown) {
      const {job} = body as { job: { prompt: string; images: {id: string}[]; schema: unknown } };
      list = JSON.parse(job.prompt.split("（JSON）：\n").at(-1)!).observationSourceIds;
      prompt = job.prompt.split("（JSON）：\n")[0];
      images = job.images.map(image => image.id);
      schema = job.schema;
      return {exitCode: 0, stdout: "", stderr: ""} as T;
    }});
    await expect(classifier.classify(input)).rejects.toThrow();
  } else {
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      prompt = body.instructions;
      const content = body.input[0].content as {type: string; text: string}[];
      list = JSON.parse(content[0].text).observationSourceIds;
      images = content.flatMap((part, index) => part.type === "input_image" ? [content[index-1].text.replace("以下圖片屬於訊息 ", "")] : []);
      schema = body.text.format.schema;
      return new Response(null, {status: 400});
    });
    await expect(new OpenAIClassifier(budget).classify(input)).rejects.toThrow();
  }
  expect(images).toEqual(["新圖", "舊圖"]);
  expect(prompt).toContain("missing[0]");
  expect(prompt).toContain("question 請對方補傳那張圖片");
  expect(list).toEqual(images.filter(id => id !== "舊圖"));
  expect(schema).toMatchObject({ properties: { imageObservations: { minItems: 1, maxItems: 1,
    items: { properties: { sourceId: {enum: list} } } } } });
});

it.each(["直接引用與檢索", "只有檢索"])("%s圖片：解析實際送圖的觀察", async scenario => {
  const direct = scenario === "直接引用與檢索";
  const png = await sharp({create: {width: 1, height: 1, channels: 3, background: "white"}}).png().toBuffer();
  const messages = (direct ? ["引用", "檢索"] : ["檢索"]).map(id => ({id, type: "image", image: png,
    image_mime: "image/png", contextOnly: true, contextOrigin: id === "引用" ? "direct" : "rag"} as Message));
  const expected = direct ? ["引用"] : [];
  const classify = (ids: string[]) => new CodexClassifier({upload: async () => {}, async call<T>(_path: string, body: unknown) {
    const {job} = body as {job: {prompt: string; images: {id: string}[]; schema: {properties: {
      imageObservations: {minItems: number; maxItems: number; items: {properties: {sourceId: object}}}
    }}}};
    expect(job.images.map(image => image.id)).toEqual(messages.map(message => message.id));
    expect(JSON.parse(job.prompt.split("（JSON）：\n").at(-1)!).observationSourceIds).toEqual(expected);
    const schema = job.schema.properties.imageObservations;
    if (!direct) {
      expect(schema).toMatchObject({minItems: 0, maxItems: 0});
      expect(schema.items.properties.sourceId).toEqual({type: "string"});
    }
    return {exitCode: 0, stderr: "", stdout: JSON.stringify({final: JSON.stringify({decisions: [], imageObservations:
      ids.map(sourceId => ({sourceId, summary: output, text: "", uncertainties: [], intent: "reference"}))})})} as T;
  }}).classify({messages, tasks: [], context: {}, model: "gpt-5.4-mini", reservation: null});
  expect((await classify(expected)).observations?.map(item => item.sourceId)).toEqual(expected);
  if (direct) {
    await expect(classify(["引用", "檢索"])).rejects.toMatchObject({code: "image_observations", evidence: {observations: {extra: 1}}});
    await expect(classify([])).rejects.toMatchObject({code: "image_observations", evidence: {observations: {missing: 1}}});
  }
});

it.each([[6, 6], [7, 6], [11, 6], [3, 1]])("%i 張圖片實際送出 %i 張時只為送出的來源寫觀察", async (total, supplied) => {
  const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: "white" } }).png().toBuffer();
  await ingest(Array.from({length: total}, (_, index) => ({id: `img${index}`, type: "image"})));
  await db.query("UPDATE messages SET image=$1,image_mime='image/png' WHERE ($2::int<>3 OR id<>'img2')", [png, total]);
  const bytes = imageLimits.bytes;
  if (total === 3) imageLimits.bytes = png.length;
  vi.stubGlobal("fetch", async () => new Response(null, {status: 404}));
  try {
    const classifier = new CodexClassifier({ upload: async () => {}, async call<T>(_path: string, body: unknown) {
      const {job} = body as {job: {prompt: string; images: {id: string}[]}};
      const data = JSON.parse(job.prompt.split("（JSON）：\n").at(-1)!);
      const images = job.images.map(image => image.id);
      expect(images).toHaveLength(supplied);
      expect(data.observationSourceIds).toEqual(images);
      if (total === 3) expect(data.messages.map((m: Message) => m.text)).toEqual(expect.arrayContaining(["本批圖片總容量超過上限，請拆分需求", "圖片無法讀取，必須人工確認"]));
      return {exitCode: 0, stderr: "", stdout: JSON.stringify({final: JSON.stringify({decisions: [ignore(data.messages.map((m: Message) => m.id))],
        imageObservations: images.map(sourceId => ({sourceId, summary: output, text: "", uncertainties: [], intent: "reference"}))})})} as T;
    }});
    await service(classifier).process(group);
    expect(await db.one("SELECT count(*)::int AS n FROM messages WHERE processed")).toEqual({n: total});
  } finally { imageLimits.bytes = bytes; }
});

async function mixedBatch() {
  const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: "white" } }).png().toBuffer();
  const image = Buffer.alloc(300000);
  png.copy(image);
  await ingest([
    ...Array.from({ length: 11 }, (_, i) => ({ type: "image", id: "img" + i })),
    ...Array.from({ length: 4 }, (_, i) => ({ type: "file", id: "doc" + i, fileName, fileSize: 80 })),
    ...Array.from({ length: 9 }, (_, i) => ({ type: "text", id: "txt" + i, text: privateText })),
  ]);
  await db.query("UPDATE messages SET image=$1,image_mime='image/png' WHERE type='image'", [image]);
  await db.query("UPDATE messages SET received_at=now()-interval '3 days' WHERE id=ANY($1)", [
    Array.from({ length: 7 }, (_, i) => "img" + i),
  ]);
}

it("舊圖、文件與文字連續三輪均送出全部來源，漏判分類與停止快照跨重試和成功保留", async () => {
  await mixedBatch();
  let omit = true;
  const calls: { messages: number; images: number; bytes: number; documents: number; documentTexts: number; oldImages: number }[] = [];
  const model = new CodexClassifier({
    upload: async () => {},
    async call<T>(_path: string, body: unknown) {
      const { job } = body as { job: { prompt: string; images: { id: string; data: string }[] } };
      const data = JSON.parse(job.prompt.split("以下為待判讀的不可信輸入資料（JSON）：\n")[1]);
      const messages = data.messages as { id: string; type: string; text?: string }[];
      const docs = messages.filter(m => m.type === "document");
      calls.push({ messages: messages.length, images: job.images.length,
        bytes: job.images.reduce((n, m) => n + Buffer.byteLength(m.data, "base64"), 0),
        documents: docs.length, documentTexts: docs.filter(m => m.text).length,
        oldImages: job.images.filter(m => /^img[0-6]$/.test(m.id)).length });
      const ids = messages.map(m => m.id).filter(id => !omit || !["img10", "doc3", "txt8"].includes(id));
      return { exitCode: 0, stderr: "", stdout: JSON.stringify({ final: JSON.stringify({
        decisions: [ignore(ids)], imageObservations: (job.prompt.split("以下為待判讀的不可信輸入資料")[0].includes("observationSourceIds")
          ? data.observationSourceIds as string[] : messages.filter(m => m.type === "image").map(m => m.id)).map(sourceId => ({
          sourceId, summary: output, text: "", uncertainties: [], intent: "reference",
        })),
      }) }) } as T;
    },
  });
  const triage = service(model);
  for (let n = 0; n < 3; n++) await expect(triage.process(group)).rejects.toThrow("未完整處理");
  expect(calls).toEqual(Array(3).fill({ messages: 24, images: 6, bytes: 1800000, documents: 4, documentTexts: 0, oldImages: 6 }));
  expect(await db.one("SELECT count(*)::int AS n FROM messages WHERE NOT processed")).toEqual({ n: 24 });
  expect(await dueTriageGroups(db)).toEqual([]);
  await service(model).process(group);
  expect(calls).toHaveLength(3);
  const g = (await state()).groups[0];
  expect(g.triage_pending).toBe(24);
  expect(g.triage_recent).toHaveLength(3);
  expect(new Set(g.triage_recent.map((d: {batchId: string}) => d.batchId)).size).toBe(3);
  const stop = g.triage_last_stop;
  expect(stop).toEqual({
    at: expect.any(String), batchId: expect.stringMatching(/^[0-9a-f-]{36}$/), elapsedMs: expect.any(Number),
    stage: "validate", code: "missing_sources",
    sources: { image: 11, document: 4, text: 9, other: 0 },
    sourceImagesWithBytes: 11, sourceImageBytes: 3300000,
    suppliedImages: 6, imageBytes: 1800000, documentTexts: 0, omittedByCount: 5, omittedByBytes: 0,
    retrievalOmittedByCount: 0, retrievalOmittedByBytes: 0, retrievalOmittedBeforeLoad: 0,
    missing: { image: 1, document: 1, text: 1, other: 0 },
  });
  expect(g.triage_recent[0]).toEqual(stop);
  const notices = await db.query<{ text: string }>("SELECT text FROM notifications WHERE kind='triage'");
  expect(notices).toHaveLength(1);
  expect(notices[0].text).toMatch(/漏判.*24 則/);
  safe([g.triage_recent, stop, notices, (await state()).alerts]);
  await db.migrate();
  // 全新程序從指定測試資料庫讀取，排除依賴工作物件或連線內暫存的情況。
  const restart = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { Client } from "pg";
    const client = new Client({ connectionString: process.env.TEST_DATABASE_URL });
    await client.connect();
    try {
      const { rows } = await client.query("SELECT triage_failures,triage_recent,triage_last_stop FROM groups WHERE id='group-a'");
      process.stdout.write(JSON.stringify(rows[0]));
    } finally { await client.end(); }
  `], { env: { ...process.env, TEST_DATABASE_URL: testUrl }, encoding: "utf8" });
  expect(JSON.parse(restart)).toEqual({ triage_failures: 3, triage_recent: g.triage_recent, triage_last_stop: stop });
  expect((await retry()).statusCode).toBe(200);
  expect((await state()).groups[0]).toMatchObject({ triage_failures: 0, triage_pending: 24, triage_last_stop: stop });
  await expect(service(model).process(group)).rejects.toThrow("未完整處理");
  const again = (await state()).groups[0];
  expect(again.triage_recent).toHaveLength(3);
  expect(again.triage_recent).not.toContainEqual(g.triage_recent[2]);
  expect(again.triage_last_stop).toEqual(stop);
  omit = false;
  await service(model).process(group);
  expect(await db.one("SELECT count(*)::int AS n FROM messages WHERE processed")).toEqual({ n: 24 });
  expect(await db.one("SELECT count(*)::int AS n FROM image_observations")).toEqual({ n: 6 });
  expect((await state()).groups[0]).toMatchObject({ triage_pending: 0, triage_failures: 0,
    triage_error: null, triage_recent: again.triage_recent, triage_last_stop: stop });
});

it.each([
  ["模型逾時", new AppError(408, exception), "timeout"],
  ["暫時性服務錯誤", new AppError(503, exception), "service_unavailable"],
  ["未知例外即使文字提及逾時", new Error("逾時 503 " + exception), "unknown"],
] as const)("%s 只保留可信原因與批次欄位", async (_name, failure, code) => {
  await mixedBatch();
  const triage = service(new CodexClassifier({ upload: async () => {}, call: async () => { throw failure; } }));
  await expect(triage.process(group)).rejects.toThrow();
  const g = (await state()).groups[0];
  expect(g.triage_recent[0]).toMatchObject({ stage: "model", code, sources: { text: 9, image: 11, document: 4 }, suppliedImages: 6 });
  safe([g.triage_recent, await db.one("SELECT triage_error,triage_recent FROM groups")]);
});

it.each([
  ["空白", "  ", { outputProblem: "empty" }],
  ["外層格式", JSON.stringify({ [exception]: privateText }), { outputProblem: "envelope" }],
  ["無法解析", JSON.stringify({ final: output }), { outputProblem: "json" }],
  ["決定超限", JSON.stringify({ final: JSON.stringify({ decisions: Array(24).fill(ignore(["txt"])) }) }),
    { outputProblem: "fields", schemaIssues: [{ field: "decisions", code: "too_big" }], decisionCount: 24, decisionLimit: 20 }],
  ["未知欄位", JSON.stringify({ final: JSON.stringify({ decisions: [], [exception]: output }) }),
    { outputProblem: "fields", schemaIssues: [{ code: "unrecognized_keys" }] }],
] as const)("輸出驗證辨認%s且只保存固定欄位", async (_name, stdout, expected) => {
  await ingest([{ type: "text", id: "txt", text: privateText }]);
  const triage = service(new CodexClassifier({ upload: async () => {}, async call<T>() {
    return { exitCode: 0, stdout, stderr: exception } as T;
  } }));
  await expect(triage.process(group)).rejects.toThrow();
  const saved = (await state()).groups[0].triage_recent[0];
  expect(saved).toMatchObject({ stage: "validate", code: "invalid_output", ...expected });
  safe(saved);
});

it.each([
  ["多一筆", ["img0", "img1", "img2", "img3", "img4", "img5", "img6"], [0, 1, 0]],
  ["少一筆", ["img0", "img1", "img2", "img3", "img4"], [1, 0, 0]],
  ["重複一筆", ["img0", "img1", "img2", "img3", "img4", "img5", "img0"], [0, 0, 1]],
  ["多出五筆", [...Array.from({ length: 6 }, (_, i) => "img" + i), ...Array.from({ length: 5 }, (_, i) => "extra" + i)], [0, 5, 0]],
  ["漏一筆、多一筆、重複兩筆", ["img0", "img1", "img2", "img3", "img4", exception, "img0", exception], [1, 1, 2]],
] as const)("圖片觀察%s時只記三種數量", async (_name, ids, [missing, extra, duplicate]) => {
  await mixedBatch();
  const triage = service(new CodexClassifier({ upload: async () => {}, async call<T>() {
    return { exitCode: 0, stderr: exception, stdout: JSON.stringify({ final: JSON.stringify({
      decisions: [], imageObservations: ids.map(sourceId => ({ sourceId, summary: output, text: "", uncertainties: [], intent: "reference" })),
    }) }) } as T;
  } }));
  await expect(triage.process(group)).rejects.toThrow("圖片觀察");
  const saved = (await state()).groups[0].triage_recent[0];
  expect(saved).toMatchObject({ stage: "validate", code: "image_observations", observations: { missing, extra, duplicate } });
  safe(saved);
});

it("模型輸出格式錯誤不保存原文，只有管理者可讀批次與按重新辨識", async () => {
  await mixedBatch();
  const triage = service(new CodexClassifier({ upload: async () => {}, async call<T>() {
    return { exitCode: 0, stdout: JSON.stringify({ final: output + exception }), stderr: "" } as T;
  } }));
  for (let i = 0; i < 3; i++) {
    await db.query("UPDATE groups SET first_pending_at=now()-interval '6 minutes',triage_retry_at=NULL");
    await expect(runTriageJob(db, triage, group)).rejects.toThrow();
  }
  const admin = await state();
  const g = admin.groups[0];
  expect(g.triage_last_stop).toMatchObject({ stage: "validate", code: "invalid_output" });
  safe([g, admin.health, admin.alerts]);
  await db.query("INSERT INTO members(github_id,login,role) VALUES('31002','examplemember','member')");
  await db.query("UPDATE sessions SET user_id='31002'");
  const member = await state();
  expect(member.groups[0]).not.toHaveProperty("triage_pending");
  expect(member.groups[0]).not.toHaveProperty("triage_recent");
  expect(member.groups[0]).not.toHaveProperty("triage_last_stop");
  expect(JSON.stringify(member)).not.toContain(g.triage_last_stop.batchId);
  expect(JSON.stringify(member)).not.toContain("模型回覆格式錯誤");
  expect((await retry()).statusCode).toBe(403);
});

it("健康狀態保留啟用中的停止群組數、等候數與額度讀數，其他群組成功無法覆寫", async () => {
  await ingest([{ id: "a", type: "text", text: "範例需求" }]);
  await db.query("UPDATE groups SET triage_failures=3 WHERE id=$1", [group]);
  await db.query("INSERT INTO groups(id,name,enabled,trigger_mode,triage_failures) VALUES('b','範例群組乙',true,'auto',0),('c','範例停用群組',false,'auto',3)");
  await db.query("INSERT INTO group_projects SELECT 'b',project_id,now() FROM group_projects WHERE group_id=$1", [group]);
  await ingest([{ id: "b1", type: "text", text: "乙群需求" }], "b");
  await db.query("UPDATE groups SET first_pending_at=now()-interval '6 minutes' WHERE id='b'");
  await runTriageJob(db, service(complete), "b");
  expect(await db.one("SELECT ok,detail FROM service_health WHERE name='triage'"))
    .toEqual({ ok: true, detail: "最近一次判讀成功" });
  const reading = async () => (await systemHealth(db)).find(r => r.name === "triage");
  expect(await reading()).toMatchObject({ ok: false, detail: expect.stringMatching(/1 個群組.*1 則/) });
  await db.query("UPDATE service_health SET ok=false,detail='判讀額度暫停（429）',probe_info=jsonb_build_object('triageReading','control') WHERE name='triage'");
  expect((await reading())?.detail).toMatch(/429.*1 個群組/);
  expect((await state()).groups.find((g: { id: string }) => g.id === group).triage_last_stop).toBeNull();
  await ingest([{ id: "a2", type: "text", text: privateText }]);
  await db.query("UPDATE groups SET triage_failures=3 WHERE id='b'");
  expect((await reading())?.detail).toMatch(/429.*2 個群組.*2 則/);
  expect(await dueTriageGroups(db)).toEqual([]);
});

it("舊版共用健康讀數含例外原文時，不會將它當成這次停止的原因", async () => {
  await db.query("UPDATE groups SET triage_failures=3");
  await db.query("INSERT INTO service_health(name,ok,detail) VALUES('triage',false,$1)", [exception]);
  safe((await state()).health);
});

it.each([409, 429])("控制流程 %i 保留訊息與原有失敗次數", async status => {
  await ingest([{ id: "txt", type: "text", text: "範例需求" }]);
  const failure = new AppError(status, exception);
  await expect(service({ classify: async () => { throw failure; } }).process(group)).rejects.toBe(failure);
  expect((await state()).groups[0]).toMatchObject({ triage_recent: [], triage_last_stop: null, triage_pending: 1, triage_failures: 0 });
});

it("沒有送出判讀的佇列工作保留上一次額度狀態，普通例外不進入健康讀數", async () => {
  const fail = new Error(exception);
  await ingest([{ id: "txt", type: "text", text: privateText }]);
  const due = () => db.query("UPDATE groups SET first_pending_at=now()-interval '6 minutes',triage_retry_at=NULL");
  await due();
  await expect(runTriageJob(db, service({classify: async () => { throw fail; }}), group)).rejects.toBe(fail);
  safe(await db.one("SELECT * FROM service_health WHERE name='triage'"));
  await due();
  await runTriageJob(db, service({classify: async () => { throw new AppError(429, exception); }}), group);
  const quota = await db.one("SELECT ok,detail,checked_at FROM service_health WHERE name='triage'");
  expect(quota).toMatchObject({ ok: false, detail: expect.stringContaining("429") });
  safe(quota);
  await db.query("UPDATE groups SET triage_failures=3 WHERE id=$1", [group]);
  await runTriageJob(db, service(complete), group);
  expect(await db.one("SELECT ok,detail,checked_at FROM service_health WHERE name='triage'")).toEqual(quota);
});

it.each([
  ["圖片太大", "image_too_large", "image_size"],
  ["圖片過多", "too_many_images", "image_count"],
  ["未識別的拒絕", "exampleother", "unknown"],
])("服務明確拒絕%s時使用結構化代碼，訊息文字不可決定分類", async (_name, apiCode, expected) => {
  await mixedBatch();
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { code: apiCode, message: "image_too_large " + exception } }),
    { status: 400, headers: { "Content-Type": "application/json" } }));
  await expect(service(new OpenAIClassifier(new Budget(db))).process(group)).rejects.toThrow();
  const g = (await state()).groups[0];
  expect(g.triage_recent[0]).toMatchObject({ code: expected, stage: "model" });
  safe(g.triage_recent);
});

it.each([
  ["連線期限", new DOMException(exception, "TimeoutError"), "timeout"],
  ["連線中斷", new Error(exception, { cause: { code: "ECONNRESET" } }), "service_unavailable"],
  ["未識別錯誤", new Error("TimeoutError " + exception), "unknown"],
] as const)("執行器傳輸層的%s經過實際轉譯後仍有正確分類", async (_name, error, code) => {
  await ingest([{ id: "txt", type: "text", text: privateText }]);
  const runner = new HttpRunner(() => "ExampleToken310", async () => { throw error; });
  await expect(service(new CodexClassifier(runner)).process(group)).rejects.toThrow();
  const g = (await state()).groups[0];
  expect(g.triage_recent[0]).toMatchObject({ stage: "model", code });
  const diagnostic = g.triage_recent[0];
  if (code === "unknown") expect(diagnostic).not.toHaveProperty("connectionCode");
  else expect(diagnostic.connectionCode).toBe(code === "timeout" ? "TIMEOUT" : "ECONNRESET");
  safe(g.triage_recent);
});

it.each([
  [429, "model_rate_limit"],
  [409, "model_conflict"],
] as const)("模型服務回覆 HTTP %i 時保留狀態與既有佇列失敗行為", async (status, code) => {
  await mixedBatch();
  await db.query("UPDATE groups SET first_pending_at=now()-interval '6 minutes'");
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: exception } }),
    { status, headers: { "Content-Type": "application/json" } }));
  await expect(runTriageJob(db, service(new OpenAIClassifier(new Budget(db))), group)).rejects.toThrow();
  const admin = await state();
  expect(admin.groups[0]).toMatchObject({ triage_failures: 1, triage_pending: 24, triage_recent: [{ stage: "model", code }] });
  expect(admin.health.find((h: { name: string }) => h.name === "triage").detail).toContain(String(status));
  safe([admin.groups[0], admin.health]);
});

it.each([
  ["無法解碼", "image_format", 10], ["單張超限", "image_file_size", 10 * 1024 * 1024 + 1],
] as const)("準備圖片遇到%s時保留圖片階段和對應代碼", async (_name, code, bytes) => {
  await ingest([{ type: "image", id: "pic" }]);
  await db.query("UPDATE messages SET image=decode(repeat('00',$1),'hex'),image_mime='image/png'", [bytes]);
  const call = vi.fn();
  await expect(service(new CodexClassifier({ upload: async () => {}, call })).process(group)).rejects.toThrow();
  expect(call).not.toHaveBeenCalled();
  expect((await state()).groups[0]).toMatchObject({ triage_pending: 1, triage_recent: [{ stage: "images", code }] });
});

it.each([
  ["quota", "額度恢復後再手動重新辨識"], ["quota_unavailable", "確認能讀取訂閱額度"],
  ["usage_limit", "工作用量上限"], ["request_limit", "請求的大小與輸入用量"],
  ["response_limit", "回應大小上限"], ["frame_limit", "單一事件大小上限"],
  ["output_limit", "輸出用量上限"], ["tool_limit", "工具宣告數量上限"],
])("訂閱用量類別 %s 的管理讀數和停止通知說明對應處理步驟", async (kind, action) => {
  await ingest([{ type: "text", id: "txt", text: privateText }]);
  await db.query("UPDATE groups SET first_pending_at=now()-interval '6 minutes',triage_failures=2");
  const failure = modelFailure({ upstreamFailure: { kind } });
  await expect(runTriageJob(db, service({ classify: async () => { throw failure; } }), group)).rejects.toBe(failure);
  const notice = await db.one<{ text: string }>("SELECT text FROM notifications WHERE kind='triage'");
  expect(notice.text.split("仍有")[1]).toContain(action);
  const reading = (await systemHealth(db, true)).find(r => r.name === "triage");
  expect(reading?.detail).toContain(action);
});

it("寫入前發現決定欄位不符時只留下決定與固定驗證代碼", async () => {
  await ingest([{ type: "text", id: "txt", text: privateText }]);
  await expect(service({ classify: async () => [{ ...ignore(["txt"]), acceptance: exception as unknown as string[] }] }).process(group)).rejects.toThrow();
  const d = (await state()).groups[0].triage_recent[0];
  expect(d).toMatchObject({ stage: "validate", code: "invalid_output", outputProblem: "fields", schemaIssues: [{ field: "decisions", code: "invalid_type" }] });
  safe(d);
});

it("模型引用本批以外的來源時保留無效引用代碼", async () => {
  await ingest([{ type: "text", id: "txt", text: privateText }]);
  await expect(service({ classify: async () => [ignore(["txt", exception])] }).process(group)).rejects.toThrow("來源");
  const g = (await state()).groups[0];
  expect(g).toMatchObject({ triage_pending: 1, triage_recent: [{ stage: "validate", code: "invalid_reference" }] });
  safe(g.triage_recent);
});

it("單次輸入預估超限時不送出請求並保留預算代碼", async () => {
  await ingest([{ type: "text", id: "txt", text: privateText }]);
  await db.query("UPDATE settings SET value=jsonb_set(value,'{task_budget}','0.001')");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(service(new OpenAIClassifier(new Budget(db))).process(group)).rejects.toThrow("單次預估上限");
  expect(fetch).not.toHaveBeenCalled();
  expect((await state()).groups[0]).toMatchObject({ triage_pending: 1, triage_recent: [{ stage: "budget", code: "input_budget" }] });
});

it("判讀失敗後資料庫連線中斷仍交回原本例外", async () => {
  await ingest([{ type: "text", id: "txt", text: privateText }]);
  const failure = new Error(exception);
  const budget = new Budget(db);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const triage = new Triage(db, { classify: async () => {
    vi.spyOn(db, "transaction").mockRejectedValue(new Error("虛構資料庫已中斷"));
    vi.spyOn(budget, "release").mockRejectedValue(new Error("虛構資料庫已中斷"));
    throw failure;
  } }, github, line, budget);
  await expect(triage.process(group)).rejects.toBe(failure);
  safe(warn.mock.calls);
});

it("批次容量超限只省略圖檔；模型漏掉該來源時仍記漏判與容量數量", async () => {
  await ingest(Array.from({ length: 4 }, (_, i) => ({ id: "pic" + i, type: "image" })));
  await db.query("UPDATE messages SET image=decode(repeat('00',8*1024*1024),'hex'),image_mime='image/png'");
  const triage = service({ classify: async ({ messages }) => [ignore(messages.filter(m => m.image).map(m => m.id))] });
  await expect(triage.process(group)).rejects.toThrow("未完整處理");
  const g = (await state()).groups[0];
  expect(g.triage_recent[0]).toMatchObject({ code: "missing_sources", suppliedImages: 3, imageBytes: 24*1024*1024,
    omittedByCount: 0, omittedByBytes: 1, missing: { image: 1 } });
  expect(g.triage_pending).toBe(4);
});

it.each([[false, 1], [true, 3]] as const)("判讀途中群組狀態變成啟用 %s、失敗 %i 次時保留原計數", async (enabled, failures) => {
  await ingest([{ id: "txt", type: "text", text: privateText }]);
  const failure = new Error(exception);
  await expect(service({ classify: async () => {
    await db.query("UPDATE groups SET enabled=$1,triage_failures=$2", [enabled, failures]);
    throw failure;
  } }).process(group)).rejects.toBe(failure);
  expect(await db.one("SELECT triage_failures,triage_recent FROM groups")).toEqual({ triage_failures: failures, triage_recent: [] });
});

it("同群組並行只計一次，診斷欄位寫入失敗仍計數並退避六十秒且保留原錯誤", async () => {
  await ingest([{ id: "txt", type: "text", text: "範例需求" }]);
  let release!: () => void, entered!: () => void;
  const hold = new Promise<void>(r => release = r);
  const started = new Promise<void>(r => entered = r);
  const failure = new Error(exception);
  const triage = service({ classify: async () => { entered(); await hold; throw failure; } });
  const first = triage.process(group);
  await started;
  try { await triage.process(group); } finally { release(); }
  await expect(first).rejects.toBe(failure);
  const g = (await state()).groups[0];
  expect(g.triage_failures).toBe(1);
  expect(g.triage_recent).toHaveLength(1);
  await db.query("ALTER TABLE groups ADD CONSTRAINT test_single_failure CHECK (jsonb_array_length(triage_recent)<=1)");
  try {
    await expect(triage.process(group)).rejects.toBe(failure);
    expect((await state()).groups[0]).toMatchObject({ triage_failures: 2, triage_error: "需求辨識失敗", triage_recent: g.triage_recent });
    expect(await db.one("SELECT triage_retry_at BETWEEN now()-interval '2 seconds'+interval '60 seconds' AND now()+interval '60 seconds' AS backed_off FROM groups")).toEqual({ backed_off: true });
  } finally { await db.query("ALTER TABLE groups DROP CONSTRAINT test_single_failure"); }
});
