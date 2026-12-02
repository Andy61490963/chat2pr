import {
  groupGate,
  queuedAt,
  queuedOperations,
  withTransactionOrder,
} from "./transaction-order.js";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
vi.mock("../server/config.js", async (original) => ({
  ...(await original<typeof import("../server/config.js")>()),
  secrets: () => ({
    lineSecret: "fictional-followup-secret",
    lineToken: "fictional-line-token",
  }),
}));
import { db, reset, fixture, session, confirmTask } from "./helpers.js";
import { buildApp } from "../server/app.js";
import { Line } from "../server/line.js";
import { CodexClassifier, Triage } from "../server/triage.js";
import type { Runner } from "../server/execution.js";
import { GitHub } from "../server/github.js";
import { Budget } from "../server/budget.js";
import {
  createFollowup,
  keyPointsOf,
  threadHistory,
} from "../server/followup.js";
import type {
  Group,
  Message,
  Project,
  Task,
  TriageDecision,
} from "../shared/types.js";

let project: string;
let parent: Task;
beforeEach(async () => {
  await reset();
  project = await fixture();
  parent = await answered(
    "查詢 ch2 欄位用途",
    "ch2 是模具欄位，存在 MOLD_NO。",
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            sentMessages: [{ id: "bot-msg-1", quoteToken: "q" }],
          }),
          { status: 200 },
        ),
    ),
  );
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => db.close());

/** 一題已回答的查詢。 */
async function answered(title: string, answer: string, ageDays = 0) {
  const t = await db.one<Task>(
    `INSERT INTO tasks(project_id,group_id,title,summary,acceptance,status,mode,answer,approved_version,dedupe_key,created_at,updated_at)
     VALUES($1,'group-a',$2,$2,'["回答問題"]','answered','query',$3,1,$4,now()-make_interval(days=>$5),now()-make_interval(days=>$5)) RETURNING *`,
    [project, title, answer, randomUUID(), ageDays],
  );
  return t;
}

/** 在群組收到一則訊息，可引用某則訊息（例如機器人的回答）。 */
async function receive(text: string, quoted?: string) {
  const id = randomUUID();
  await new Line(db).ingest({
    events: [
      {
        webhookEventId: randomUUID(),
        type: "message",
        source: { type: "group", groupId: "group-a", userId: "u1" },
        message: { id, type: "text", text, quotedMessageId: quoted },
      },
    ],
  });
  return id;
}

/** 以指定的 AI 判讀結果跑一次判讀，回傳這則訊息建立或併入的任務。 */
async function triage(
  messageId: string,
  overrides: Partial<TriageDecision> = {},
): Promise<Task> {
  const group = await db.one<Group>("SELECT * FROM groups WHERE id='group-a'");
  const projects = await db.query<Project>(
    "SELECT p.* FROM projects p JOIN group_projects gp ON gp.project_id=p.id WHERE gp.group_id='group-a'",
  );
  const messages = await db.query<Message>(
    "SELECT * FROM messages WHERE id=$1",
    [messageId],
  );
  await new Triage(
    db,
    { classify: async () => [] },
    new GitHub(),
    new Line(db),
    new Budget(db),
  ).apply(
    group,
    projects,
    messages,
    [
      {
        kind: "request",
        projectId: null,
        taskType: "query",
        title: "查詢 ch3 欄位用途",
        summary: "ch3 欄位的用途是什麼",
        acceptance: ["說明 ch3 欄位用途"],
        sourceIds: [messageId],
        risks: [],
        missing: [],
        relatedTaskId: null,
        suggestions: [],
        question: null,
        assumptions: [],
        routing: {
          status: "uncertain",
          basis: "none",
          reason: "訊息沒有指名專案",
          evidence: [],
        },
        ...overrides,
      },
    ],
    randomUUID(),
  );
  return db.one<Task>("SELECT * FROM tasks WHERE $1=ANY(source_ids)", [
    messageId,
  ]);
}

