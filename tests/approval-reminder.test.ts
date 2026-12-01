import { createHmac } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildApp } from "../server/app.js";
import { discordId } from "../server/chat-platform.js";
import { dashboardAlerts } from "../server/dashboard-alerts.js";
import { ingestDiscord } from "../server/discord.js";
import { flushDiscordNotifications } from "../server/discord-notifications.js";
import { DiscordChatPlatform } from "../server/discord-platform.js";
import { GitHub } from "../server/github.js";
import { flushLinePrivate, prepareDigest } from "../server/line-private.js";
import { LineChatPlatform } from "../server/line-platform.js";
import { approvalNotice } from "../server/project-routing.js";
import type { Task } from "../shared/types.js";
import { dashboardAction, db, fixture, reset } from "./helpers.js";

vi.mock("../server/config.js", async (original) => ({
  ...(await original<typeof import("../server/config.js")>()),
  secrets: () => ({ githubWebhookSecret: "ExampleGithub305" }),
}));
beforeEach(reset);
afterEach(() => vi.restoreAllMocks());
afterAll(() => db.close());

async function pending(notify = true) {
  const project = await fixture();
  const group = discordId("305");
  const source = { id: "306", channel: "305" };
  await ingestDiscord(db, {
    ...source,
    type: "create",
    author: { id: "308", name: "小林" },
    name: "範例群組",
    text: "匯出庫存",
    images: [],
    botId: "307",
  });
  await db.query("UPDATE groups SET enabled=true WHERE id=$1", [group]);
  await db.query(
    "INSERT INTO group_projects(group_id,project_id) VALUES($1,$2)",
    [group, project],
  );
  const task = await db.one<Task>(
    "INSERT INTO tasks(project_id,group_id,title,summary,acceptance,target_branch,source_ids,assumptions,dedupe_key) VALUES($1,$2,'示範報表','匯出庫存','[\"顯示庫存\"]','main',ARRAY[$3::text],'[\"只顯示本月\"]','Example305') RETURNING *",
    [project, group, discordId(source.id)],
  );
  if (notify) await approvalNotice(db.pool, task);
  return task;
}

async function repositoryEvent(action: "deleted" | "renamed") {
  const app = await buildApp(db);
  const payload = JSON.stringify({
    action,
    repository: { id: 305, full_name: "test/repo" },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/webhooks/github",
      payload,
      headers: {
        "content-type": "application/json",
        "x-github-event": "repository",
        "x-github-delivery": action,
        "x-hub-signature-256":
          "sha256=" +
          createHmac("sha256", "ExampleGithub305")
            .update(payload)
            .digest("hex"),
      },
    });
    expect(response.statusCode).toBe(200);
  } finally {
    await app.close();
  }
}

const reload = (task: Task) =>
  db.one<Task>("SELECT * FROM tasks WHERE id=$1", [task.id]);
const amend = (task: Task) =>
  dashboardAction(task.id, "amend", task.version, {
    summary: "顯示本月庫存",
    acceptance: ["有庫存欄位"],
  });
async function notice(task: Task, kind: string, key: string, group?: string) {
  return (
    await db.one<{ id: string }>(
      "INSERT INTO notifications(task_id,group_id,kind,dedupe_key,text) VALUES($1,$2,$3,$4,'示範提醒') RETURNING id",
      [task.id, group ?? null, kind, key],
    )
  ).id;
}

async function checkOnly(task: Task, expected: string[]) {
  const alerts = (await dashboardAlerts(db, true)).filter(
    (row) =>
      row.task_id === task.id &&
      ["approval", "risk", "input_required"].includes(String(row.kind)) &&
      ["inbox", "action"].includes(String(row.disposition)),
  );
  expect.soft(alerts.map((row) => row.id)).toEqual(expected);
  expect((await prepareDigest(db, "action"))?.itemIds ?? []).toEqual(expected);
}

it("連續升版保留最高舊版本，同版依固定順序取一筆，不依建立時間", async () => {
  const task = await pending();
  await amend(task);
  const second = await reload(task);
  await approvalNotice(db.pool, second);
  const risk = await notice(task, "risk", `risk:${task.id}:${second.version}`);
  await amend(second);
  const both = await db.query<{ id: string }>(
    "SELECT id FROM notifications WHERE task_id=$1 AND dedupe_key IN ($2,$3) ORDER BY id DESC",
    [task.id, `approval:${task.id}:2`, `risk:${task.id}:2`],
  );
  expect(both.map((row) => row.id)).toContain(risk);
  await db.query(
    "UPDATE notifications SET created_at=now()+interval '1 second' WHERE task_id=$1 AND dedupe_key=$2",
    [task.id, `approval:${task.id}:1`],
  );
  await checkOnly(task, [both[0].id]);
});

