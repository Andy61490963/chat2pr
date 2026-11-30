import { createHash, createHmac } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildApp } from "../server/app.js";
import { Budget } from "../server/budget.js";
import { discordId } from "../server/chat-platform.js";
import { ingestDiscord } from "../server/discord.js";
import { flushDiscordNotifications } from "../server/discord-notifications.js";
import { DiscordChatPlatform } from "../server/discord-platform.js";
import { GitHub } from "../server/github.js";
import { Line } from "../server/line.js";
import { LineChatPlatform } from "../server/line-platform.js";
import { flushLinePrivate, prepareDigest } from "../server/line-private.js";
import { Triage, type Classifier } from "../server/triage.js";
import { notificationTarget } from "../shared/notifications.js";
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
const titles = Array.from(
  { length: 14 },
  (_, i) => `調整範例報表第 ${i + 1} 欄`,
);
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
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(content)),
  );
});
afterEach(async () => {
  await app.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(() => db.close());

async function lineEvent(event: Record<string, unknown>) {
  const payload = JSON.stringify({
    events: [
      {
        source: { type: "group", groupId: "group-a" },
        ...event,
      },
    ],
  });
  const response = await app.inject({
    method: "POST",
    url: "/webhooks/line",
    payload,
    headers: {
      "content-type": "application/json",
      "x-line-signature": createHmac("sha256", "ExampleSecret")
        .update(payload)
        .digest("base64"),
    },
  });
  expect(response.statusCode).toBe(200);
}

async function lineMessage(message: {
  id: string;
  type: string;
  text?: string;
  quotedMessageId?: string;
  fileName?: string;
  fileSize?: number;
}) {
  await lineEvent({ type: "message", webhookEventId: message.id, message });
}

function lineDocument() {
  return lineMessage({
    id: "spec",
    type: "file",
    fileName: file,
    fileSize: attachment.size,
  });
}

async function discordDocument(text = "") {
  await db.query(
    "INSERT INTO groups(id,name,platform,enabled,trigger_mode,reply_mode) VALUES($1,'範例頻道','discord',true,'auto','results')",
    [discordGroup],
  );
  await db.query(
    "INSERT INTO group_projects(group_id,project_id) VALUES($1,$2)",
    [discordGroup, project],
  );
  await ingestDiscord(db, {
    type: "create",
    channel,
    id: "302",
    name: "範例頻道",
    author: { id: "303", name: "小林" },
    botId: "304",
    text,
    images: [],
    documents: [attachment],
  });
}

function request(title: string, ...sourceIds: string[]): TriageDecision {
  return {
    kind: "request",
    projectId: project,
    title,
    summary: title,
    acceptance: [`可驗證「${title}」`],
    sourceIds,
    risks: [],
    missing: [],
    relatedTaskId: null,
    suggestions: [],
  };
}

async function processGroup(groupId: string, classify: Classifier["classify"]) {
  const github = new GitHub();
  github.context = async () => ({
    sha: "example",
    paths: [],
    files: {},
    truncated: false,
    branches: { names: ["main"], defaultBranch: "main", truncated: false },
    branchError: null,
  });
  await new Triage(
    db,
    { classify },
    github,
    new Line(db),
    new Budget(db),
  ).process(groupId);
}

async function state() {
  const res = await app.inject({ url: "/api/state", headers });
  expect(res.statusCode).toBe(200);
  return res.json<{
    tasks: Task[];
    pickLists: PickList[];
    alerts: {
      task_id: string | null;
      kind: string;
      disposition: string;
      text: string;
    }[];
  }>();
}

async function resolve(list: PickList, itemIds = [list.items[0].id]) {
  return app.inject({
    method: "POST",
    url: `/api/pick-lists/${list.id}/resolve`,
    headers,
    payload: { version: list.version, itemIds },
  });
}

it.each(["LINE", "Discord"])(
  "%s 的一份規格拆出十四項時，只建一張清單並通知管理者一次",
  async (platform) => {
    const isLine = platform === "LINE";
    const group = isLine ? "group-a" : discordGroup;
    const id = isLine ? "spec" : discordId("302");
    if (isLine) await lineDocument();
    else await discordDocument();
    await processGroup(group, async ({ messages }) => {
      expect(messages).toMatchObject([
        { id, type: "document", text: content, document_error: null },
      ]);
      return titles.map((title) => request(title, id));
    });
    expect(
      await db.one("SELECT type,text,processed FROM messages WHERE id=$1", [
        id,
      ]),
    ).toEqual({ type: "document", text: content, processed: true });
    const { pickLists, tasks } = await state();
    const notices = await db.query<{ text: string }>(
      "SELECT text FROM notifications WHERE group_id IS NULL",
    );
    expect({
      清單: pickLists.length,
      任務: tasks.length,
      管理者通知: notices.length,
    }).toEqual({ 清單: 1, 任務: 0, 管理者通知: 1 });
    expect(pickLists[0].items.map((item) => item.title)).toEqual(titles);
    expect(notices[0].text).toBe(
      "整理出 14 項待辦，請到看板收件匣挑選要建立的任務。",
    );
    expect(
      await db.query("SELECT text FROM notifications WHERE group_id=$1", [
        group,
      ]),
    ).toEqual([{ text: "收到 14 項待辦，管理者挑選後才會開始處理。" }]);
  },
);

it("管理者可從文件清單通知前往收件匣，挑選後提醒轉為已處理", async () => {
  const list = await documentList();
  const notice = (await state()).alerts.find((a) => a.kind === "approval")!;
  expect(notificationTarget(notice, true)).toEqual({ view: "inbox" });
  expect(notice.disposition).toBe("action");
  expect((await resolve(list)).statusCode).toBe(200);
  const digest = await prepareDigest(db, "action");
  expect(digest?.text).toContain(list.items[0].title);
  expect(digest?.text).not.toContain(notice.text);
  expect((await state()).alerts).toContainEqual(
    expect.objectContaining({
      text: notice.text,
      disposition: "resolved",
    }),
  );
});

it.each(["LINE", "Discord"])(
  "%s 私訊重試時，已全部不做的清單留在鈴鐺，其餘清單換新鍵送出一次",
  async (platform) => {
    const closed = await documentList();
    await lineMessage({
      id: "second",
      type: "file",
      fileName: file,
      fileSize: attachment.size,
    });
    await processGroup("group-a", async () =>
      titles.slice(0, 4).map((title) => request(title, "second")),
    );
    const recipient = platform === "LINE" ? "ExampleAdmin" : discordId("305");
    await db.query("UPDATE settings SET value=value || $1::jsonb WHERE id=1", [
      JSON.stringify({
        admin_notify_platform: platform.toLowerCase(),
        admin_line_id: "ExampleAdmin",
        admin_discord_id: discordId("305"),
      }),
    ]);
    const discord = new DiscordChatPlatform({
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      patch: vi.fn(),
    });
    const send = vi
      .spyOn(
        platform === "LINE" ? LineChatPlatform.prototype : discord,
        "sendToAdmin",
      )
      .mockRejectedValueOnce(new Error("測試私訊暫時無法送達"))
      .mockResolvedValue(undefined);
    const flush = () =>
      platform === "LINE"
        ? flushLinePrivate(db, "ExampleToken")
        : flushDiscordNotifications(db, discord);

    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    const [, before, retryKey] = send.mock.calls[0];
    expect(before).toContain("3 項待辦");
    expect(before).toContain("4 項待辦");
    expect((await resolve(closed, [])).statusCode).toBe(200);
    await flush();
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
    const [to, after, newKey] = send.mock.calls[1];
    expect(to).toBe(recipient);
    expect(after).toContain("4 項待辦");
    expect(after).not.toContain("3 項待辦");
    expect(newKey).not.toBe(retryKey);
    expect(
      await db.one(
        "SELECT sent_at IS NOT NULL AS done,last_error FROM notifications WHERE dedupe_key=$1",
        [`pick-list:${closed.id}`],
      ),
    ).toEqual({ done: true, last_error: "已留在看板鈴鐺" });
    expect((await state()).alerts).toContainEqual(
      expect.objectContaining({
        text: expect.stringContaining("3 項待辦"),
        kind: "approval",
        disposition: "resolved",
      }),
    );
  },
);

it.each(["同批說明", "引用文件"])(
  "%s 的來源順序不影響歸組，同批獨立文字清單分開保存",
  async (kind) => {
    await lineDocument();
    await lineMessage({
      id: "note",
      type: "text",
      text: "請依規格調整報表",
      quotedMessageId: kind === "引用文件" ? "spec" : undefined,
    });
    const others = ["調整目錄", "更新頁尾", "縮短頁首"];
    await lineMessage({ id: "other", type: "text", text: others.join("\n") });
    await processGroup("group-a", async () => [
      request(titles[0], "spec"),
      request(titles[1], "note", "spec"),
      request(titles[2], "note"),
      request(titles[3], "spec", "note"),
      ...others.map((title) => request(title, "other")),
    ]);
    const { pickLists, tasks } = await state();
    expect(tasks).toHaveLength(0);
    expect(pickLists.map((l) => l.items.map((i) => i.title))).toEqual(
      expect.arrayContaining([titles.slice(0, 4), others]),
    );
    expect(pickLists).toHaveLength(2);
    await lineMessage({ id: "other", type: "text", text: others.join("\n") });
    const classify = vi.fn(async () => []);
    await processGroup("group-a", classify);
    expect(classify).not.toHaveBeenCalled();
    const notices = await db.query(
      "SELECT dedupe_key,text FROM notifications WHERE group_id IS NULL",
    );
    expect(notices).toHaveLength(2);
    for (const list of pickLists)
      expect(notices).toContainEqual({
        dedupe_key: `pick-list:${list.id}`,
        text: `整理出 ${list.items.length} 項待辦，請到看板收件匣挑選要建立的任務。`,
      });
  },
);

async function documentList() {
  await lineDocument();
  await processGroup("group-a", async () =>
    titles.slice(0, 3).map((title) => request(title, "spec")),
  );
  const { pickLists } = await state();
  expect(pickLists).toHaveLength(1);
  return pickLists[0];
}

it.each([1, 2])("可讀文件只拆出 %i 項時逐項建立任務", async (count) => {
  await lineDocument();
  await processGroup("group-a", async () =>
    titles.slice(0, count).map((title) => request(title, "spec")),
  );
  const { tasks, pickLists } = await state();
  expect(pickLists).toEqual([]);
  expect(tasks).toHaveLength(count);
  expect(tasks.every((t) => t.source_ids.includes("spec"))).toBe(true);
});

it("讀不到正文的文件逐項提示補充，指明讀取失敗原因", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("")),
  );
  await lineDocument();
  await processGroup("group-a", async () =>
    titles.slice(0, 3).map((title) => request(title, "spec")),
  );
  const { tasks, pickLists } = await state();
  expect(pickLists).toEqual([]);
  expect(tasks).toHaveLength(3);
  for (const task of tasks)
    expect(task.missing).toContain(`${file}：文件沒有可擷取的文字。`);
});

