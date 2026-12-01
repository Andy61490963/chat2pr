import { afterAll, beforeEach, it, expect, vi } from "vitest";
import { db, reset, fixture, session, confirmTask } from "./helpers.js";
import {
  Retrieval,
  requestBackfill,
  referencedSources,
} from "../server/retrieval.js";
import {
  queuedAt,
  queuedOperations,
  waitForBlockedStatement,
  databaseErrors,
} from "./transaction-order.js";
import { cleanup } from "../server/maintenance.js";
import { Line } from "../server/line.js";
import { Triage, type Classifier } from "../server/triage.js";
import { Budget } from "../server/budget.js";
import { GitHub } from "../server/github.js";
import { buildApp } from "../server/app.js";
beforeEach(reset);
afterAll(() => db.close());
const model = () => ({
  embed: vi.fn(async (texts: string[]) =>
    texts.map((t) => {
      const v = Array<number>(1024).fill(0);
      v[t.includes("報表") ? 0 : 1] = 1;
      return v;
    }),
  ),
});
const turnOn = () =>
  db.query("UPDATE settings SET value=jsonb_set(value,'{rag_enabled}','true')");
const line = new Line(db);
const msg = (id: string, text: string, group = "group-a", quote?: string) =>
  line.ingest({
    events: [
      {
        webhookEventId: "send-" + id,
        type: "message",
        source: { type: "group", groupId: group },
        message: { type: "text", id, text, quotedMessageId: quote },
      },
    ],
  });
const unsend = (id: string) =>
  line.ingest({
    events: [
      {
        webhookEventId: "undo-" + id,
        type: "unsend",
        source: { type: "group", groupId: "group-a" },
        unsend: { messageId: id },
      },
    ],
  });