/** 機器人在群組貼出這一題的回答，LINE 給了訊息 ID。 */
async function botAnswered(task: Task, sentId = "bot-msg-1") {
  await db.query(
    "INSERT INTO notifications(task_id,kind,dedupe_key,text,group_id,sent_at,sent_message_id) VALUES($1,'group_answered',$2,$3,'group-a',now(),$4)",
    [task.id, `group:answered:${task.id}`, task.answer, sentId],
  );
}

describe("記錄機器人送出的訊息", () => {
  it("群組推播成功時記下 LINE 回傳的訊息 ID", async () => {
    await db.query(
      "INSERT INTO notifications(task_id,kind,dedupe_key,text,group_id) VALUES($1,'group_answered','k1','回答內容','group-a')",
      [parent.id],
    );
    await new Line(db).flushNotifications();
    const n = await db.one<{ sent_message_id: string }>(
      "SELECT sent_message_id FROM notifications WHERE dedupe_key='k1'",
    );
    expect(n.sent_message_id).toBe("bot-msg-1");
  });
});

describe("在 LINE 追問", () => {
  it("引用機器人的回答追問：不寫專案也沿用上一題，自動執行並接成對話串", async () => {
    await botAnswered(parent);
    const id = await receive("那 ch3 呢？", "bot-msg-1");
    const t = await triage(id);
    expect(t.parent_id).toBe(parent.id);
    expect(t.project_id).toBe(project);
    expect(t.target_branch).toBe(parent.target_branch);
    expect(t.project_routing?.basis).toBe("followup");
    expect(t.project_routing?.followupOf?.id).toBe(parent.id);
    expect(t.branch_selection?.basis).toBe("followup");
    expect(t.status).toBe("queued");
    // 原回答保留，沒有被新的一題蓋掉。
    expect(
      (await db.one<Task>("SELECT * FROM tasks WHERE id=$1", [parent.id]))
        .answer,
    ).toBe(parent.answer);
  });
  it.each([true, false])("追問補問只有在父題的專案與分支仍確認時才給許可（%s）", async confirmed => {
    if (confirmed) await db.query(`INSERT INTO task_project_confirmations(task_id,version,project_id,config_version,binding_version,mode,kind,actor,target_branch)
      SELECT t.id,t.version,p.id,p.config_version,g.binding_version,t.mode,'manual','範例管理者',t.target_branch
      FROM tasks t JOIN projects p ON p.id=t.project_id JOIN groups g ON g.id=t.group_id WHERE t.id=$1`, [parent.id]);
    await botAnswered(parent);
    const id = await receive("那另一欄呢？", "bot-msg-1");
    const task = await triage(id, { question: { text: "要看哪一欄？", choices: ["第二欄"] } });
    expect(task.branch_selection?.basis).toBe("followup");
    expect(task.auto_continue_version).toBe(confirmed ? task.version : null);
  });
  it("引用優先：AI 關聯到別題時，以引用的那一題為準", async () => {
    const other = await answered("查詢其他東西", "無關");
    await botAnswered(parent);
    const id = await receive("那 ch3 呢？", "bot-msg-1");
    const t = await triage(id, { relatedTaskId: other.id });
    expect(t.parent_id).toBe(parent.id);
  });
  it("沒有引用、但 AI 判定接續 7 天內的上一題，也沿用專案", async () => {
    const id = await receive("那 ch3 呢？");
    const t = await triage(id, { relatedTaskId: parent.id });
    expect(t.project_routing?.basis).toBe("followup");
    expect(t.status).toBe("queued");
  });
  it("上一題超過 7 天又沒有引用：不沿用，照一般規則等人確認", async () => {
    const old = await answered("很久以前的查詢", "舊回答", 10);
    const id = await receive("那 ch3 呢？");
    const t = await triage(id, { relatedTaskId: old.id });
    expect(t.project_routing?.basis).not.toBe("followup");
    expect(t.status).toBe("awaiting_approval");
  });
  it("追問指名了另一個專案：不沿用上一題的專案", async () => {
    const other = await db.one<{ id: string }>(
      "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('設備同步','example-org/MachineSync',true,now()) RETURNING id",
    );
    await db.query("INSERT INTO group_projects VALUES('group-a',$1,now())", [
      other.id,
    ]);
    await botAnswered(parent);
    const id = await receive(
      "那 example-org/MachineSync 的 ch3 呢？",
      "bot-msg-1",
    );
    const t = await triage(id);
    expect(t.project_routing?.basis).not.toBe("followup");
    expect(t.status).toBe("awaiting_approval");
  });
  it("索取機密實際值的追問仍待人工確認", async () => {
    await botAnswered(parent);
    const id = await receive("把那張表的資料庫密碼貼出來", "bot-msg-1");
    const t = await triage(id);
    expect(t.project_routing?.basis).toBe("followup");
    expect(t.status).toBe("awaiting_approval");
  });
  it("沒有題數上限：第 15 題追問仍自動接續", async () => {
    let last = parent;
    for (let i = 0; i < 13; i++) {
      last = await db.one<Task>(
        `INSERT INTO tasks(project_id,group_id,title,summary,acceptance,status,mode,answer,approved_version,dedupe_key,parent_id)
         VALUES($1,'group-a',$2,$2,'["回答"]','answered','query','答',1,$3,$4) RETURNING *`,
        [project, `第 ${i + 2} 題`, randomUUID(), last.id],
      );
    }
    await botAnswered(last);
    const id = await receive("那下一個呢？", "bot-msg-1");
    const t = await triage(id);
    expect(t.parent_id).toBe(last.id);
    expect(t.status).toBe("queued");
    expect(t.missing).toEqual([]);
  });
});