it("指令模式引用可讀文件的三項需求時，逐項建立任務並保留附件", async () => {
  await db.query("UPDATE groups SET trigger_mode='command' WHERE id='group-a'");
  await lineDocument();
  await lineMessage({
    id: "cmd",
    type: "text",
    text: "/任務 依文件調整",
    quotedMessageId: "spec",
  });
  await processGroup("group-a", async () =>
    titles.slice(0, 3).map((title) => request(title, "cmd")),
  );
  const { tasks, pickLists } = await state();
  expect(pickLists).toEqual([]);
  expect(tasks).toHaveLength(3);
  for (const task of tasks) expect(task.source_ids).toEqual(["cmd", "spec"]);
});

it("兩則新說明引用先前的文件時共用清單，關閉群組回覆仍通知管理者", async () => {
  await lineDocument();
  await processGroup("group-a", async () => [
    { ...request("參考文件", "spec"), kind: "ignore" },
  ]);
  await db.query("UPDATE groups SET reply_mode='off' WHERE id='group-a'");
  await lineMessage({
    id: "chat",
    type: "text",
    text: "收到，謝謝",
    quotedMessageId: "spec",
  });
  for (const id of ["a", "b"])
    await lineMessage({
      id,
      type: "text",
      text: "請整理文件中的改動",
      quotedMessageId: "spec",
    });
  await processGroup("group-a", async () => [
    { ...request("致謝", "chat"), kind: "ignore" },
    request(titles[0], "a"),
    request(titles[1], "b"),
    request(titles[2], "a", "b"),
  ]);
  const { tasks, pickLists } = await state();
  expect(tasks).toHaveLength(0);
  expect(pickLists).toHaveLength(1);
  expect(pickLists[0].items.map((i) => i.title)).toEqual(titles.slice(0, 3));
  expect(await db.query("SELECT group_id FROM notifications")).toEqual([
    { group_id: null },
  ]);
  expect((await resolve(pickLists[0])).statusCode).toBe(200);
  expect((await state()).tasks[0].source_ids).toEqual(["a", "spec"]);
});