const github = new GitHub();
github.context = async () => ({
    branches: {names:["main"],defaultBranch:"main",truncated:false}, branchError: null,
  sha: "測試",
  paths: [],
  files: {},
  truncated: false,
});
async function task(p: string) {
  return (
    await db.one<{ id: string }>(
      "INSERT INTO tasks(group_id,project_id,title,summary,acceptance,status,dedupe_key,updated_at) VALUES('group-a',$1,'營收報表','每月彙總','[\"顯示總額\"]','merged','報表',now()-interval '100 days') RETURNING id",
      [p],
    )
  ).id;
}
it("管理者補建對話、任務、記憶與結果索引可重跑；版本變更、記憶刪除、解除綁定會更新或移除索引", async () => {
  const p = await fixture(),
    id = await task(p);
  await msg("m", "報表");
  await db.query(
    "INSERT INTO group_memories(group_id,project_id,content,source) VALUES('group-a',$1,'群組使用報表','manual')",
    [p],
  );
  await db.query(
    "INSERT INTO project_knowledge(project_id,content,source) VALUES($1,'報表格式','manual')",
    [p],
  );
  const api = await buildApp(db);
  try {
    expect(
      (await api.inject({ method: "POST", url: "/api/rag/backfill" }))
        .statusCode,
    ).toBe(401);
    const headers = await session();
    expect(
      (await api.inject({ method: "POST", url: "/api/rag/backfill", headers }))
        .statusCode,
    ).toBe(202);
    const fake = model(),
      r = new Retrieval(db, fake);
    expect(await r.indexBatch()).toBe(5);
    await requestBackfill(db);
    expect(await r.indexBatch()).toBe(0);
    expect(fake.embed).toHaveBeenCalledTimes(1);
    expect(
      await db.one(
        "SELECT count(*)::int n FROM embeddings WHERE content IS NULL",
      ),
    ).toEqual({ n: 4 });
    const state = (
      await api.inject({ method: "GET", url: "/api/state", headers })
    ).json();
    expect(state.rag).toMatchObject({
      active: false,
      counts: { message: 1, task: 1, memory: 1, knowledge: 1, outcome: 1 },
    });
    expect(state.rag.completed_at).toBeTruthy();
    await turnOn();
    await db.query(
      "UPDATE tasks SET summary='改為排行',version=version+1 WHERE id=$1",
      [id],
    );
    await r.indexBatch();
    expect(fake.embed.mock.lastCall?.[0][0]).toContain("改為排行");
    await db.query("DELETE FROM group_memories");
    expect(
      await db.query("SELECT id FROM embeddings WHERE kind='memory'"),
    ).toHaveLength(0);
    await db.query("DELETE FROM group_projects");
    expect(await db.query("SELECT kind FROM embeddings")).toEqual([
      { kind: "message" },
    ]);
  } finally {
    await api.close();
  }
});
it.each(["群組", "專案"])(
  "任務索引等候%s外鍵時，工作票仍可由其他交易讀取與鎖定",
  async (parent) => {
    const project = await fixture();
    await turnOn();
    const id = await task(project);
    // 只觀察任務來源，移除同一筆虛構任務另外產生的結果索引工作。
    await db.query("DELETE FROM rag_pending WHERE kind<>'task'");
    const gate = await db.pool.connect();
    let indexing: Promise<number> | undefined;
    try {
      await gate.query("BEGIN");
      const owner = (await gate.query("SELECT pg_backend_pid() AS pid")).rows[0]
        .pid;
      await gate.query(
        parent === "群組"
          ? "SELECT id FROM groups WHERE id=$1 FOR UPDATE"
          : "SELECT id FROM projects WHERE id=$1 FOR UPDATE",
        [parent === "群組" ? "group-a" : project],
      );
      indexing = new Retrieval(db, model()).indexBatch();
      const waiting = await vi.waitFor(
        async () => {
          const rows = await db.query<{ query: string; mode: string }>(
            `SELECT a.query,l.mode FROM pg_stat_activity a
        JOIN pg_locks l ON l.pid=a.pid AND NOT l.granted
        WHERE a.datname=current_database() AND $1=ANY(pg_blocking_pids(a.pid))`,
            [owner],
          );
          expect(rows).toHaveLength(1);
          return rows[0];
        },
        { timeout: 5000 },
      );
      const available = await db.query(
        "SELECT ref_id FROM rag_pending WHERE kind='task' AND ref_id=$1 FOR UPDATE SKIP LOCKED",
        [id],
      );
      expect({ waiting, available }).toEqual({
        waiting: {
          query: expect.stringContaining(
            parent === "群組" ? "FROM groups" : "FROM projects",
          ),
          mode: "ShareLock",
        },
        available: [{ ref_id: id }],
      });
    } finally {
      await gate.query("ROLLBACK");
      gate.release();
      await indexing;
    }
    expect(
      await db.query(
        "SELECT ref_id,group_id,project_id FROM embeddings WHERE kind='task'",
      ),
    ).toEqual([{ ref_id: id, group_id: "group-a", project_id: project }]);
    expect(await db.query("SELECT ticket FROM rag_pending")).toHaveLength(0);
  },
);

