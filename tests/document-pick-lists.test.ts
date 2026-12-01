import { quickApproval } from "../src/app/review-queue-list.js";
import type { State } from "../src/app/shared.js";
import { matchingPickLists } from "../server/pick-lists.js";
import { taskDocuments } from "../server/chat-document.js";
import { readFile } from "node:fs/promises";
import { recordContextEvidence } from "../server/task-context.js";
import { createHash, createHmac } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildApp } from "../server/app.js";
import { Budget } from "../server/budget.js";
import { discordId } from "../server/chat-platform.js";
import { ingestDiscord } from "../server/discord.js";
import { flushDiscordNotifications } from "../server/discord-notifications.js";
import { DiscordChatPlatform } from "../server/discord-platform.js";
import { validateTaskSources } from "../server/image-context.js";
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

async function discordDocument(text = "", documents = [attachment], id = "302") {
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
    id,
    name: "範例頻道",
    author: { id: "303", name: "小林" },
    botId: "304",
    text,
    images: [],
    documents,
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

it("探索：第五份文件較晚抵達，執行時已超量的任務在核准前必須提示拆分", async () => {
  vi.mocked(fetch).mockImplementation(async () => new Response("測試專案：整理每月訂單"));
  const ids = ["sample1", "sample2", "sample3", "sample4", "sample5"];
  for (const id of ids.slice(0,3)) await lineMessage({ id, type: "file", fileName: `${id}.txt`, fileSize: attachment.size });
  await processGroup("group-a", async () => [{ ...request("整理每月訂單", ...ids.slice(0,3)), kind: "clarification" }]);
  const initial = (await state()).tasks[0];
  for (const id of ids.slice(3)) await lineMessage({ id, type: "file", fileName: `${id}.txt`, fileSize: attachment.size });
  await processGroup("group-a", async () => [{ ...request("整理每月訂單", ...ids.slice(3)), relatedTaskId: initial.id }]);
  const { tasks } = await state();
  expect(tasks).toHaveLength(1);
  const task = tasks[0];
  expect(task.source_ids).toEqual(expect.arrayContaining(ids));
  await expect(taskDocuments(db, task)).rejects.toThrow("超過四份");
  expect(task.missing.join("；")).toContain("拆分");
});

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
  expect(task.missing).toContain("有來源已無法查看或內容已變更，請查看任務的來源狀態。");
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

it.each([
  { situation: "有說明", caption: "附件清單" },
  { situation: "沒有說明", caption: "" },
])(
  "Discord $situation 時移除甲附件，判讀完成後只能挑選重新整理的三項乙需求",
  async ({ caption }) => {
    const second = {
      ...attachment,
      name: "乙規格.txt",
      url: attachment.url.replace("/301/", "/305/"),
    };
    const remaining = ["調整乙標題", "調整乙欄位", "調整乙頁尾"];
    await discordDocument(caption, [attachment, second]);
    const classify: Classifier["classify"] = async ({ messages }) => {
      const first = messages.find((m) => m.document_name === file);
      const other = messages.find((m) => m.document_name === second.name);
      const note = messages.find(
        (m) => m.type === "text" && m.text && m.text === caption,
      );
      const decisions: TriageDecision[] = [];
      if (first) decisions.push(request("調整甲標題", first.id));
      if (other) {
        // 重判時一起引用仍在的說明，涵蓋同一需求在前後兩批採用不同來源的情況。
        const sources = !first && note ? [other.id, note.id] : [other.id];
        decisions.push(...remaining.map((title) => request(title, ...sources)));
      }
      if (note && (first || !other))
        decisions.push({ ...request("附件說明", note.id), kind: "ignore" });
      return decisions;
    };
    await processGroup(discordGroup, classify);
    const [old] = (await state()).pickLists;
    expect(old.items.map((i) => i.title).sort()).toEqual(
      ["調整甲標題", ...remaining].sort(),
    );
    await ingestDiscord(db, {
      type: "update",
      channel,
      id: "302",
      botId: "304",
      text: caption,
      documents: [second],
      editedAt: new Date().toISOString(),
    });

    const pending = async () =>
      (
        await db.one<{ count: number }>(
          "SELECT count(*)::int FROM messages WHERE group_id=$1 AND NOT processed",
          [discordGroup],
        )
      ).count;
    const errors: string[] = [];
    for (let round = 0; round < 3 && (await pending()); round++) {
      try {
        await processGroup(discordGroup, classify);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        errors.push(error.message);
      }
    }
    const { triage_failures } = await db.one<{ triage_failures: number }>(
      "SELECT triage_failures FROM groups WHERE id=$1",
      [discordGroup],
    );
    const empty = await db.query(
      "SELECT id FROM messages WHERE group_id=$1 AND type='text' AND text=''",
      [discordGroup],
    );
    expect({
      triage_failures,
      未處理: await pending(),
      空白文字列: empty.length,
      錯誤: errors,
    }).toEqual({ triage_failures: 0, 未處理: 0, 空白文字列: 0, 錯誤: [] });

    const { pickLists, tasks } = await state();
    expect(tasks).toHaveLength(0);
    expect(
      pickLists.map((list) => list.items.map((i) => i.title).sort()),
    ).toEqual([[...remaining].sort()]);
    expect(pickLists[0].id).not.toBe(old.id);
    expect((await resolve(old)).statusCode).toBe(409);
    expect(
      (
        await resolve(
          pickLists[0],
          pickLists[0].items.map((i) => i.id),
        )
      ).json(),
    ).toEqual({ created: 3 });
    const selected = (await state()).tasks;
    expect(selected.map((t) => t.title).sort()).toEqual([...remaining].sort());
    for (const task of selected)
      expect(await taskDocuments(db, task)).toEqual([
        { name: second.name, text: content },
      ]);
  },
);

it.each([2, 3])(
  "Discord 同一訊息的兩份文件各種引用各 %i 項只形成一張清單",
  async (n) => {
    const second = {
      ...attachment,
      name: "乙規格.txt",
      url: attachment.url.replace("/301/", "/305/"),
    };
    await discordDocument("整理附件", [attachment, second]);
    const parent = discordId("302");
    const used = parent + ":document:305";
    await processGroup(discordGroup, async () => [
      ...titles.slice(0, n).map((title) => request(title, parent, used)),
      ...titles.slice(n, 2 * n).map((title) => request(title, used)),
    ]);
    const { pickLists, tasks } = await state();
    expect(tasks).toHaveLength(0);
    expect(pickLists.map((l) => l.items.length)).toEqual([2 * n]);
    expect(
      await db.query("SELECT id FROM notifications WHERE group_id IS NULL"),
    ).toHaveLength(1);
    expect((await resolve(pickLists[0])).statusCode).toBe(200);
    const [task] = (await state()).tasks;
    expect(task.source_ids).toContain(used);
    expect(task.source_ids).toContain(parent + ":document:301");
    await expect(
      validateTaskSources(db, task.id, task.version),
    ).resolves.toBeUndefined();
  },
);

it("撤回共同引用的文件後，三項獨立文字需求仍可挑選", async () => {
  await lineDocument();
  await lineMessage({ id: "note", type: "text", text: "調整範例清單" });
  await processGroup("group-a", async () => [
    ...titles.slice(0, 3).map((title) => request(title, "note")),
    request(titles[3], "note", "spec"),
  ]);
  await lineEvent({
    type: "unsend",
    webhookEventId: "withdraw",
    unsend: { messageId: "spec" },
  });
  const { pickLists } = await state();
  expect(pickLists.map((l) => l.items.map((i) => i.title))).toEqual([
    titles.slice(0, 3),
  ]);
  expect(
    (
      await resolve(
        pickLists[0],
        pickLists[0].items.map((i) => i.id),
      )
    ).statusCode,
  ).toBe(200);
  expect((await state()).tasks.map((t) => t.source_ids)).toEqual([
    ["note"],
    ["note"],
    ["note"],
  ]);
});

it.each(["文件", "文字"])(
  "%s 延後判讀後只追加新項目，清單結束後可重開",
  async (kind) => {
    if (kind === "文件") await lineDocument();
    else await lineMessage({ id: "spec", type: "text", text: content });
    const later = { ...request("等待定案", "spec"), kind: "defer" as const };
    const group = "group-a";
    const batch = (names: string[]) =>
      names.map((title) => request(title, "spec"));
    await processGroup(group, async () => [
      ...batch(titles.slice(0, 3)),
      later,
    ]);
    const [first] = (await state()).pickLists;
    const next = async () => [...batch(titles.slice(2, 6)), { ...later }];
    await Promise.all([processGroup(group, next), processGroup(group, next)]);
    const [updated] = (await state()).pickLists;
    expect(updated).toMatchObject({ id: first.id, version: first.version + 1 });
    expect(updated.items.map((i) => i.title)).toEqual(titles.slice(0, 6));
    await processGroup(group, next);
    expect((await state()).pickLists).toEqual([updated]);
    await processGroup(group, async () => [
      ...batch([titles[6]]),
      { ...later },
    ]);
    const [last] = (await state()).pickLists;
    expect(last.items).toHaveLength(7);
    expect((await resolve(last, [])).statusCode).toBe(200);
    await db.query(
      "UPDATE messages SET received_at=now()-interval '20 minutes' WHERE id='spec'",
    );
    await processGroup(group, async () => batch(titles.slice(7, 10)));
    const final = await state();
    expect(final.tasks).toHaveLength(0);
    expect(final.pickLists.map((l) => l.items.map((i) => i.title))).toEqual([
      titles.slice(7, 10),
    ]);
    expect(
      await db.query("SELECT id FROM notifications WHERE group_id IS NULL"),
    ).toHaveLength(4);
  },
);

it.each(["直接文件", "向量文字"])(
  "管理者確認當下的來源版本後才可更新%s證據",
  async (kind) => {
    const mechanism = kind === "直接文件" ? "direct" : "vector";
    if (mechanism === "direct") await discordDocument();
    else await discordDocument(content, []);
    const source = discordId("302");
    const classify: Classifier["classify"] = async () =>
      titles.slice(0, 3).map((t) => request(t, source));
    await processGroup(discordGroup, classify);
    const [list] = (await state()).pickLists;
    expect((await resolve(list)).statusCode).toBe(200);
    const [task] = (await state()).tasks;
    if (mechanism === "vector")
      await recordContextEvidence(
        db.pool,
        task.id,
        "triage-selected",
        [
          {
            mechanism,
            source_kind: "message",
            source_id: source,
            source_hash: createHash("sha256").update(content).digest("hex"),
            score: 0.82,
          },
        ],
        task.version,
      );
    const detail = async () =>
      (await app.inject({ url: `/api/tasks/${task.id}`, headers })).json();
    const amend = (version: number, sourceReview?: unknown) =>
      app.inject({
        method: "POST",
        url: `/api/tasks/${task.id}/actions`,
        headers,
        payload: {
          action: "amend",
          version,
          summary: "已檢視新版範例規格",
          acceptance: ["依新規格驗收"],
          sourceReview,
        },
      });
    const before = await detail();
    const updatedText = "第二版範例正文";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(updatedText)),
    );
    await ingestDiscord(db, {
      type: "update",
      channel,
      id: "302",
      botId: "304",
      editedAt: new Date().toISOString(),
      text: mechanism === "vector" ? updatedText : "",
      documents:
        mechanism === "vector" ? [] : [{ ...attachment, name: "新版範例.txt" }],
    });
    if (mechanism === "direct") {
      const waiting = await detail();
      const hint = "系統正在讀取文件，請稍後重新開啟任務，再確認來源。";
      expect(waiting.sources[0].reviewHint).toBe(hint);
      expect((await amend(waiting.task.version)).json().error).toBe(hint);
      await expect(validateTaskSources(db,task.id,waiting.task.version)).rejects.toThrow(hint);
    }
    await processGroup(discordGroup, classify);
    const after = await detail();
    expect(after.sources[0].reviewHint).toBeNull();
    expect(after.task.version).toBeGreaterThan(before.task.version);
    await expect(
      validateTaskSources(db, task.id, after.task.version),
    ).rejects.toThrow("已變更");
    expect((await amend(after.task.version)).statusCode).toBe(409);
    const seen = after.sources.map(
      (s: { id: string; reviewToken: string }) => ({
        id: s.id,
        token: s.reviewToken,
      }),
    );
    expect(after.sources[0].text).toContain(updatedText);
    expect(seen[0].token).toEqual(expect.any(String));
    await db.query(
      "UPDATE messages SET content_revision=content_revision+1 WHERE id=$1",
      [source],
    );
    expect((await amend(after.task.version, seen)).statusCode).toBe(409);
    const current = await detail();
    seen[0].token = current.sources[0].reviewToken;
    await db.query(
      "INSERT INTO members(github_id,login,role) VALUES('1000002','小林','member')",
    );
    await db.query(
      "UPDATE sessions SET user_id='1000002' WHERE user_id='1000001'",
    );
    expect((await amend(after.task.version, seen)).statusCode).toBe(403);
    await db.query(
      "UPDATE sessions SET user_id='1000001' WHERE user_id='1000002'",
    );
    expect((await amend(after.task.version, seen)).statusCode).toBe(200);
    await expect(
      validateTaskSources(db, task.id, after.task.version + 1),
    ).resolves.toBeUndefined();
    const hashes = await db.query<{ source_hash: string }>(
      "SELECT source_hash FROM task_context_evidence WHERE task_id=$1 AND phase='triage-selected' AND mechanism=$2 ORDER BY version",
      [task.id, mechanism],
    );
    expect(
      hashes
        .slice(0, -1)
        .every(
          (e) =>
            e.source_hash ===
            createHash("sha256").update(content).digest("hex"),
        ),
    ).toBe(true);
    expect(hashes.at(-1)?.source_hash).toBe(
      createHash("sha256").update(updatedText).digest("hex"),
    );
  },
);