it("引用文件補充指定項目後，勾選任務可查到檔名、正文及判讀採用的文件版本", async () => {
  const list = await documentList();
  await lineMessage({
    id: "note",
    type: "text",
    text: `${titles[0]}請用藍色`,
    quotedMessageId: "spec",
  });
  await processGroup("group-a", async ({ context }) => {
    expect(context).toMatchObject({
      pendingPickItems: expect.arrayContaining([
        expect.objectContaining({ id: list.items[0].id, sourceIds: ["spec"] }),
      ]),
    });
    return [
      {
        ...request(titles[0], "note"),
        relatedListItemId: list.items[0].id,
        summary: "第一欄改用藍色",
      },
    ];
  });
  expect((await resolve(list)).statusCode).toBe(409);
  const [updated] = (await state()).pickLists;
  expect(updated.items[0].summary).toBe("第一欄改用藍色");
  expect((await resolve(updated)).statusCode).toBe(200);
  const [task] = (await state()).tasks;
  expect(task).toMatchObject({
    status: "awaiting_approval",
    source_ids: ["spec", "note"],
  });
  const detail = (
    await app.inject({ url: `/api/tasks/${task.id}`, headers })
  ).json();
  expect(detail.sources).toContainEqual(
    expect.objectContaining({
      id: "spec",
      text: `${file}\n${content}`,
      availability: "readable",
    }),
  );
  expect(detail.contextEvidence).toContainEqual(
    expect.objectContaining({
      source_id: "spec",
      mechanism: "direct",
      valid: true,
      source_hash: createHash("sha256").update(content).digest("hex"),
    }),
  );
});