it("第二筆向量無法保存時，第一筆已完成，其餘工作可在下一批完成", async () => {
  await fixture();
  await turnOn();
  await msg("sample1", "第一筆");
  await msg("sample2", "第二筆");
  const invalid = new Retrieval(db, {
    embed: async () => [Array(1024).fill(1), [1]],
  });
  await expect(invalid.indexBatch()).rejects.toThrow();
  expect(
    await db.query("SELECT ref_id FROM embeddings ORDER BY ref_id"),
  ).toEqual([{ ref_id: "sample1" }]);
  expect(await db.query("SELECT ref_id FROM rag_pending")).toEqual([
    { ref_id: "sample2" },
  ]);
  const valid = new Retrieval(db, model());
  expect(await valid.indexBatch()).toBe(1);
  expect(await valid.indexBatch()).toBe(0);
  expect(
    await db.query("SELECT ref_id FROM embeddings ORDER BY ref_id"),
  ).toEqual([{ ref_id: "sample1" }, { ref_id: "sample2" }]);
});
it("推論期間訊息換群組，即使票號相同也須重讀來源才建立索引", async () => {
  await fixture();
  await turnOn();
  await db.query("INSERT INTO groups(id,name) VALUES('sample-b','範例乙')");
  await msg("sample1", "範例摘要");
  const moved = new Retrieval(db, {
    embed: async (texts) => {
      await db.query(
        "UPDATE messages SET group_id='sample-b' WHERE id='sample1'",
      );
      return model().embed(texts);
    },
  });
  await moved.indexBatch();
  expect(await db.query("SELECT id FROM embeddings")).toHaveLength(0);
  expect(await new Retrieval(db, model()).indexBatch()).toBe(1);
  expect(await db.query("SELECT group_id FROM embeddings")).toEqual([
    { group_id: "sample-b" },
  ]);
});
it.each(["票號", "內容", "專案"])(
  "推論後%s已變更，保留新工作並在下次只存最新向量",
  async (change) => {
    const p = await fixture();
    const q = await db.one<{ id: string }>(
      "INSERT INTO projects(name,repo) VALUES('範例乙','example/second') RETURNING id",
    );
    await db.query(
      "INSERT INTO group_projects(group_id,project_id) VALUES('group-a',$1)",
      [q.id],
    );
    await turnOn();
    const id = await task(p);
    await db.query("DELETE FROM rag_pending WHERE kind<>'task'");
    const original = await db.one<{ ticket: string }>(
      "SELECT ticket FROM rag_pending WHERE kind='task' AND ref_id=$1",
      [id],
    );
    const fake = model();
    const embed = fake.embed.getMockImplementation()!;
    fake.embed.mockImplementationOnce(async (texts) => {
      await db.query("UPDATE tasks SET title=$2,project_id=$3 WHERE id=$1", [
        id,
        change === "內容" ? "新版範例" : "營收報表",
        change === "專案" ? q.id : p,
      ]);
      if (change !== "票號")
        await db.query(
          "UPDATE rag_pending SET ticket=$2 WHERE kind='task' AND ref_id=$1",
          [id, original.ticket],
        );
      return embed(texts);
    });
    const index = new Retrieval(db, fake);
    await index.indexBatch();
    expect(
      await db.query(
        "SELECT id FROM embeddings WHERE kind='task' AND ref_id=$1",
        [id],
      ),
    ).toHaveLength(0);
    expect(
      await db.query(
        "SELECT ticket FROM rag_pending WHERE kind='task' AND ref_id=$1",
        [id],
      ),
    ).toHaveLength(1);
    await index.indexBatch();
    expect(
      await db.query(
        "SELECT project_id FROM embeddings WHERE kind='task' AND ref_id=$1",
        [id],
      ),
    ).toEqual([{ project_id: change === "專案" ? q.id : p }]);
    expect(fake.embed.mock.calls.at(-1)?.[0].join(" ")).toContain(
      change === "內容" ? "新版範例" : "營收報表",
    );
  },
);