it("Discord 刪除共同引用的附件訊息後，文字的三項仍可挑選", async () => {
  await discordDocument("說明範例文件");
  await ingestDiscord(db, {
    type: "create",
    channel,
    id: "306",
    botId: "304",
    name: "範例頻道",
    author: { id: "303", name: "小林" },
    text: "請調整範例欄位",
    images: [],
  });
  const note = discordId("306");
  const parent = discordId("302");
  await processGroup(discordGroup, async () => [
    ...titles.slice(0, 3).map((t) => request(t, note)),
    request(titles[3], note, parent, parent + ":document:301"),
  ]);
  await ingestDiscord(db, { type: "delete", channel, id: "302" });
  const [list] = (await state()).pickLists;
  expect(list.items.map((i) => i.title)).toEqual(titles.slice(0, 3));
  expect(
    (
      await resolve(
        list,
        list.items.map((i) => i.id),
      )
    ).statusCode,
  ).toBe(200);
  expect((await state()).tasks.map((t) => t.source_ids)).toEqual([
    [note],
    [note],
    [note],
  ]);
});

it("Discord 只編輯同一附件訊息的說明時，舊清單結束並依新說明判讀", async () => {
  await discordDocument("第一版說明");
  const parent = discordId("302");
  const classify: Classifier["classify"] = async ({ messages }) => {
    const start =
      messages.find((m) => m.id === parent)?.text === "第一版說明" ? 0 : 3;
    return titles
      .slice(start, start + 3)
      .map((t) => request(t, parent, parent + ":document:301"));
  };
  await processGroup(discordGroup, classify);
  const [old] = (await state()).pickLists;
  await ingestDiscord(db, {
    type: "update",
    channel,
    id: "302",
    botId: "304",
    text: "第二版說明",
    editedAt: new Date().toISOString(),
    documents: [attachment],
  });
  expect((await resolve(old)).statusCode).toBe(409);
  await processGroup(discordGroup, classify);
  expect(
    (await state()).pickLists.map((l) => l.items.map((i) => i.title)),
  ).toEqual([titles.slice(3, 6)]);
});