it("文件撤回後不能從舊清單建立任務", async () => {
  const list = await documentList();
  await lineEvent({
    type: "unsend",
    webhookEventId: "withdraw",
    unsend: { messageId: "spec" },
  });
  expect((await resolve(list)).statusCode).toBe(409);
  expect(await state()).toMatchObject({ tasks: [], pickLists: [] });
  expect(await prepareDigest(db, "action")).toBeNull();
});

it("文件到期後勾選會提示來源失效，詳情隱藏檔名及正文", async () => {
  const list = await documentList();
  await db.query(
    "UPDATE messages SET received_at=message_retention_cutoff() WHERE id='spec'",
  );
  expect((await resolve(list)).statusCode).toBe(200);
  const [task] = (await state()).tasks;
  expect(task.missing).toContain("有來源訊息已無法查看，請補充或重新確認需求");
  const detail = (
    await app.inject({ url: `/api/tasks/${task.id}`, headers })
  ).json();
  expect(detail.sources).toMatchObject([
    { id: "spec", text: null, availability: "expired" },
  ]);
  expect(detail.contextEvidence).toContainEqual(
    expect.objectContaining({ source_id: "spec", valid: false }),
  );
});

it.each(["文件", "文字"])(
  "Discord 將文件換成新%s後舊清單失效，重送只保留一張新版清單",
  async (kind) => {
    await discordDocument();
    const classify: Classifier["classify"] = async ({ messages }) =>
      messages[0]
        .text!.split("\n")
        .slice(0, 3)
        .map((title) => request(title, messages[0].id));
    await processGroup(discordGroup, classify);
    const [old] = (await state()).pickLists;
    const revised = ["調整欄寬", "更新排序", "顯示頁碼"];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(revised.join("\n"))),
    );
    const edit = {
      type: "update",
      id: "302",
      channel,
      botId: "304",
      editedAt: new Date().toISOString(),
      text: kind === "文字" ? revised.join("\n") : "",
      documents:
        kind === "文字"
          ? []
          : [
              {
                ...attachment,
                name: "新版規格.txt",
                size: Buffer.byteLength(revised.join("\n")),
              },
            ],
    } as const;
    await ingestDiscord(db, edit);
    expect((await resolve(old)).statusCode).toBe(409);
    await processGroup(discordGroup, classify);
    await ingestDiscord(db, edit);
    await processGroup(discordGroup, classify);
    const { pickLists, tasks } = await state();
    expect(tasks).toEqual([]);
    expect(pickLists).toHaveLength(1);
    expect(pickLists[0].items.map((i) => i.title)).toEqual(revised);
    expect(
      await db.query("SELECT text FROM notifications WHERE group_id IS NULL"),
    ).toHaveLength(2);
    const newNotice = await db.one<{ id: string }>(
      "SELECT id FROM notifications WHERE dedupe_key=$1",
      [`pick-list:${pickLists[0].id}`],
    );
    expect((await prepareDigest(db, "action"))?.itemIds).toEqual([
      newNotice.id,
    ]);
  },
);