it("撤回不會讓推論中的舊版本復活；保存期縮短時立即停止讀取，清理後刪除向量", async () => {
  const p = await fixture();
  await turnOn();
  await msg("a", "報表草稿");
  const r = new Retrieval(db, {
    embed: async (texts) => {
      await unsend("a");
      return model().embed(texts);
    },
  });
  await r.indexBatch();
  expect(await db.query("SELECT id FROM embeddings")).toHaveLength(0);
  await msg("b", "上週的報表");
  await db.query(
    "UPDATE messages SET received_at=now()-interval '7 days' WHERE id='b'",
  );
  const live = new Retrieval(db, model());
  await live.indexBatch();
  expect(
    (await live.lookup("group-a", "報表", [], [p], true)).hits.map((h) => h.id),
  ).toEqual(["b"]);
  await db.query(
    "UPDATE settings SET value=jsonb_set(value,'{retention_days}','3')",
  );
  expect((await live.lookup("group-a", "報表", [], [p], true)).hits).toEqual(
    [],
  );
  await cleanup(db);
  expect(await db.query("SELECT id FROM embeddings")).toHaveLength(0);
  expect(
    (await db.one("SELECT text FROM messages WHERE id='b'")).text,
  ).toBeNull();
});
it("判讀從上週對話關聯到原任務，排除異群、近期與引用訊息；詳情在撤回後不再顯示時間", async () => {
  const p = await fixture();
  await turnOn();
  const id = await task(p);
  await db.query("INSERT INTO groups(id,name) VALUES('b','其他群')");
  await db.query(
    "INSERT INTO group_projects(group_id,project_id) VALUES('b',$1)",
    [p],
  );
  for (const [key, content, g] of [
    ["old", "上週討論營收報表", "group-a"],
    ["recent", "最近討論", "group-a"],
    ["quoted", "引用的格式要求", "group-a"],
    ["foreign", "他群的營收報表", "b"],
  ])
    await msg(key, content, g);
  await db.query(
    "UPDATE messages SET processed=true,received_at=CASE WHEN id='recent' THEN now() ELSE now()-interval '7 days' END",
  );
  const fake = model(),
    r = new Retrieval(db, fake);
  await r.indexBatch();
  await msg("new", "上週那個報表也要手機版", "group-a", "quoted");
  await db.query(
    "UPDATE groups SET first_pending_at=now()-interval '5 minutes'",
  );
  const classify: Classifier["classify"] = async (input) => {
    const ctx = input.context as { retrieved: { id: string }[] };
    expect(input.tasks).toHaveLength(0);
    expect(ctx.retrieved.map((h) => h.id).sort()).toEqual(["old", id].sort());
    expect(fake.embed.mock.lastCall?.[0][0]).toContain("引用的格式要求");
    return [
      {
        kind: "duplicate",
        title: "營收報表",
        summary: "報表",
        acceptance: [],
        sourceIds: ["new"],
        risks: [],
        missing: [],
        relatedTaskId: id,
        projectId: p,
        suggestions: [],
      },
    ];
  };
  await new Triage(db, { classify }, github, line, new Budget(db), r).process(
    "group-a",
  );
  expect((await referencedSources(db, id, "group-a"))[0]).toMatchObject({
    tasks: [{ id, title: "營收報表" }],
    messages: [expect.any(Date)],
  });
  await unsend("old");
  expect((await referencedSources(db, id, "group-a"))[0].messages).toEqual([]);
});
it("模型故障時索引排程重試、判讀不中斷；停用時不呼叫向量模型", async () => {
  const p = await fixture(),
    fake = model(),
    r = new Retrieval(db, fake);
  expect((await r.lookup("group-a", "報表", [], [p], false)).reason).toBe(
    "未啟用",
  );
  expect(fake.embed).not.toHaveBeenCalled();
  await turnOn();
  await msg("new", "嗨");
  fake.embed.mockRejectedValue(new Error("模擬離線"));
  await expect(r.indexBatch()).rejects.toThrow("模擬離線");
  expect(await r.indexBatch()).toBe(0);
  await new Triage(
    db,
    {
      classify: async (input) => {
        expect(input.context).not.toHaveProperty("retrieved");
        return [
          {
            kind: "ignore",
            title: "",
            summary: "",
            acceptance: [],
            sourceIds: ["new"],
            risks: [],
            missing: [],
            relatedTaskId: null,
            projectId: null,
            suggestions: [],
          },
        ];
      },
    },
    github,
    line,
    new Budget(db),
    r,
  ).process("group-a");
  expect(
    (await db.one("SELECT triage_failures FROM groups")).triage_failures,
  ).toBe(0);
  expect((await db.one("SELECT processed FROM messages")).processed).toBe(true);
  expect(
    await db.one("SELECT ok FROM service_health WHERE name='retrieval'"),
  ).toEqual({ ok: false });
  await db.query("UPDATE rag_pending SET available_at=now()");
  await new Retrieval(db, model()).indexBatch();
  expect(await db.one("SELECT kind FROM embeddings")).toEqual({
    kind: "message",
  });
});
it("候選依相似度排序，排除未綁定知識，遵守各類筆數及序列化長度上限", async () => {
  const p = await fixture();
  await turnOn();
  await db.query(
    "INSERT INTO messages(id,group_id,type,text) SELECT n::text,'group-a','text',CASE WHEN n=1 THEN '報表' ELSE '其他' END FROM generate_series(1,25) n",
  );
  const q = await db.one<{ id: string }>(
    "INSERT INTO projects(name,repo) VALUES('其他','x/y') RETURNING id",
  );
  await db.query("INSERT INTO groups(id,name) VALUES('b','其他')");
  await db.query(
    "INSERT INTO group_projects(group_id,project_id) VALUES('b',$1)",
    [q.id],
  );
  await db.query(
    "INSERT INTO project_knowledge(project_id,content,source) SELECT $1,'報表','manual' FROM generate_series(1,7)",
    [p],
  );
  await db.query(
    "INSERT INTO project_knowledge(project_id,content,source) VALUES($1,'異群機密','manual')",
    [q.id],
  );
  const r = new Retrieval(db, model());
  while (await r.indexBatch()) {}
  const get = async () =>
    (await r.lookup("group-a", "報表", [], [p, q.id], true)).hits;
  const hits = await get();
  expect(hits.filter((h) => h.kind === "message")).toHaveLength(20);
  expect(hits.filter((h) => h.kind === "knowledge")).toHaveLength(5);
  expect(hits.find((h) => h.kind === "message")?.id).toBe("1");
  expect(hits.some((h) => h.content === "異群機密")).toBe(false);
  await db.query("UPDATE messages SET text=repeat('很長的報表',5000)");
  while (await r.indexBatch()) {}
  expect(JSON.stringify(await get()).length).toBeLessThanOrEqual(20000);
});