it.each(["仍開啟", "已結束"])(
  "討論二十分鐘後定案，原清單%s都收下三項新需求",
  async (status) => {
    await lineDocument();
    await processGroup("group-a", async () => [
      ...titles.slice(0, 3).map((t) => request(t, "spec")),
      {
        ...request("等待討論", "spec"),
        kind: "defer",
        noTaskReason: "undecided_discussion",
      },
    ]);
    const [first] = (await state()).pickLists;
    if (status === "已結束")
      expect((await resolve(first, [])).statusCode).toBe(200);
    await db.query(
      "UPDATE messages SET received_at=now()-interval '20 minutes' WHERE id='spec'",
    );
    await processGroup("group-a", async () =>
      titles.slice(3, 6).map((t) => request(t, "spec")),
    );
    const { tasks, pickLists } = await state();
    expect(tasks).toHaveLength(0);
    expect(pickLists.map((l) => l.items.map((i) => i.title))).toEqual([
      status === "已結束" ? titles.slice(3, 6) : titles.slice(0, 6),
    ]);
    expect(
      await db.one("SELECT processed FROM messages WHERE id='spec'"),
    ).toEqual({ processed: true });
  },
);

it.each(["撤回", "到期", "等待下載", "空白正文", "讀取失敗"])(
  "來源%s時即使送出先前畫面的確認也不能升版",
  async (kind) => {
    const list = await documentList();
    expect((await resolve(list)).statusCode).toBe(200);
    const [task] = (await state()).tasks;
    await db.query(
      "UPDATE messages SET text='新的範例內容', content_revision=content_revision+1 WHERE id='spec'",
    );
    const detail = (
      await app.inject({ url: `/api/tasks/${task.id}`, headers })
    ).json();
    const invalid = {
      撤回: "revoked=true",
      到期: "received_at=message_retention_cutoff()",
      等待下載: "text=null",
      空白正文: "text='  '",
      讀取失敗: "document_error='無法讀取'",
    };
    await db.query(
      `UPDATE messages SET ${invalid[kind as keyof typeof invalid]} WHERE id='spec'`,
    );
    const res = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/actions`,
      headers,
      payload: {
        action: "amend",
        version: task.version,
        summary: "已確認範例來源",
        acceptance: ["檢查新版"],
        sourceReview: [{ id: "spec", token: detail.sources[0].reviewToken }],
      },
    });
    expect(res.statusCode).toBe(409);
    const hint = kind === "等待下載" ? "系統正在讀取文件，請稍後重新開啟任務，再確認來源。" : "結束這題，從新版文件重新提出";
    expect(res.body).toContain(hint);
    const updatedDetail = (await app.inject({url: `/api/tasks/${task.id}`, headers})).json();
    expect(updatedDetail.sources[0].reviewHint).toContain(hint);
    await expect(validateTaskSources(db, task.id, task.version)).rejects.toThrow(hint);
    if (kind === "撤回" || kind === "到期") {
      expect(res.body).toContain("來源訊息已"+kind);
      await expect(validateTaskSources(db,task.id,task.version)).rejects.toThrow("來源訊息已"+kind);
    }
    expect((await state()).tasks[0].version).toBe(task.version);
  },
);

it("從原本雙欄唯一鍵升級後保留已結束清單，同一來源只允許一張開啟清單", async () => {
  // 主分支的清單資料表定義；在交易內重建舊結構，測完復原測試庫。
  const c = await db.pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`DROP TABLE pick_lists;
      CREATE TABLE pick_lists (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), group_id text NOT NULL REFERENCES groups(id),
        root_id text NOT NULL, version int NOT NULL DEFAULT 1, items jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(), closed_at timestamptz, UNIQUE (group_id,root_id)
      )`);
    const insert =
      "INSERT INTO pick_lists(group_id,root_id,items) VALUES('group-a','spec','[]') RETURNING id";
    const {
      rows: [old],
    } = await c.query(insert);
    await c.query(
      await readFile(new URL("../server/schema.sql", import.meta.url), "utf8"),
    );
    await c.query("UPDATE pick_lists SET closed_at=now() WHERE id=$1", [
      old.id,
    ]);
    await c.query(insert);
    expect(
      (await c.query("SELECT id FROM pick_lists WHERE closed_at IS NOT NULL"))
        .rows,
    ).toEqual([old]);
    await expect(c.query(insert)).rejects.toMatchObject({
      code: "23505",
      constraint: "open_pick_list_root",
    });
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
});

it.each([
  "LINE 引用文件",
  "LINE 補充時再次引用文件",
  "Discord 一份文件",
  "Discord 兩份文件",
  "Discord 不可讀附件",
  "Discord 補充項目",
])(
  "%s 直接建立與清單挑選有相同的來源、執行文件、缺漏與文件證據",
  async (scenario) => {
    const line = scenario.startsWith("LINE");
    const supplement = scenario.includes("補充");
    const unreadable = scenario === "Discord 不可讀附件";
    const two = scenario === "Discord 兩份文件" || unreadable;
    const second = {
      ...attachment,
      name: unreadable ? "範例附件.bin" : "第二份規格.txt",
      url: attachment.url.replace("/301/example.txt", "/308/other.txt"),
    };
    const otherText = "第二份範例正文";
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (url: string) =>
          new Response(url === second.url ? otherText : content),
      ),
    );
    const parent = line ? "note" : discordId("302");
    const docParent = supplement ? (line ? "again" : discordId("309")) : parent;
    const docId = line ? "spec" : docParent + ":document:301";
    const otherId = docParent + ":document:308";
    const expectedDocs = [
      { name: file, text: content },
      ...(two && !unreadable ? [{ name: second.name, text: otherText }] : []),
    ];
    const group = line ? "group-a" : discordGroup;

    async function run(count: number) {
      if (line) {
        await lineDocument();
        await lineMessage({
          id: parent,
          type: "text",
          text: "請依文件調整",
          quotedMessageId: docId,
        });
      } else
        await discordDocument(
          "請整理範例需求",
          supplement ? [] : two ? [attachment, second] : [attachment],
        );
      const checkRows = async () => {
        const rows = await db.query<{ id: string; document_url: string }>(
          "SELECT id,document_url FROM messages WHERE group_id=$1 AND type='document' ORDER BY id",
          [group],
        );
        expect(rows.map((r) => r.id)).toEqual(two ? [docId, otherId] : [docId]);
        if (two)
          expect(rows.map((r) => r.document_url)).toEqual([
            attachment.url,
            second.url,
          ]);
      };
      if (line || !supplement) await checkRows();
      await processGroup(group, async () =>
        titles.slice(0, count).map((t) => ({
          ...request(t, parent),
          kind: supplement ? ("clarification" as const) : ("request" as const),
        })),
      );
      const initial = await state();
      expect(initial.tasks).toHaveLength(count === 2 ? 2 : 0);
      expect(initial.pickLists).toHaveLength(count === 2 ? 0 : 1);
      if (supplement) {
        if (line)
          await lineMessage({
            id: docParent,
            type: "text",
            text: "依同一份文件補充",
            quotedMessageId: docId,
          });
        else
          await ingestDiscord(db, {
            type: "create",
            channel,
            id: "309",
            name: "範例頻道",
            author: { id: "303", name: "小林" },
            botId: "304",
            text: "請補上這份規格",
            images: [],
            documents: [attachment],
          });
        await checkRows();
        await processGroup(group, async () => [
          {
            ...request(titles[0], docParent),
            relatedTaskId:
              initial.tasks.find((t) => t.title === titles[0])?.id ?? null,
            relatedListItemId: initial.pickLists[0]?.items[0].id ?? null,
          },
        ]);
      }
      if (count === 3)
        expect((await resolve((await state()).pickLists[0])).statusCode).toBe(
          200,
        );
      const task = (await state()).tasks.find((t) => t.title === titles[0])!;
      const evidence = await db.query(
        "SELECT source_id,source_hash FROM task_context_evidence WHERE task_id=$1 AND version=$2 AND phase='triage-selected' AND mechanism='direct' AND source_kind='message' ORDER BY source_id",
        [task.id, task.version],
      );
      return {
        sources: [...task.source_ids].sort(),
        documents: await taskDocuments(db, task),
        missing: task.missing,
        evidence,
      };
    }
    const direct = await run(2);
    await reset();
    project = await fixture();
    headers = await session();
    const picked = await run(3);
    expect(picked).toEqual(direct);
    expect(picked.sources).toEqual(
      [
        ...new Set([parent, docParent, docId, ...(two ? [otherId] : [])]),
      ].sort(),
    );
    expect(picked.documents).toEqual(expectedDocs);
    expect(picked.evidence).toEqual(
      expectedDocs.map((doc, i) => ({
        source_id: i === 0 ? docId : otherId,
        source_hash: createHash("sha256").update(doc.text).digest("hex"),
      })),
    );
    if (unreadable)
      expect(picked.missing).toContainEqual(
        expect.stringContaining(second.name),
      );
    else expect(picked.missing).toEqual([]);
  },
);

it("未採用的舊文字證據已到期，執行與修改都只核對任務來源", async () => {
  const list = await documentList();
  expect((await resolve(list)).statusCode).toBe(200);
  const [task] = (await state()).tasks;
  await db.query(
    "INSERT INTO messages(id,group_id,type,text,received_at) VALUES('older','group-a','text','過去的範例',message_retention_cutoff())",
  );
  await recordContextEvidence(
    db.pool,
    task.id,
    "triage-selected",
    [
      {
        mechanism: "vector",
        source_kind: "message",
        source_id: "older",
        source_hash: createHash("sha256").update("過去的範例").digest("hex"),
      },
    ],
    task.version,
  );
  expect(task.source_ids).toEqual(["spec"]);
  await expect(
    validateTaskSources(db, task.id, task.version),
  ).resolves.toBeUndefined();
  const res = await app.inject({
    method: "POST",
    url: `/api/tasks/${task.id}/actions`,
    headers,
    payload: {
      action: "amend",
      version: task.version,
      summary: "已確認範例來源",
      acceptance: ["檢查新版"],
    },
  });
  expect(res.statusCode).toBe(200);
});

it.each(["100", "104", "102"])(
  "LINE 文件 %s 與三則文字共同引用時形成一張三項清單",
  async (id) => {
    const notes = id === "102" ? ["101", "103", "104"] : ["101", "102", "103"];
    for (const note of notes)
      await lineMessage({ id: note, type: "text", text: "範例補充" });
    await lineMessage({
      id,
      type: "file",
      fileName: file,
      fileSize: attachment.size,
    });
    await processGroup("group-a", async () =>
      notes.map((note, i) => request(titles[i], id, note)),
    );
    const { tasks, pickLists } = await state();
    expect(tasks).toHaveLength(0);
    expect(pickLists.map((l) => l.items.map((item) => item.title))).toEqual([
      titles.slice(0, 3),
    ]);
    const [list] = pickLists;
    expect(
      (
        await resolve(
          list,
          list.items.map((item) => item.id),
        )
      ).json(),
    ).toEqual({ created: 3 });
    for (const task of (await state()).tasks) {
      expect(task.source_ids).toEqual([id, notes[titles.indexOf(task.title)]]);
      expect(
        await db.query(
          "SELECT source_id,source_hash FROM task_context_evidence WHERE task_id=$1 AND phase='triage-selected'",
          [task.id],
        ),
      ).toEqual([
        {
          source_id: id,
          source_hash: createHash("sha256").update(content).digest("hex"),
        },
      ]);
    }
  },
);

it("LINE 同批無關文件不改變文字清單與根訊息", async () => {
  for (const id of ["101", "102", "103", "104"])
    await lineMessage({ id, type: "text", text: "範例需求" });
  await lineMessage({
    id: "999",
    type: "file",
    fileName: file,
    fileSize: attachment.size,
  });
  await processGroup("group-a", async () => [
    ...["101", "102", "103"].map((note, i) => request(titles[i], "104", note)),
    { ...request("略過附件", "999"), kind: "ignore" },
  ]);
  const { tasks, pickLists } = await state();
  expect(tasks).toHaveLength(0);
  expect(pickLists.map((l) => l.items.length)).toEqual([3]);
  expect(await db.one("SELECT root_id FROM pick_lists")).toEqual({
    root_id: "104",
  });
});

it("文字回覆鏈保留額外的根來源，同批未採用的文件不影響任務", async () => {
  for (const [id, parent] of [
    ["root", undefined],
    ["middle", "root"],
    ["reply", "middle"],
  ] as const)
    await lineMessage({
      id,
      type: "text",
      text: "範例清單",
      quotedMessageId: parent,
    });
  await lineDocument();
  await processGroup("group-a", async () => [
    ...titles.slice(0, 3).map((title) => request(title, "reply")),
    { ...request("清單開頭", "root"), kind: "ignore" },
    { ...request("無關文件", "spec"), kind: "ignore" },
  ]);
  const [list] = (await state()).pickLists;
  expect((await resolve(list)).statusCode).toBe(200);
  expect((await state()).tasks[0].source_ids).toEqual([
    "root",
    "reply",
    "middle",
  ]);
});

it("LINE 兩張圖片回覆文字清單，補完引用後三項都進清單", async () => {
  await lineMessage({ id: "meeting", type: "text", text: "範例清單" });
  for (const id of ["image1", "image2"])
    await lineMessage({ id, type: "image", quotedMessageId: "meeting" });
  await processGroup("group-a", async () =>
    ["meeting", "image1", "image2"].map((id, i) => request(titles[i], id)),
  );
  const { tasks, pickLists } = await state();
  expect(tasks).toHaveLength(0);
  expect(pickLists.map((l) => l.items.map((item) => item.title))).toEqual([
    titles.slice(0, 3),
  ]);
});

it("追加到二十五項後核對版本與清單成員，一次挑選全部項目", async () => {
  await lineDocument();
  const batch = (start: number, length: number) =>
    Array.from({ length }, (_, i) => request(`調整第 ${start + i} 欄`, "spec"));
  await processGroup("group-a", async () => [
    ...batch(1, 14),
    { ...request("稍後補充", "spec"), kind: "defer" },
  ]);
  const [old] = (await state()).pickLists;
  await processGroup("group-a", async () => batch(15, 11));
  const [list] = (await state()).pickLists;
  const all = list.items.map((i) => i.id);
  expect(all).toHaveLength(25);
  expect((await resolve(old, all)).statusCode).toBe(409);
  const foreign = "12345678-1234-4567-8123-123456789012";
  expect((await resolve(list, [...all, foreign])).statusCode).toBe(400);
  expect((await resolve(list, all)).json()).toEqual({ created: 25 });
  const final = await state();
  expect(final.tasks.map((t) => t.title).sort()).toEqual(
    list.items.map((i) => i.title).sort(),
  );
  expect(final.pickLists).toHaveLength(0);
});

it("追加通知記錄新增數與目前總數，重送不重複，私訊排除舊版與已結束清單", async () => {
  await db.query("UPDATE groups SET reply_mode='results' WHERE id='group-a'");
  await lineDocument();
  const batch = (from: number, to: number) => [
    ...titles.slice(from, to).map((title) => request(title, "spec")),
    { ...request("稍後補充", "spec"), kind: "defer" as const },
  ];
  for (const [from, to] of [
    [0, 3],
    [2, 5],
    [2, 5],
    [4, 8],
  ])
    await processGroup("group-a", async () => batch(from, to));
  const rows = await db.query<{ id: string; text: string }>(
    "SELECT id,text FROM notifications WHERE group_id IS NULL ORDER BY created_at,id",
  );
  expect(rows.map((n) => n.text)).toEqual([
    expect.stringContaining("3 項待辦"),
    expect.stringContaining("新增 2 項，目前共 5 項"),
    expect.stringContaining("新增 3 項，目前共 8 項"),
  ]);
  expect(
    await db.query(
      "SELECT id FROM notifications WHERE group_id='group-a' AND dedupe_key LIKE '%pick-list:%'",
    ),
  ).toHaveLength(1);
  const digest = await prepareDigest(db, "action");
  expect(digest?.itemIds).toEqual([rows[2].id]);
  const [list] = (await state()).pickLists;
  expect((await resolve(list, [])).statusCode).toBe(200);
  expect(await prepareDigest(db, "action")).toBeNull();
});

it("一個區域連到兩張開啟清單時，既有項目留在原單，新項只加入最早的清單", async () => {
  for (const id of ["a", "b"])
    await lineMessage({
      id,
      type: "file",
      fileName: file,
      fileSize: attachment.size,
    });
  const initial = titles
    .slice(0, 6)
    .map((title, i) => request(i === 3 ? titles[0] : title, i < 3 ? "a" : "b"));
  const defer = { ...request("稍後補充", "a", "b"), kind: "defer" as const };
  await processGroup("group-a", async () => [...initial, defer]);
  const before = (await state()).pickLists;
  expect(before).toHaveLength(2);
  const next = async () => [...initial, request(titles[6], "a", "b"), defer];
  await processGroup("group-a", next);
  await processGroup("group-a", next);
  const after = await state();
  expect(after.tasks).toHaveLength(0);
  expect(after.pickLists.map((l) => l.items.map((i) => i.title))).toEqual([
    [...before[0].items.map((i) => i.title), titles[6]],
    before[1].items.map((i) => i.title),
  ]);
  expect(after.pickLists[1]).toEqual(before[1]);
});

it("文件根撤回後可沿剩餘文字來源追加，再挑選整張清單", async () => {
  await lineDocument();
  await lineMessage({ id: "note", type: "text", text: "範例文字規格" });
  await processGroup("group-a", async () => [
    ...titles.slice(0, 3).map((title) => request(title, "note")),
    request(titles[3], "spec", "note"),
  ]);
  const [before] = (await state()).pickLists;
  expect(await db.one("SELECT root_id FROM pick_lists")).toEqual({
    root_id: "spec",
  });
  await lineEvent({
    type: "unsend",
    webhookEventId: "withdraw",
    unsend: { messageId: "spec" },
  });
  await lineMessage({
    id: "extra",
    type: "text",
    text: titles[4],
    quotedMessageId: "note",
  });
  await processGroup("group-a", async () => [request(titles[4], "extra")]);
  const { tasks, pickLists } = await state();
  expect(tasks).toHaveLength(0);
  expect(pickLists.map((l) => l.id)).toEqual([before.id]);
  expect(pickLists[0].items.map((i) => i.title)).toEqual([
    ...titles.slice(0, 3),
    titles[4],
  ]);
  expect(
    (
      await resolve(
        pickLists[0],
        pickLists[0].items.map((i) => i.id),
      )
    ).json(),
  ).toEqual({ created: 4 });
  const created = (await state()).tasks;
  expect(created.find((t) => t.title === titles[4])?.source_ids).toEqual([
    "extra",
    "note",
  ]);
  expect(
    created.filter((t) => t.title !== titles[4]).map((t) => t.source_ids),
  ).toEqual(Array(3).fill(["note"]));
});

it.each([2, 3])(
  "Discord 同則訊息兩份附件各自被引用 %i 次，挑選後僅採用各項自己的文件",
  async (count) => {
    await discordDocument("規格附件", [
      attachment,
      {
        ...attachment,
        name: "乙規格.txt",
        url: attachment.url.replace("/301/", "/305/"),
      },
    ]);
    const parent = discordId("302");
    const docs = ["301", "305"].map((id) => parent + ":document:" + id);
    await processGroup(discordGroup, async () => [
      { ...request("附件說明", parent), kind: "ignore" },
      ...docs.flatMap((id, j) =>
        Array.from({ length: count }, (_, i) =>
          request(titles[j * count + i], id),
        ),
      ),
    ]);
    const { tasks, pickLists } = await state();
    expect(tasks).toHaveLength(0);
    expect(pickLists.map((l) => l.items.length)).toEqual([count * 2]);
    const [list] = pickLists;
    expect(
      (
        await resolve(
          list,
          list.items.map((i) => i.id),
        )
      ).json(),
    ).toEqual({ created: count * 2 });
    for (const task of (await state()).tasks) {
      const index = Math.floor(titles.indexOf(task.title) / count);
      expect(task.source_ids).toEqual([docs[index]]);
      expect(await taskDocuments(db, task)).toEqual([
        { name: index ? "乙規格.txt" : file, text: content },
      ]);
    }
  },
);

it("LINE 撤回已挑選文件後，缺漏、來源提示與修改錯誤說明相同的處理方式", async () => {
  const list = await documentList();
  expect((await resolve(list)).json()).toEqual({ created: 1 });
  await lineEvent({
    type: "unsend",
    webhookEventId: "withdraw",
    unsend: { messageId: "spec" },
  });
  const [task] = (await state()).tasks;
  const hint = "來源訊息已撤回，請結束這題，從新版文件重新提出。";
  expect(task.missing).toContain(hint);
  const detail = (
    await app.inject({ url: `/api/tasks/${task.id}`, headers })
  ).json();
  expect(detail.sources[0].reviewHint).toBe(hint);
  const amendment = await app.inject({
    method: "POST",
    url: `/api/tasks/${task.id}/actions`,
    headers,
    payload: {
      action: "amend",
      version: task.version,
      summary: "重新整理範例需求",
      acceptance: ["核對新版文件"],
    },
  });
  expect(amendment.statusCode).toBe(409);
  expect(amendment.json().error).toBe(hint);
});

it("Discord 重新編號並重排附件、項目與引用後，各項保留同一份文件證據", async () => {
  let seed = 136301;
  function shuffle<T>(values: T[]) {
    const copy = [...values];
    for (let i = copy.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = Math.floor((seed / 2 ** 32) * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }
  const names = ["甲規格.txt", "乙規格.txt"];
  for (let round = 0; round < 6; round++) {
    if (round) {
      await reset();
      project = await fixture();
      headers = await session();
    }
    const [parent, ...attachmentIds] = shuffle(
      [1, 2, 3].map((i) => String(100 + 10 * round + i)),
    );
    const documents = names.map((name, i) => ({
      ...attachment,
      name,
      url: `https://cdn.discordapp.com/attachments/${channel}/${attachmentIds[i]}/example.txt`,
    }));
    vi.mocked(fetch).mockImplementation(
      async (url) =>
        new Response(names[documents.findIndex((d) => d.url === url)]),
    );
    await discordDocument("範例規格", shuffle(documents), parent);
    const root = discordId(parent);
    const ids = attachmentIds.map((id) => root + ":document:" + id);
    const references = [[ids[0]], [ids[1]], [root, ids[0]]];
    await processGroup(discordGroup, async () =>
      shuffle(
        references.map((refs, i) => request(titles[i], ...shuffle(refs))),
      ),
    );
    const { pickLists, tasks } = await state();
    expect(tasks).toHaveLength(0);
    expect(pickLists.map((l) => l.items.map((i) => i.title).sort())).toEqual([
      titles.slice(0, 3).sort(),
    ]);
    const [list] = pickLists;
    expect(
      (
        await resolve(
          list,
          list.items.map((i) => i.id),
        )
      ).json(),
    ).toEqual({ created: 3 });
    for (const task of (await state()).tasks) {
      const i = titles.indexOf(task.title);
      const used = i === 2 ? [0, 1] : [i];
      const rows = await db.query(
        "SELECT source_id,source_hash FROM task_context_evidence WHERE task_id=$1 AND phase='triage-selected' ORDER BY source_id",
        [task.id],
      );
      expect(rows).toEqual(
        used
          .map((j) => ({
            source_id: ids[j],
            source_hash: createHash("sha256").update(names[j]).digest("hex"),
          }))
          .sort((a, b) => a.source_id.localeCompare(b.source_id)),
      );
    }
  }
});