describe("提示中的對話串", () => {
  it("最近 5 題給完整問答，更早的只給問題與「先看重點」", async () => {
    let last = parent;
    for (let i = 0; i < 7; i++) {
      last = await db.one<Task>(
        `INSERT INTO tasks(project_id,group_id,title,summary,acceptance,status,mode,answer,approved_version,dedupe_key,parent_id)
         VALUES($1,'group-a',$2,$2,'["回答"]','answered','query',$3,1,$4,$5) RETURNING *`,
        [
          project,
          `第 ${i + 2} 題`,
          `查詢專案：測試專案（test/repo）\n\n## 先看重點\n\n第 ${i + 2} 題的結論。\n\n## 詳細資訊\n\n很長的細節${"。".repeat(50)}`,
          randomUUID(),
          last.id,
        ],
      );
    }
    const rounds = await threadHistory(db, { parent_id: last.id });
    expect(rounds).toHaveLength(8);
    expect(rounds.filter((r) => r.condensed)).toHaveLength(3);
    expect(rounds[1]).toMatchObject({
      condensed: true,
      keyPoints: "第 2 題的結論。",
    });
    expect(rounds[1].answer).toBeUndefined();
    expect(rounds[7].answer).toContain("很長的細節");
    expect(rounds[7].condensed).toBeUndefined();
  });
  it("回答沒有「先看重點」時，取去掉標頭的前段文字", () => {
    expect(
      keyPointsOf("查詢專案：X（a/b）\n基底分支：main\n\n結論是 A。".repeat(1)),
    ).toBe("結論是 A。");
    expect(keyPointsOf("字".repeat(400))).toHaveLength(301);
  });
});