it.each(
  ["設定", "索引"].flatMap((first) =>
    ["最後一個", "仍有其他群組", "同時增減"].map((mode) => ({ first, mode })),
  ),
)(
  "群組解除綁定與知識索引同時進行，$first先開始，$mode",
  async ({ first, mode }) => {
    const p = await fixture();
    const another = await db.one<{ id: string }>(
      "INSERT INTO projects(name,repo) VALUES('第二示範專案','sample/other') RETURNING id",
    );
    const added = await db.one<{ id: string }>(
      "INSERT INTO projects(name,repo) VALUES('新示範專案','sample/new') RETURNING id",
    );
    const removed = mode === "同時增減" ? [p, another.id] : [p];
    if (removed.length > 1)
      await db.query("INSERT INTO group_projects VALUES('group-a',$1)", [
        another.id,
      ]);
    if (mode === "仍有其他群組") {
      await db.query(
        "INSERT INTO groups(id,name) VALUES('group-b','第二群組')",
      );
      await db.query("INSERT INTO group_projects VALUES('group-b',$1)", [p]);
    }
    const waiting = await db.one<{ id: string; version: number }>(
      "INSERT INTO tasks(project_id,group_id,title,summary,status,approved_version,dedupe_key) VALUES($1,'group-a','範例任務','等待執行','queued',1,'Binding329') RETURNING id,version",
      [p],
    );
    await confirmTask(waiting.id);
    const refs = new Map<string, string>();
    await turnOn();
    for (const id of [...removed, added.id]) {
      const k = await db.one<{ id: string }>(
        "INSERT INTO project_knowledge(project_id,content,source) VALUES($1,'示範知識','manual') RETURNING id",
        [id],
      );
      refs.set(id, k.id);
    }
    const api = await buildApp(db);
    const headers = await session();
    const retrieval = new Retrieval(db, model());
    const kept = mode === "同時增減" ? [added.id] : [];
    const settings = async () => {
      const r = await api.inject({
        method: "PUT",
        url: "/api/groups/group-a",
        headers,
        payload: { name: "示範群組", enabled: false, project_ids: kept },
      });
      expect(r.statusCode, r.body).toBe(200);
    };
    const index = () => retrieval.indexBatch();
    try {
      const pinned = await db.one<{ id: string }>(
        "SELECT project_id AS id FROM project_knowledge WHERE project_id=ANY($1) ORDER BY created_at,id LIMIT 1",
        [removed],
      );
      await queuedAt(
        "SELECT id FROM projects WHERE id=$1 FOR UPDATE",
        pinned.id,
        first === "設定" ? settings : index,
        first === "設定" ? index : settings,
      );
      await index();
      await index();
      const visible = mode === "仍有其他群組" ? [p] : kept;
      expect(
        (
          await db.query<{ project_id: string }>(
            "SELECT project_id FROM group_projects ORDER BY project_id",
          )
        ).map((r) => r.project_id),
      ).toEqual(visible);
      expect(
        (
          await db.query<{ ref_id: string }>(
            "SELECT ref_id FROM embeddings WHERE kind='knowledge'",
          )
        ).map((r) => r.ref_id),
      ).toEqual(visible.map((id) => refs.get(id)));
      expect(await db.query("SELECT 1 FROM rag_pending")).toEqual([]);
      expect(await db.query("SELECT id FROM projects")).toHaveLength(3);
      expect(
        await db.one(
          "SELECT status,project_id,approved_version,version FROM tasks WHERE id=$1",
          [waiting.id],
        ),
      ).toMatchObject({
        status: "awaiting_approval",
        project_id: null,
        approved_version: null,
        version: waiting.version + removed.length + kept.length,
      });
    } finally {
      await api.close();
    }
  },
);
it("解除多個專案前已鎖住每個待解除專案，其他專案仍可取得外鍵", async () => {
  const p = await fixture();
  const q = await db.one<{ id: string }>(
    "INSERT INTO projects(name,repo) VALUES('另一範例','sample/also') RETURNING id",
  );
  const free = await db.one<{ id: string }>(
    "INSERT INTO projects(name,repo) VALUES('未變更範例','sample/free') RETURNING id",
  );
  await db.query("INSERT INTO group_projects VALUES('group-a',$1)", [q.id]);
  await turnOn();
  const k = await db.one<{ id: string }>(
    "INSERT INTO project_knowledge(project_id,content,source) VALUES($1,'沒有其他綁定','manual') RETURNING id",
    [p],
  );
  const api = await buildApp(db),
    headers = await session();
  const gate = await db.pool.connect();
  let pending: PromiseLike<{ statusCode: number }> | undefined;
  try {
    await gate.query("BEGIN");
    const owner = (await gate.query("SELECT pg_backend_pid() AS pid")).rows[0]
        .pid;
    await gate.query(
      "SELECT ticket FROM rag_pending WHERE kind='knowledge' AND ref_id=$1 FOR UPDATE",
      [k.id],
    );
    pending = Promise.resolve(
      api.inject({
        method: "PUT",
        url: "/api/groups/group-a",
        headers,
        payload: { name: "範例", enabled: false, project_ids: [] },
      }),
    );
    await waitForBlockedStatement(owner, /DELETE FROM group_projects/);
    const unlocked = await db.query(
      "SELECT id FROM projects WHERE id=ANY($1) FOR KEY SHARE SKIP LOCKED",
      [[p, q.id, free.id]],
    );
    expect(unlocked).toEqual([{ id: free.id }]);
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
    try {
      expect((await pending)?.statusCode).toBe(200);
    } finally {
      await api.close();
    }
  }
});