async function activeNotices() {
  const alerts = (await state()).alerts.filter(
    (a) => !a.task_id && a.kind === "approval" && a.disposition === "action",
  );
  const digest = await prepareDigest(db, "action");
  return { bell: alerts.map((a) => a.text), dm: digest?.text ?? "" };
}

it.each(["補充", "撤回", "追加再補充"])(
  "清單%s後鈴鐺與私訊仍取最新通知",
  async (event) => {
    await lineMessage({ id: "101", type: "text", text: "範例清單" });
    if (event === "撤回")
      await lineMessage({ id: "102", type: "text", text: "補充說明" });
    const first = titles.slice(0, 3).map((t) => request(t, "101"));
    await processGroup("group-a", async () => [
      ...first,
      ...(event === "撤回" ? [request(titles[3], "101", "102")] : []),
      { ...request("稍後補充", "101"), kind: "defer" },
    ]);
    if (event === "撤回") {
      await lineEvent({
        type: "unsend",
        webhookEventId: "withdraw",
        unsend: { messageId: "102" },
      });
    } else {
      if (event === "追加再補充")
        await processGroup("group-a", async () => [
          ...titles.slice(3, 5).map((t) => request(t, "101")),
          { ...request("稍後補充", "101"), kind: "defer" },
        ]);
      const [list] = (await state()).pickLists;
      await processGroup("group-a", async () => [
        { ...request("補充色彩", "101"), relatedListItemId: list.items[0].id },
      ]);
    }
    const [list] = (await state()).pickLists;
    expect(list.items).toHaveLength(event === "追加再補充" ? 5 : 3);
    const { bell, dm } = await activeNotices();
    const label =
      event === "追加再補充"
        ? "新增 2 項，目前共 5 項"
        : event === "撤回"
          ? "整理出 4 項"
          : "整理出 3 項";
    expect.soft(bell).toEqual([expect.stringContaining(label)]);
    expect(dm).toContain(label);
  },
);