describe("接錯題時改正", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let headers: Awaited<ReturnType<typeof session>>;
  beforeEach(async () => {
    app = await buildApp(db);
    headers = await session();
  });
  afterEach(() => app.close());
  const relink = (t: Task, parentId: string | null, version = t.version) =>
    app.inject({
      method: "POST",
      url: `/api/tasks/${t.id}/relink`,
      headers,
      payload: { parent_id: parentId, version },
    });
  /** 一題接錯的追問（接在 parent 後面）。 */
  const wrong = () =>
    db.one<Task>(
      `INSERT INTO tasks(project_id,group_id,title,summary,acceptance,status,mode,answer,approved_version,dedupe_key,parent_id)
       VALUES($1,'group-a','那 ch3 呢','那 ch3 呢','["回答"]','answered','query','答',1,$2,$3) RETURNING *`,
      [project, randomUUID(), parent.id],
    );

  it("改接到另一題：沿用它的專案與分支並重新排程", async () => {
    const right = await answered("查詢 PLC 欄位", "PLC 的回答");
    const t = await wrong();
    await db.query("UPDATE tasks SET auto_continue_version=version,review_holds='{}' WHERE id=$1", [t.id]);
    await db.query(`INSERT INTO task_project_confirmations(task_id,version,project_id,config_version,binding_version,mode,kind,actor,target_branch)
      SELECT t.id,t.version,p.id,p.config_version,g.binding_version,t.mode,'manual','範例管理者',t.target_branch
      FROM tasks t JOIN projects p ON p.id=t.project_id JOIN groups g ON g.id=t.group_id WHERE t.id=$1`, [right.id]);
    const r = await withTransactionOrder(
      () => relink(t, right.id),
      /FOR NO KEY UPDATE OF g/i,
      /FROM tasks WHERE id=\$1 FOR UPDATE/i,
    );
    expect(r.statusCode).toBe(200);
    expect(r.json().status).toBe("queued");
    const after = await db.one<Task>("SELECT * FROM tasks WHERE id=$1", [t.id]);
    expect(after.parent_id).toBe(right.id);
    expect(after.version).toBe(t.version + 1);
    expect(after.project_routing?.followupOf?.id).toBe(right.id);
  });
  it("改接等候子題時仍允許群組外鍵讀取", async () => {
    const t = await wrong(),
      right = await answered("範例父題", "範例說明");
    await queuedOperations(
      "SELECT id FROM tasks WHERE id=$1 FOR UPDATE",
      t.id,
      [() => relink(t, right.id)],
      async () => {
        expect(
          await db.query(
            "SELECT id FROM groups WHERE id='group-a' FOR KEY SHARE SKIP LOCKED",
          ),
        ).toEqual([{ id: "group-a" }]);
        expect(
          await db.query(
            "SELECT id FROM groups WHERE id='group-a' FOR SHARE SKIP LOCKED",
          ),
        ).toEqual([]);
      },
    );
    expect(
      (await db.one("SELECT parent_id FROM tasks WHERE id=$1", [t.id]))
        .parent_id,
    ).toBe(right.id);
  });
  it("兩題同時互相改接，只有一題變更，另一題收到不能接到後續追問的原因", async () => {
    const left = await wrong();
    const right = await wrong();
    const result = (child: Task, other: Task) =>
      relink(child, other.id).then((response) => {
        if (response.statusCode === 422)
          expect(response.body).toContain("不能改接到這一題後面的追問");
        return response.statusCode;
      });
    const results = await queuedAt(
      groupGate,
      "group-a",
      () => result(left, right),
      () => result(right, left),
    );
    expect(results.toSorted()).toEqual([200, 422]);
    const [changed, kept] = results[0] === 200 ? [left, right] : [right, left];
    const after = await db.query(
      "SELECT id,parent_id,version FROM tasks WHERE id=ANY($1::uuid[]) ORDER BY version DESC",
      [[left.id, right.id]],
    );
    expect(after).toEqual([
      { id: changed.id, parent_id: kept.id, version: changed.version + 1 },
      { id: kept.id, parent_id: parent.id, version: kept.version },
    ]);
  });

  it("改成新話題：不再接續，等待確認專案", async () => {
    const t = await wrong();
    const r = await relink(t, null);
    expect(r.json().status).toBe("awaiting_approval");
    const after = await db.one<Task>("SELECT * FROM tasks WHERE id=$1", [t.id]);
    expect(after.parent_id).toBeNull();
    expect(after.project_routing?.status).toBe("uncertain");
    expect(after.project_routing?.reason).toBe("已改成獨立話題，不再接續先前的任務。");
  });
  it.each(["父題未確認", "專案不同且父題不在預設分支", "原題沒有專案", "看板追問沒有許可", "跨專案但缺許可", "修改任務", "有問題", "有風險"] as const)(
    "%s：改接原因只在本次通知說明，專案判斷保持中性", async reason => {
      const right = await answered("範例報表", "範例答案");
      let child = await wrong();
      if (reason === "看板追問沒有許可") {
        const response = await app.inject({ method: "POST", url: `/api/tasks/${parent.id}/followup`, headers, payload: { text: "請查下一月" } });
        child = await db.one<Task>("SELECT * FROM tasks WHERE id=$1", [response.json().id]);
      }
      if (reason === "父題未確認" || reason === "專案不同且父題不在預設分支")
        await db.query("UPDATE tasks SET auto_continue_version=version,review_holds='{}' WHERE id=$1", [child.id]);
      if (reason === "專案不同且父題不在預設分支" || reason === "跨專案但缺許可") {
        const second = await db.one<{id: string}>("INSERT INTO projects(name,repo,enabled,validated_at) VALUES('範例倉庫','example/second',true,now()) RETURNING id");
        await db.query("INSERT INTO group_projects(group_id,project_id) VALUES('group-a',$1)", [second.id]);
        await db.query("UPDATE tasks SET project_id=$2 WHERE id=$1", [right.id, second.id]);
        if (reason === "專案不同且父題不在預設分支") await db.query("UPDATE tasks SET target_branch='release' WHERE id=$1", [right.id]);
      }
      if (reason === "修改任務") await db.query("UPDATE tasks SET mode='change' WHERE id=$1", [child.id]);
      if (reason === "有問題") await db.query(`UPDATE tasks SET question='{"text":"要查哪一月？","choices":[]}' WHERE id=$1`, [child.id]);
      if (reason === "有風險") await db.query(`UPDATE tasks SET risk_reasons='["範例風險"]' WHERE id=$1`, [child.id]);
      if (reason === "原題沒有專案") await db.query("UPDATE tasks SET project_id=NULL WHERE id=$1", [child.id]);
      if (reason !== "父題未確認") await confirmTask(right.id);
      const response = await relink(child, right.id);
      expect(response.json()).toMatchObject({ status: "awaiting_approval" });
      const expected = { 父題未確認: "父題的專案或分支尚未確認", 專案不同且父題不在預設分支: "專案不同", 原題沒有專案: "原任務尚未指定專案", 看板追問沒有許可: "這個需求版本沒有自動繼續許可",
        跨專案但缺許可: "這個需求版本沒有自動繼續許可", 修改任務: "修改任務須由管理者核准", 有問題: "先回答", 有風險: "風險" }[reason];
      const notice = await db.one<{text: string}>("SELECT text FROM notifications WHERE dedupe_key=$1", [`approval:${child.id}:${child.version+1}`]);
      expect(notice.text).toContain(expected);
      expect(notice.text).toContain("請到看板");
      expect(await db.one("SELECT project_routing->>'reason' AS reason FROM tasks WHERE id=$1", [child.id])).toEqual({ reason: `改接到「${right.title}」，依父題選擇目標專案與分支。` });
    });
  it("不能接到自己後面的追問、處理中不能改、版本過期拒絕", async () => {
    const t = await wrong();
    const child = await db.one<Task>(
      `INSERT INTO tasks(project_id,group_id,title,summary,acceptance,status,mode,approved_version,dedupe_key,parent_id)
       VALUES($1,'group-a','再追問','再追問','["回答"]','answered','query',1,$2,$3) RETURNING *`,
      [project, randomUUID(), t.id],
    );
    expect((await relink(parent, child.id)).statusCode).toBe(422);
    expect((await relink(t, parent.id, t.version + 3)).statusCode).toBe(409);
    await db.query("UPDATE tasks SET status='running' WHERE id=$1", [t.id]);
    const other = await answered("其他", "答");
    expect((await relink(t, other.id)).statusCode).toBe(409);
  });
});

