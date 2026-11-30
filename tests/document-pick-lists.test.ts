import { createHmac } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildApp } from "../server/app.js";
import { Budget } from "../server/budget.js";
import { discordId } from "../server/chat-platform.js";
import { ingestDiscord } from "../server/discord.js";
import { GitHub } from "../server/github.js";
import { Line } from "../server/line.js";
import { Triage, type Classifier } from "../server/triage.js";
import type { PickList } from "../shared/pick-list.js";
import type { Task, TriageDecision } from "../shared/types.js";
import { db, fixture, reset, session } from "./helpers.js";

vi.mock("../server/config.js", async (original) => ({
  ...(await original<typeof import("../server/config.js")>()),
  secrets: () => ({ lineSecret: "ExampleSecret", lineToken: "ExampleToken" }),
}));

const channel = "100000000000000301";
const discordGroup = discordId(channel);
const file = "示範規格.txt";
const titles = Array.from({ length: 14 }, (_, i) => `調整範例報表第 ${i + 1} 欄`);
const content = titles.join("\n");
const attachment = {
  name: file,
  size: Buffer.byteLength(content),
  url: `https://cdn.discordapp.com/attachments/${channel}/301/example.txt`,
};
let app: Awaited<ReturnType<typeof buildApp>>;
let headers: Awaited<ReturnType<typeof session>>;
let project: string;

beforeEach(async () => {
  await reset();
  project = await fixture();
  app = await buildApp(db);
  headers = await session();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(content)));
});
afterEach(async () => {
  await app.close();
  vi.unstubAllGlobals();
});
afterAll(() => db.close());

async function lineEvent(event: Record<string, unknown>) {
  const payload = JSON.stringify({ events: [{
    source: { type: "group", groupId: "group-a" }, ...event,
  }] });
  const response = await app.inject({
    method: "POST", url: "/webhooks/line", payload,
    headers: {
      "content-type": "application/json",
      "x-line-signature": createHmac("sha256", "ExampleSecret").update(payload).digest("base64"),
    },
  });
  expect(response.statusCode).toBe(200);
}

async function lineMessage(message: { id: string; type: string; text?: string; quotedMessageId?: string; fileName?: string; fileSize?: number }) {
  await lineEvent({ type: "message", webhookEventId: message.id, message });
}

function lineDocument() {
  return lineMessage({ id: "spec", type: "file", fileName: file, fileSize: attachment.size });
}

async function discordDocument(text = "") {
  await db.query("INSERT INTO groups(id,name,platform,enabled,trigger_mode,reply_mode) VALUES($1,'範例頻道','discord',true,'auto','results')", [discordGroup]);
  await db.query("INSERT INTO group_projects(group_id,project_id) VALUES($1,$2)", [discordGroup, project]);
  await ingestDiscord(db, {
    type: "create", channel, id: "302", name: "範例頻道", author: { id: "303", name: "小林" },
    botId: "304", text, images: [], documents: [attachment],
  });
}

function request(title: string, ...sourceIds: string[]): TriageDecision {
  return { kind: "request", projectId: project, title, summary: title,
    acceptance: [`可驗證「${title}」`], sourceIds, risks: [], missing: [],
    relatedTaskId: null, suggestions: [] };
}

async function processGroup(groupId: string, classify: Classifier["classify"]) {
  const github = new GitHub();
  github.context = async () => ({
    sha: "example", paths: [], files: {}, truncated: false,
    branches: { names: ["main"], defaultBranch: "main", truncated: false }, branchError: null,
  });
  await new Triage(db, { classify }, github, new Line(db), new Budget(db)).process(groupId);
}

async function state() {
  const res = await app.inject({ url: "/api/state", headers });
  expect(res.statusCode).toBe(200);
  return res.json<{ tasks: Task[]; pickLists: PickList[] }>();
}

it.each(["LINE", "Discord"])("%s 的一份規格拆出十四項時，只建一張清單並通知管理者一次", async (platform) => {
  const isLine = platform === "LINE";
  const group = isLine ? "group-a" : discordGroup;
  const id = isLine ? "spec" : discordId("302");
  if (isLine) await lineDocument();
  else await discordDocument();
  await processGroup(group, async ({ messages }) => {
    expect(messages).toMatchObject([{ id, type: "document", text: content, document_error: null }]);
    return titles.map((title) => request(title, id));
  });
  expect(await db.one("SELECT type,text,processed FROM messages WHERE id=$1", [id]))
    .toEqual({ type: "document", text: content, processed: true });
  const { pickLists, tasks } = await state();
  const notices = await db.query<{ text: string }>("SELECT text FROM notifications WHERE group_id IS NULL");
  expect({ 清單: pickLists.length, 任務: tasks.length, 管理者通知: notices.length })
    .toEqual({ 清單: 1, 任務: 0, 管理者通知: 1 });
  expect(pickLists[0].items.map((item) => item.title)).toEqual(titles);
  expect(notices[0].text).toContain("14");
  expect(await db.query("SELECT text FROM notifications WHERE group_id=$1", [group]))
    .toEqual([{ text: "收到 14 項待辦，管理者挑選後才會開始處理。" }]);
});