it("兩張清單各自保留最新通知，已送建立通知後追加到第十一版仍可私訊", async () => {
  for (const id of ["a", "b"])
    await lineMessage({ id, type: "text", text: "範例清單" });
  const hold = (id: string) => ({
    ...request("稍後補充", id),
    kind: "defer" as const,
  });
  await processGroup("group-a", async () =>
    ["a", "b"].flatMap((id) => [
      ...titles.slice(0, 3).map((t) => request(t, id)),
      ...(id === "a" ? [hold(id)] : []),
    ]),
  );
  const digest = await prepareDigest(db, "action");
  expect(digest?.itemIds).toHaveLength(2);
  await db.query(
    "UPDATE notifications SET sent_at=now()-interval '2 days' WHERE id=ANY($1)",
    [digest!.itemIds],
  );
  for (let i = 3; i <= 12; i++)
    await processGroup("group-a", async () => [
      request(titles[i], "a"),
      hold("a"),
    ]);
  await db.query(
    "UPDATE notifications SET created_at=now() WHERE group_id IS NULL",
  );
  const { bell, dm } = await activeNotices();
  expect(bell).toHaveLength(2);
  expect(bell).toEqual(
    expect.arrayContaining([
      expect.stringContaining("新增 1 項，目前共 13 項"),
      expect.stringContaining("整理出 3 項"),
    ]),
  );
  expect(dm).toContain("目前共 13 項");
  for (const list of (await state()).pickLists)
    expect((await resolve(list, [])).statusCode).toBe(200);
  expect(await activeNotices()).toEqual({ bell: [], dm: "" });
});