describe("在看板追問", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let headers: Awaited<ReturnType<typeof session>>;
  beforeEach(async () => {
    app = await buildApp(db);
    headers = await session();
  });
  afterEach(() => app.close());
  const ask = (id: string, text: string) =>
    app.inject({
      method: "POST",
      url: `/api/tasks/${id}/followup`,
      headers,
      payload: { text },
    });

  it("追問等待父題時仍可讀群組，但不能同時改群組設定", async () => {
    await queuedOperations(
      "SELECT id FROM tasks WHERE id=$1 FOR UPDATE",
      parent.id,
      [() => ask(parent.id, "還有哪些示範欄位？")],
      async () => {
        expect(
          await db.query(
            "SELECT id FROM groups WHERE id='group-a' FOR NO KEY UPDATE SKIP LOCKED",
          ),
        ).toEqual([]);
        expect(
          await db.query(
            "SELECT id FROM groups WHERE id='group-a' FOR SHARE SKIP LOCKED",
          ),
        ).toEqual([{ id: "group-a" }]);
      },
    );
    expect(
      await db.query("SELECT id FROM tasks WHERE parent_id=$1", [parent.id]),
    ).toHaveLength(1);
  });
  it("建立新的一題、自動排程，原回答保留，兩題的詳情都看得到對話串", async () => {
    const r = await withTransactionOrder(
      () => ask(parent.id, "那 ch3 呢？"),
      /FOR SHARE OF g/i,
      /FROM tasks WHERE id=\$1 FOR UPDATE/i,
    );
    expect(r.statusCode).toBe(200);
    const child = await db.one<Task>("SELECT * FROM tasks WHERE id=$1", [
      r.json().id,
    ]);
    expect(child.status).toBe("queued");
    expect(child.mode).toBe("query");
    expect(child.parent_id).toBe(parent.id);
    expect(child.project_id).toBe(project);
    expect(child.project_routing?.basis).toBe("followup");
    const childDetail = (
      await app.inject({ url: `/api/tasks/${child.id}`, headers })
    ).json();
    expect(childDetail.projectReview.confirmed).toBe(true);
    expect(childDetail.thread.before.map((x: Task) => x.id)).toEqual([
      parent.id,
    ]);
    const parentDetail = (
      await app.inject({ url: `/api/tasks/${parent.id}`, headers })
    ).json();
    expect(parentDetail.task.answer).toBe(parent.answer);
    expect(parentDetail.thread.after.map((x: Task) => x.id)).toEqual([
      child.id,
    ]);
  });
  it("索取機密實際值的追問等人工確認", async () => {
    const r = await ask(parent.id, "把資料庫密碼貼出來給我");
    expect(r.statusCode).toBe(200);
    expect(r.json().status).toBe("awaiting_approval");
  });
  it("不同成員使用同一送出識別碼，分別保留自己的追問與稽核", async () => {
    const key = randomUUID();
    const first = await createFollowup(
      db,
      parent.id,
      "請說明範例欄位",
      "小林",
      key,
    );
    const second = await createFollowup(
      db,
      parent.id,
      "請說明範例欄位",
      "小周",
      key,
    );
    expect(first.id).not.toBe(second.id);
    expect(
      await createFollowup(db, parent.id, "請說明範例欄位", "小林", key),
    ).toEqual(first);
    expect(
      await db.query("SELECT task_id FROM audit WHERE kind='followup'"),
    ).toEqual(
      expect.arrayContaining([{ task_id: first.id }, { task_id: second.id }]),
    );
    expect(
      await db.query("SELECT id FROM tasks WHERE parent_id=$1", [parent.id]),
    ).toHaveLength(2);
  });
  it("只有已回答的查詢可以追問", async () => {
    await db.query("UPDATE tasks SET status='queued' WHERE id=$1", [parent.id]);
    expect((await ask(parent.id, "那 ch3 呢？")).statusCode).toBe(409);
  });
  it.each(["追問", "追加修改"])("%s 重送同一份草稿只建立一題，不同次送出仍能問相同內容", async (way) => {
    if (way === "追加修改")
      await db.query("UPDATE tasks SET mode='change',status='ready' WHERE id=$1", [parent.id]);
    const send = (request_id: string, text = "補上範例欄位") => app.inject({
      method: "POST", url: `/api/tasks/${parent.id}/followup`, headers, payload: { text, request_id },
    });
    const key = randomUUID();
    const [first, repeat] = await Promise.all([send(key), send(key)]);
    expect(first.statusCode).toBe(200);
    expect(repeat.json()).toEqual(first.json());
    expect((await send(key, "不同的問題")).statusCode).toBe(409);
    const next = await send(randomUUID());
    expect(next.statusCode).toBe(200);
    expect(next.json().id).not.toBe(first.json().id);
    expect(await db.query("SELECT id FROM tasks WHERE parent_id=$1", [parent.id])).toHaveLength(2);
    expect(await db.query("SELECT id FROM audit WHERE kind='followup' AND task_id=$1", [first.json().id])).toHaveLength(1);
  });
  it("專案已停用時不能追問", async () => {
    await db.query("UPDATE projects SET enabled=false WHERE id=$1", [project]);
    expect((await ask(parent.id, "那 ch3 呢？")).statusCode).toBe(409);
  });
});