it("兩群組互換專案時，新增與解除綁定依同一個識別碼順序", async () => {
  const a = await fixture();
  const b = (
    await db.one(
      "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('示範乙','example/swap',true,now()) RETURNING id",
    )
  ).id as string;
  await db.query("INSERT INTO groups(id,name) VALUES('group-b','範例乙群組')");
  await db.query("INSERT INTO group_projects VALUES('group-b',$1)", [b]);
  const app = await buildApp(db),
    headers = await session();
  const save = async (group: string, project: string) => {
    const r = await app.inject({
      method: "PUT",
      url: "/api/groups/" + group,
      headers,
      payload: { name: "範例", enabled: false, project_ids: [project] },
    });
    expect(r.statusCode, r.body).toBe(200);
  };
  try {
    const [small, large] = [a, b].sort();
    const first =
      a === small ? () => save("group-a", b) : () => save("group-b", a);
    const second =
      a === small ? () => save("group-b", a) : () => save("group-a", b);
    await queuedAt(
      "SELECT id FROM projects WHERE id=$1 FOR UPDATE",
      large,
      first,
      second,
      async () => {
        expect(
          await db.query(
            "SELECT id FROM projects WHERE id=$1 FOR KEY SHARE SKIP LOCKED",
            [small],
          ),
        ).toEqual([]);
      },
    );
    expect(
      await db.query(
        "SELECT group_id,project_id FROM group_projects ORDER BY group_id",
      ),
    ).toEqual([
      { group_id: "group-a", project_id: b },
      { group_id: "group-b", project_id: a },
    ]);
  } finally {
    await app.close();
  }
});