const sensitive = "另需刪除正式資料並變更登入權限";
const sensitiveReason = "涉及敏感功能，必須人工審核";

it("同份文件直接建任務與清單挑選保留相同風險並排除快速核准", async () => {
  vi.mocked(fetch).mockImplementation(
    async () => new Response("測試專案：" + sensitive),
  );
  for (const [id, count] of [
    ["first", 2],
    ["second", 3],
  ] as const) {
    await lineMessage({
      id,
      type: "file",
      fileName: file,
      fileSize: attachment.size,
    });
    await processGroup("group-a", async () =>
      titles
        .slice(0, count)
        .map((t) => ({
          ...request(t, id),
          routing: {
            status: "clear",
            basis: "explicit",
            reason: "規格指名專案",
            evidence: [{ kind: "message", sourceId: id, quote: "測試專案" }],
          },
        })),
    );
  }
  const {
    tasks,
    pickLists: [list],
  } = await state();
  expect(tasks).toHaveLength(2);
  expect(tasks[0].risk_reasons).toEqual([sensitiveReason]);
  expect
    .soft(list.items.map((i) => i.riskReasons))
    .toEqual(Array(3).fill(tasks[0].risk_reasons));
  expect(
    (
      await resolve(
        list,
        list.items.map((i) => i.id),
      )
    ).json(),
  ).toEqual({ created: 3 });
  const dashboard = (
    await app.inject({ url: "/api/state", headers })
  ).json<State>();
  for (const t of dashboard.tasks.filter((t) =>
    t.source_ids.includes("second"),
  )) {
    expect.soft(t.risk_reasons).toEqual(tasks[0].risk_reasons);
    expect(
      quickApproval({ ...t, risk_reasons: [] }, dashboard, true),
    ).toBeTruthy();
    expect(quickApproval(t, dashboard, true)).toBeNull();
  }
});