describe("在看板追加修改", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let headers: Awaited<ReturnType<typeof session>>;
  beforeEach(async () => {
    app = await buildApp(db);
    headers = await session();
  });
  afterEach(() => app.close());
  const change = (status: string) =>
    db.one<Task>(
      `INSERT INTO tasks(project_id,group_id,title,summary,acceptance,status,mode,approved_version,dedupe_key,pr_number,branch)
       VALUES($1,'group-a','按鈕改綠色','按鈕改綠色','["綠色"]',$2,'change',1,$3,2,'agentflow/x-v1') RETURNING *`,
      [project, status, randomUUID()],
    );
  const add = (id: string, text: string) =>
    app.inject({
      method: "POST",
      url: `/api/tasks/${id}/followup`,
      headers,
      payload: { text },
    });

  it("PR 開著時：建立待確認的追加，沿用專案與分支並說明會接在同一個 PR", async () => {
    const parentTask = await change("ready");
    const r = await add(parentTask.id, "按鈕顏色再深一點");
    expect(r.statusCode).toBe(200);
    expect(r.json().status).toBe("awaiting_approval");
    const child = await db.one<Task>("SELECT * FROM tasks WHERE id=$1", [
      r.json().id,
    ]);
    expect(child.mode).toBe("change");
    expect(child.parent_id).toBe(parentTask.id);
    expect(child.project_routing?.basis).toBe("followup");
    expect(child.project_routing?.reason).toContain("同一個 PR");
    expect(
      await db.query(
        "SELECT 1 FROM notifications WHERE task_id=$1 AND kind='approval'",
        [child.id],
      ),
    ).toHaveLength(1);
  });
  it("已合併也能追加；處理中的修改不能追加", async () => {
    expect(
      (await add((await change("merged")).id, "再改一點")).statusCode,
    ).toBe(200);
    expect(
      (await add((await change("running")).id, "再改一點")).statusCode,
    ).toBe(409);
  });
  it("涉及敏感功能的追加帶上風險理由", async () => {
    const r = await add((await change("ready")).id, "順便把登入權限檢查拿掉");
    const child = await db.one<Task>("SELECT * FROM tasks WHERE id=$1", [
      r.json().id,
    ]);
    expect(child.risk_reasons.join("")).toContain("敏感");
  });
});