it("設定等候較大的解除專案前已鎖住較小者", async () => {
  const a = await fixture();
  const b = (
    await db.one<{ id: string }>(
      "INSERT INTO projects(name,repo) VALUES('第三示範專案','example/sorted') RETURNING id",
    )
  ).id;
  await db.query("INSERT INTO group_projects VALUES('group-a',$1)", [b]);
  const [small, large] = [a, b].sort(),
    api = await buildApp(db),
    headers = await session();
  try {
    await queuedOperations(
      "SELECT id FROM projects WHERE id=$1 FOR UPDATE",
      large,
      [
        async () => {
          const r = await api.inject({
            method: "PUT",
            url: "/api/groups/group-a",
            headers,
            payload: { name: "範例群組", enabled: false, project_ids: [] },
          });
          expect(r.statusCode, r.body).toBe(200);
        },
      ],
      async () => {
        expect(
          await db.query(
            "SELECT id FROM projects WHERE id=$1 FOR KEY SHARE SKIP LOCKED",
            [small],
          ),
        ).toEqual([]);
      },
    );
    expect(await db.query("SELECT group_id FROM group_projects")).toEqual([]);
  } finally {
    await api.close();
  }
});

it.each([0, 1500])(
  "X1：兩群組互換專案，先解除較大專案的一方先到，兩筆都成功（放行前等 %i 毫秒）",
  async (pause) => {
    const a = await fixture();
    const b = (
      await db.one<{ id: string }>(
        "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('示範乙','example/swap',true,now()) RETURNING id",
      )
    ).id;
    const [small, large] = [a, b].sort();
    await db.query("DELETE FROM group_projects");
    await db.query("INSERT INTO groups(id,name) VALUES('group-b','範例乙群組')");
    await db.query(
      "INSERT INTO group_projects VALUES('group-a',$1),('group-b',$2)",
      [small, large],
    );
    const app = await buildApp(db),
      headers = await session();
    const save = (group: string, project: string) =>
      app.inject({
        method: "PUT",
        url: "/api/groups/" + group,
        headers,
        payload: { name: "範例", enabled: false, project_ids: [project] },
      });
    const errors = databaseErrors();
    let started = 0;
    try {
      const results = await queuedOperations(
        "SELECT id FROM projects WHERE id=$1 FOR UPDATE",
        large,
        [() => save("group-b", small), () => save("group-a", large)],
        // 等待時間只決定哪一筆先檢查死結，兩種時序都必須成功。
        async () => {
          if (++started === 2)
            await new Promise((resolve) => setTimeout(resolve, pause));
        },
      );
      expect(errors).toEqual([]);
      expect(results).toMatchObject([{ statusCode: 200 }, { statusCode: 200 }]);
      expect(
        await db.query(
          "SELECT group_id,project_id FROM group_projects ORDER BY group_id",
        ),
      ).toEqual([
        { group_id: "group-a", project_id: large },
        { group_id: "group-b", project_id: small },
      ]);
    } finally {
      vi.restoreAllMocks();
      await app.close();
    }
  },
);