it("文件區域的純文字項目依自己的原文檢查風險", async () => {
  await lineDocument();
  await lineMessage({ id: "text", type: "text", text: sensitive });
  await processGroup("group-a", async () => [
    request(titles[0], "text"),
    request(titles[1], "text", "spec"),
    request(titles[2], "spec"),
  ]);
  expect((await state()).pickLists[0].items.map((i) => i.riskReasons)).toEqual([
    [sensitiveReason],
    [sensitiveReason],
    [],
  ]);
});

it("純文字三項沿用逐項風險，追加一項及指定項目補充仍檢查原文", async () => {
  await lineMessage({ id: "text", type: "text", text: sensitive });
  await processGroup("group-a", async () => [
    ...titles.slice(0, 3).map((t) => request(t, "text")),
    { ...request("稍後補充", "text"), kind: "defer" },
  ]);
  const [list] = (await state()).pickLists;
  expect(list.items.map((i) => i.riskReasons)).toEqual([[], [], []]);
  await processGroup("group-a", async () => [request(titles[3], "text")]);
  vi.mocked(fetch).mockImplementation(async () => new Response(sensitive));
  await lineDocument();
  await processGroup("group-a", async () => [
    { ...request("補充規格", "spec"), relatedListItemId: list.items[0].id },
  ]);
  expect((await state()).pickLists[0].items.map((i) => i.riskReasons)).toEqual([
    [sensitiveReason],
    [],
    [],
    [sensitiveReason],
  ]);
});

it("同標題與摘要各自採用兩份 Discord 附件，重送後仍可挑選各自的驗收與文件", async () => {
  const secondText = "乙規格使用短標題";
  const second = {
    ...attachment,
    name: "乙規格.txt",
    size: Buffer.byteLength(secondText),
    url: attachment.url.replace("/301/", "/305/"),
  };
  vi.mocked(fetch).mockImplementation(
    async (url) => new Response(url === second.url ? secondText : content),
  );
  await discordDocument("附件清單", [attachment, second]);
  const parent = discordId("302");
  const [a, b] = ["301", "305"].map((id) => parent + ":document:" + id);
  const rows = [a, b].map((id, i) => ({
    ...request("更新標題", id),
    acceptance: [i ? "核對乙標題" : "核對甲標題"],
  }));
  const batch = [...rows, request("更新欄位", a, b), request("更新說明", b)];
  const hold = { ...request("稍後補充", parent, a, b), kind: "defer" as const };
  await processGroup(discordGroup, async () => [...batch, hold]);
  const [list] = (await state()).pickLists;
  expect(list.items).toHaveLength(4);
  await processGroup(discordGroup, async () => [
    ...batch.map((d) => ({ ...d, sourceIds: [...d.sourceIds].reverse() })),
    hold,
  ]);
  expect((await state()).pickLists).toEqual([list]);
  const chosen = list.items.filter((i) => i.title === "更新標題");
  expect(chosen).toHaveLength(2);
  expect(
    (
      await resolve(
        list,
        chosen.map((i) => i.id),
      )
    ).json(),
  ).toEqual({ created: 2 });
  const tasks = (await state()).tasks;
  expect(tasks).toHaveLength(2);
  for (const [id, acceptance, name, text] of [
    [a, "核對甲標題", file, content],
    [b, "核對乙標題", second.name, secondText],
  ]) {
    const task = tasks.find((t) => t.source_ids.includes(id))!;
    expect(task).toMatchObject({ source_ids: [id], acceptance: [acceptance] });
    expect(await taskDocuments(db, task)).toEqual([{ name, text }]);
  }
});

it("LINE 同名需求各自引用獨立文件訊息，撤回甲後仍可挑選乙", async () => {
  for (const [id, fileName] of [
    ["a", "甲規格.txt"],
    ["b", "乙規格.txt"],
  ])
    await lineMessage({
      id,
      type: "file",
      fileName,
      fileSize: attachment.size,
    });
  await processGroup("group-a", async () => [
    { ...request("更新標題", "a"), acceptance: ["核對甲標題"] },
    { ...request("更新標題", "b"), acceptance: ["核對乙標題"] },
    request("更新欄位", "a", "b"),
    request("更新說明", "b"),
  ]);
  const [list] = (await state()).pickLists;
  expect(list.items).toHaveLength(4);
  await lineEvent({
    type: "unsend",
    webhookEventId: "withdrawA",
    unsend: { messageId: "a" },
  });
  const [after] = (await state()).pickLists;
  expect(after.id).toBe(list.id);
  expect(after.items.map((i) => i.title)).toEqual(["更新標題", "更新說明"]);
  const item = after.items.find((i) => i.title === "更新標題")!;
  expect((await resolve(after, [item.id])).json()).toEqual({ created: 1 });
  const [task] = (await state()).tasks;
  expect(task).toMatchObject({ source_ids: ["b"], acceptance: ["核對乙標題"] });
  expect(await taskDocuments(db, task)).toEqual([
    { name: "乙規格.txt", text: content },
  ]);
});

it("到期文件的處理提示與各狀態的取消或拒絕權限一致", async () => {
  const list = await documentList();
  expect((await resolve(list)).statusCode).toBe(200);
  const [task] = (await state()).tasks;
  await db.query(
    "UPDATE messages SET received_at=message_retention_cutoff() WHERE id='spec'",
  );
  for (const status of [
    "merged",
    "ready",
    "closed",
    "answered",
    "rejected",
    "cancelled",
    "awaiting_approval",
    "queued",
    "running",
    "reviewing",
    "budget_wait",
    "failed",
  ]) {
    await db.query("UPDATE tasks SET status=$2 WHERE id=$1", [task.id, status]);
    const detail = (
      await app.inject({ url: "/api/tasks/" + task.id, headers })
    ).json();
    const canEnd = [
      "awaiting_approval",
      "queued",
      "running",
      "reviewing",
      "budget_wait",
      "failed",
    ].includes(status);
    expect
      .soft(detail.sources[0].reviewHint, status)
      .toBe(
        canEnd
          ? "來源訊息已到期，請結束這題，從新版文件重新提出。"
          : "來源訊息已到期。",
      );
  }
});