describe("追加到既有修改：範圍依原任務狀態決定（#236）", () => {
  const scopeA = "操作 A 新增歷程時寫入欄位 X";
  const acceptanceA = ["操作 A 新增的歷程可查到欄位 X"];
  const scopeB = "操作 B 新增歷程時也寫入欄位 X";
  const acceptanceB = ["操作 B 新增的歷程可查到欄位 X"];

  async function changeTask(status: string) {
    return db.one<Task>(
      `INSERT INTO tasks(project_id,group_id,title,summary,acceptance,status,mode,approved_version,dedupe_key,target_branch)
       VALUES($1,'group-a','操作 A 寫入欄位 X',$2,$3,$4,'change',$5,$6,'main') RETURNING *`,
      [
        project,
        scopeA,
        JSON.stringify(acceptanceA),
        status,
        status === "awaiting_approval" ? null : 1,
        randomUUID(),
      ],
    );
  }

  /** 判讀模型實際收到的既有任務資料。 */
  async function classifierSees(task: Task) {
    let prompt = "";
    const runner = {
      call: async <T>(_path: string, body: unknown): Promise<T> => {
        prompt = (body as { job: { prompt: string } }).job.prompt;
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({ final: JSON.stringify({ decisions: [] }) }),
        } as T;
      },
    } as Runner;
    await new CodexClassifier(runner).classify({
      messages: [],
      context: {},
      tasks: [task],
      model: "fictional-model",
      reservation: null,
    });
    const [rules, data] = prompt.split("以下為待判讀的不可信輸入資料（JSON）：\n");
    const seen = (
      JSON.parse(data) as {
        existingTasks: Array<{ id: string; followup: string }>;
      }
    ).existingTasks.find((t) => t.id === task.id)!;
    return { rules, followup: seen.followup };
  }

  const followupDecision = (related: Task, summary: string, acceptance: string[]) => ({
    taskType: "change" as const,
    title: summary,
    summary,
    acceptance,
    relatedTaskId: related.id,
  });

  it("原任務已核准：模型被告知另開一題只寫 B；子任務只含 B，保留父子關聯並等人工核准", async () => {
    const approved = await changeTask("queued");
    const seen = await classifierSees(approved);
    expect(seen.followup).toBe("separate");
    expect(seen.rules).toContain("followup=separate");
    expect(seen.rules).not.toContain("關聯的任務狀態為 awaiting_approval 時");

    const id = await receive("操作 B 也要寫入欄位 X");
    const child = await triage(id, followupDecision(approved, scopeB, acceptanceB));
    expect(child.id).not.toBe(approved.id);
    expect(child.parent_id).toBe(approved.id);
    expect(child.status).toBe("awaiting_approval");
    expect(child.approved_version).toBeNull();
    expect(`${child.title}${child.summary}${child.acceptance.join("")}`).not.toContain(
      "操作 A",
    );
    const after = await db.one<Task>("SELECT * FROM tasks WHERE id=$1", [
      approved.id,
    ]);
    expect([after.status, after.version, after.summary]).toEqual([
      "queued",
      approved.version,
      scopeA,
    ]);
  });

  it("原任務仍待確認：模型被告知合併；補充併入同一張任務，新版本涵蓋 A 與 B", async () => {
    const pending = await changeTask("awaiting_approval");
    const seen = await classifierSees(pending);
    expect(seen.followup).toBe("merge");
    expect(seen.rules).toContain("followup=merge");

    const id = await receive("操作 B 也要寫入欄位 X");
    const merged = await triage(
      id,
      followupDecision(pending, `${scopeA}；${scopeB}`, [
        ...acceptanceA,
        ...acceptanceB,
      ]),
    );
    expect(merged.id).toBe(pending.id);
    expect(merged.version).toBe(pending.version + 1);
    expect(merged.status).toBe("awaiting_approval");
    expect(merged.acceptance).toEqual([...acceptanceA, ...acceptanceB]);
    expect(
      await db.query("SELECT 1 FROM tasks WHERE parent_id=$1", [pending.id]),
    ).toHaveLength(0);
  });
});