it.each(["空問題", "別的任務鍵", "未來版本", "無法確認版本"])(
  "%s 不得取代仍待核准的舊提醒",
  async (variant) => {
    const task = await pending(false);
    const old = await notice(task, "approval", `approval:${task.id}:1`);
    await amend(task);
    await db.query("UPDATE tasks SET question=$2::jsonb WHERE id=$1", [
      task.id,
      variant === "空問題"
        ? "null"
        : JSON.stringify({ text: "哪個月份？", choices: [] }),
    ]);
    if (variant === "空問題")
      await notice(task, "input_required", `input:${task.id}:2`);
    if (variant === "別的任務鍵")
      await notice(task, "risk", "risk:00000000-0000-4000-8000-000000000002:2");
    if (variant === "未來版本") await notice(task, "risk", `risk:${task.id}:3`);
    if (variant === "無法確認版本")
      await notice(task, "risk", `risk:${task.id}:2:3`);
    await checkOnly(task, [old]);
  },
);

it.each([["核准", "approve"], ["拒絕", "reject"], ["取消", "cancel"]])(
  "新版提醒較晚出現即更換摘要鍵，%s後不再送出",
  async (_label, action) => {
    const task = await pending(false);
    await notice(task, "risk", `risk:${task.id}:1`);
    await amend(task);
    const first = await prepareDigest(db, "action");
    expect(first?.itemIds).toHaveLength(1);
    await approvalNotice(db.pool, await reload(task));
    const latest = await db.one<{ id: string }>(
      "SELECT id FROM notifications WHERE task_id=$1 AND kind='approval'",
      [task.id],
    );
    await checkOnly(task, [latest.id]);
    expect((await prepareDigest(db, "action"))?.id).not.toBe(first!.id);
    const history = () =>
      db.one(
        "SELECT sent_at,line_digest_id,last_error FROM notifications WHERE id=$1",
        [first!.itemIds[0]],
      );
    const stored = await history();
    expect(stored).toMatchObject({
      line_digest_id: first!.id,
      last_error: "已留在看板鈴鐺",
    });
    await dashboardAction(task.id, action, 2);
    await checkOnly(task, []);
    expect(await history()).toEqual(stored);
  },
);

it.each([["管理者", true], ["成員", false]])(
  "同題有可回答的群組補問時，%s的鈴鐺顯示問題，管理者私訊仍保留核准提醒",
  async (_label, admin) => {
    const task = await pending(false);
    await db.query("UPDATE tasks SET question=$2::jsonb WHERE id=$1", [
      task.id,
      JSON.stringify({ text: "哪個月份？", choices: ["本月"] }),
    ]);
    const shown = async () =>
      (await dashboardAlerts(db, admin))
        .filter(
          (row) =>
            row.task_id === task.id &&
            ["inbox", "action"].includes(String(row.disposition)),
        )
        .map((row) => row.id);
    const question = await notice(
      task,
      "group_question",
      `group:question:${task.id}:1`,
      task.group_id,
    );
    const approval = await notice(task, "approval", `approval:${task.id}:1`);
    expect(await shown()).toEqual([question]);
    expect((await prepareDigest(db, "action"))?.itemIds).toEqual([approval]);
    await amend(task);
    expect(await shown()).toEqual([approval]);
    const old = await reload(task);
    await db.query("UPDATE tasks SET question=$2::jsonb WHERE id=$1", [
      task.id,
      JSON.stringify({ text: "哪個部門？", choices: [] }),
    ]);
    const current = await notice(
      task,
      "group_question",
      `group:question:${task.id}:${old.version}`,
      task.group_id,
    );
    expect(await shown()).toEqual([current]);
    expect((await prepareDigest(db, "action"))?.itemIds).toEqual([approval]);
    const input = await notice(
      task,
      "input_required",
      `input:${task.id}:${old.version}`,
    );
    expect(await shown()).toHaveLength(1);
    expect([current, input]).toContain((await shown())[0]);
    expect((await prepareDigest(db, "action"))?.itemIds).toEqual([input]);
  },
);

it("查詢的新版可回答補問取代舊核准，只有舊問題不能讓管理者回答", async () => {
  const task = await pending(false);
  await dashboardAction(task.id, "mode", 1, { mode: "query" });
  await db.query("UPDATE tasks SET question=$2::jsonb WHERE id=$1", [
    task.id,
    JSON.stringify({ text: "要看哪一月？", choices: ["本月"] }),
  ]);
  await notice(task, "input_required", `input:${task.id}:1`);
  await checkOnly(task, []);
  await notice(task, "risk", `risk:${task.id}:1`);
  const current = await notice(task, "input_required", `input:${task.id}:2`);
  await checkOnly(task, [current]);
});