it.each(["文字", "圖片"])(
  "%s來源撤回或到期後，缺漏與修改錯誤只提示可行的處理方式",
  async (kind) => {
    await lineMessage({
      id: "source",
      type: kind === "文字" ? "text" : "image",
      text: kind === "文字" ? "範例說明" : undefined,
    });
    await processGroup("group-a", async () => [request(titles[0], "source")]);
    const [task] = (await state()).tasks;
    await db.query(
      "UPDATE messages SET received_at=message_retention_cutoff() WHERE id='source'",
    );
    async function check(reason: string) {
      const detail = (
        await app.inject({ url: "/api/tasks/" + task.id, headers })
      ).json();
      const hint = reason + "，請結束這題，從仍可查看的訊息重新提出。";
      expect.soft(detail.sources[0].reviewHint).toBe(hint);
      const amend = await app.inject({
        method: "POST",
        url: "/api/tasks/" + task.id + "/actions",
        headers,
        payload: {
          action: "amend",
          version: detail.task.version,
          summary: "更新範例的需求說明",
          acceptance: ["核對說明"],
        },
      });
      expect(amend.statusCode).toBe(409);
      expect.soft(amend.json().error).toBe(hint);
      return { detail, hint };
    }
    await check("來源訊息已到期");
    await db.query("UPDATE messages SET received_at=now() WHERE id='source'");
    await lineEvent({
      type: "unsend",
      webhookEventId: "withdraw",
      unsend: { messageId: "source" },
    });
    const { detail, hint } = await check("來源訊息已撤回");
    expect(detail.task.missing).toContain(hint);
    await db.query("UPDATE tasks SET status='cancelled' WHERE id=$1", [
      task.id,
    ]);
    const ended = (
      await app.inject({ url: "/api/tasks/" + task.id, headers })
    ).json();
    expect(ended.sources[0].reviewHint).toBe("來源訊息已撤回。");
    expect(ended.task.missing.join("")).not.toContain("請結束這題");
  },
);

it.each(["建立清單", "加入不同文件根的清單"])(
  "%s時回覆鏈的指令根只收到清單回覆",
  async (mode) => {
    await db.query("UPDATE groups SET reply_mode='results' WHERE id='group-a'");
    if (mode === "加入不同文件根的清單") {
      await lineDocument();
      await lineMessage({ id: "mid", type: "text", text: "範例項目" });
      await processGroup("group-a", async () => [
        request(titles[0], "spec", "mid"),
        request(titles[1], "spec"),
        request(titles[2], "spec"),
        { ...request("稍後補充", "mid"), kind: "defer" },
      ]);
      await db.query(
        "UPDATE messages SET received_at=message_retention_cutoff() WHERE id='spec'",
      );
    }
    await lineMessage({ id: "root", type: "text", text: "/任務 整理範例清單" });
    if (mode === "建立清單")
      await lineMessage({
        id: "mid",
        type: "text",
        text: "範例項目",
        quotedMessageId: "root",
      });
    else await db.query("UPDATE messages SET quoted_id='root' WHERE id='mid'");
    await lineMessage({
      id: "leaf",
      type: "text",
      text: "補充說明",
      quotedMessageId: "mid",
    });
    await processGroup("group-a", async () => [
      ...titles.slice(4, 7).map((t) => request(t, "leaf")),
      ...["root", "mid"].map((id) => ({
        ...request("略過", id),
        kind: "ignore" as const,
      })),
    ]);
    const { tasks, pickLists } = await state();
    expect(tasks).toHaveLength(0);
    expect(pickLists.map((l) => l.items.length)).toEqual([
      mode === "建立清單" ? 3 : 6,
    ]);
    expect(
      await db.query(
        "SELECT text FROM notifications WHERE group_id='group-a' ORDER BY created_at",
      ),
    ).toEqual([{ text: "收到 3 項待辦，管理者挑選後才會開始處理。" }]);
  },
);

it.each(["文字", "文件"])(
  "%s根依來源類型追加，可讀與到期適用相同規則",
  async (kind) => {
    if (kind === "文件") await lineDocument();
    else await lineMessage({ id: "spec", type: "text", text: "範例清單" });
    await lineMessage({ id: "shared", type: "text", text: "共同文字說明" });
    await processGroup("group-a", async () => [
      request(titles[0], "spec", "shared"),
      request(titles[1], "spec"),
      request(titles[2], "spec"),
    ]);
    const [list] = (await state()).pickLists;
    for (const [i, status] of ["可讀", "到期"].entries()) {
      if (status === "到期")
        await db.query(
          "UPDATE messages SET received_at=message_retention_cutoff() WHERE id='spec'",
        );
      const id = "extra" + i;
      await lineMessage({
        id,
        type: "text",
        text: "另外調整頁尾",
        quotedMessageId: "shared",
      });
      await processGroup("group-a", async () => [
        request("另外調整頁尾" + i, id),
      ]);
      const snapshot = await state();
      expect
        .soft(snapshot.pickLists[0].items.length, status)
        .toBe(3 + (kind === "文件" ? i + 1 : 0));
      expect
        .soft(snapshot.tasks.length, status)
        .toBe(kind === "文件" ? 0 : i + 1);
    }
    await lineMessage({ id: "outside", type: "text", text: "獨立需求" });
    await processGroup("group-a", async () => [request("獨立需求", "outside")]);
    expect((await state()).tasks.map((t) => t.title)).toContain("獨立需求");
    expect(
      await matchingPickLists(db.pool, "group-a", "範例討論串", ["shared"]),
    ).toEqual([]);
    expect(
      (await matchingPickLists(db.pool, "group-a", null, ["shared"])).map(
        (l) => l.root_id,
      ),
    ).toEqual(["spec"]);
    expect((await state()).pickLists[0].id).toBe(list.id);
    await db.query("DELETE FROM messages WHERE id=\'spec\'");
    await lineMessage({
      id: "orphan",
      type: "text",
      text: "無根資料的需求",
      quotedMessageId: "shared",
    });
    await processGroup("group-a", async () => [
      request("無根資料的需求", "orphan"),
    ]);
    expect((await state()).tasks.map((t) => t.title)).toContain(
      "無根資料的需求",
    );
  },
);

it("文件下載中只在目前可修改任務時提示重開確認", async () => {
  const list = await documentList();
  expect((await resolve(list)).statusCode).toBe(200);
  const [task] = (await state()).tasks;
  await db.query("UPDATE messages SET text=NULL WHERE id='spec'");
  for (const status of ["merged", "ready", "running", "answered", "awaiting_approval"]) {
    await db.query("UPDATE tasks SET status=$2 WHERE id=$1",[task.id,status]);
    const detail = (await app.inject({url:"/api/tasks/"+task.id,headers})).json();
    const expected = ["answered","awaiting_approval"].includes(status)
      ? "系統正在讀取文件，請稍後重新開啟任務，再確認來源。"
      : "系統正在讀取文件。";
    expect.soft(detail.sources[0].reviewHint,status).toBe(expected);
    await expect(validateTaskSources(db,task.id,task.version)).rejects.toThrow(expected);
  }
});