it("管理者已收到核准私訊後才升版，待辦仍可見但不重寄或改寫投遞歷史", async () => {
  const task = await pending();
  await db.query("UPDATE settings SET value=value || $1::jsonb", [
    JSON.stringify({ admin_line_id: "ExampleAdmin" }),
  ]);
  const send = vi
    .spyOn(LineChatPlatform.prototype, "sendToAdmin")
    .mockResolvedValue(undefined);
  await flushLinePrivate(db, "ExampleToken");
  const history = () =>
    db.one(
      "SELECT id,sent_at,last_error,line_digest_id FROM notifications WHERE task_id=$1 AND kind='approval'",
      [task.id],
    );
  const delivered = await history();
  expect(delivered.sent_at).toBeTruthy();
  await amend(task);
  expect(await dashboardAlerts(db, true)).toContainEqual(
    expect.objectContaining({ id: delivered.id, disposition: "inbox" }),
  );
  await flushLinePrivate(db, "ExampleToken");
  expect(send).toHaveBeenCalledTimes(1);
  expect(await history()).toEqual(delivered);
});

it("舊圖片遷移退回無效來源，原本沒有核准通知就沒有可沿用的提醒", async () => {
  const task = await pending(false);
  await db.query(
    "UPDATE messages SET type='image',revoked=true WHERE id=ANY($1::text[])",
    [task.source_ids],
  );
  await db.query(
    "UPDATE tasks SET status='queued',approved_version=version WHERE id=$1",
    [task.id],
  );
  await db.query(
    "DELETE FROM rag_migrations WHERE name='task_image_refs_legacy_v1'",
  );
  await db.migrate();
  expect(await reload(task)).toMatchObject({
    status: "awaiting_approval",
    version: 2,
  });
  await checkOnly(task, []);
});
const operations: Record<string, (task: Task) => Promise<unknown>> = {
  未變更: async () => {},
  編輯來源: () =>
    ingestDiscord(db, {
      type: "update",
      channel: "305",
      id: "306",
      text: "匯出庫存與日期",
      botId: "307",
      editedAt: new Date().toISOString(),
    }),
  撤回來源: () =>
    ingestDiscord(db, { type: "delete", channel: "305", id: "306" }),
  儲存庫遺失: () => repositoryEvent("deleted"),
  接回儲存庫: async () => {
    await repositoryEvent("deleted");
    await repositoryEvent("renamed");
  },
  儲存需求: amend,
  指定專案: (task) =>
    dashboardAction(task.id, "assign", task.version, {
      project_id: task.project_id,
    }),
  切換類型: (task) =>
    dashboardAction(task.id, "mode", task.version, { mode: "query" }),
  修改假設: (task) =>
    dashboardAction(task.id, "assumption", task.version, {
      index: 0,
      value: "也顯示上月",
    }),
  更換分支: (task) =>
    dashboardAction(task.id, "target", task.version, {
      target_branch: "example",
    }),
  重新開啟: async (task) => {
    await dashboardAction(task.id, "reject", task.version);
    await dashboardAction(task.id, "reopen", task.version);
  },
};

it.each(Object.keys(operations).filter((name) => name !== "未變更"))(
  "%s 前只有舊補問，升版不會憑空產生核准提醒",
  async (operation) => {
    vi.spyOn(GitHub.prototype, "base").mockResolvedValue("2".repeat(40));
    const task = await pending(false);
    await notice(task, "input_required", `input:${task.id}:1`);
    await operations[operation](task);
    const current = await reload(task);
    expect(current.status).toBe("awaiting_approval");
    expect(current.version).toBeGreaterThan(task.version);
    expect(
      await db.query(
        "SELECT id FROM notifications WHERE task_id=$1 AND kind IN ('approval','risk')",
        [task.id],
      ),
    ).toEqual([]);
    await checkOnly(task, []);
  },
);

it.each(
  Object.keys(operations).flatMap((operation) =>
    ["LINE", "Discord"].map((platform) => ({ operation, platform })),
  ),
)(
  "$operation 後，鈴鐺和 $platform 都保留一則核准提醒",
  async ({ operation, platform }) => {
    vi.spyOn(GitHub.prototype, "base").mockResolvedValue("1".repeat(40));
    const task = await pending();
    await operations[operation](task);
    const current = await reload(task);
    expect(current.status).toBe("awaiting_approval");
    if (operation !== "未變更")
      expect(current.version).toBeGreaterThan(task.version);
    if (operation === "接回儲存庫")
      expect(current.project_id).toBe(task.project_id);
    const alerts = (await dashboardAlerts(db, true)).filter(
      (row) =>
        row.task_id === task.id &&
        row.kind === "approval" &&
        row.disposition === "inbox",
    );
    expect.soft(alerts).toHaveLength(1);
    await db.query("UPDATE settings SET value=value || $1::jsonb", [
      JSON.stringify({
        admin_notify_platform: platform.toLowerCase(),
        admin_line_id: "ExampleAdmin",
        admin_discord_id: discordId("309"),
        line_private_mode: "action",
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
      .mockResolvedValue(undefined);
    const flush = () =>
      platform === "LINE"
        ? flushLinePrivate(db, "ExampleToken305")
        : flushDiscordNotifications(db, discord);
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toContain(task.title);
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
  },
);
