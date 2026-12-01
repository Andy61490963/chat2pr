import {
  withTransactionOrder,
  expectNoWriteTransaction,
  waitForBlockedStatement,
  queuedOperations,
  databaseErrors,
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
import { readFile } from "node:fs/promises";
import { createHmac } from "node:crypto";
vi.mock("../server/config.js", async (original) => ({
  ...(await original<typeof import("../server/config.js")>()),
  secrets: () => ({
    lineSecret: "fictional-secret",
    githubWebhookSecret: "fictional-github",
  }),
}));
import { emptyContext } from "../shared/project-context.js";
import {
  confirmTask,
  db,
  reset,
  fixture,
  session,
} from "./helpers.js";
import { buildApp } from "../server/app.js";
import { GitHub } from "../server/github.js";
import { syncOpenPullRequests } from "../server/pr-sync.js";
import { Budget } from "../server/budget.js";
import type { DbClient } from "../server/db.js";
import { Execution, type Runner } from "../server/execution.js";
import { Line } from "../server/line.js";
import {
  markRepoMissing,
  repoFound,
  repointRepo,
  syncProjectRepos,
  validatedWhileMissing,
} from "../server/repo-missing.js";
import type { Project } from "../shared/types.js";

beforeEach(reset);
afterEach(() => vi.restoreAllMocks());
afterAll(() => db.close());

// GitHub 的回答：找不到、還在原位，或在另一個位置。
const gone = { locateRepo: async () => null };
const here = {
  locateRepo: async (repo: string) => ({ id: 1, full_name: repo }),
};
const at = (full_name: string, id = 1) => ({
  locateRepo: async () => ({ id, full_name }),
});
const locate = (found: { id: number; full_name: string } | null) =>
  vi.spyOn(GitHub.prototype, "locateRepo").mockResolvedValue(found);

const project = (id: string) =>
  db.one<Project>("SELECT * FROM projects WHERE id=$1", [id]);
const task = (
  projectId: string,
  status: string,
  key: string,
  pr: number | null = null,
) =>
  db.one<{ id: string }>(
    "INSERT INTO tasks(project_id,group_id,title,summary,status,pr_number,pr_url,issue_url,dedupe_key) VALUES($1,'group-a','任務','內容',$2,$3,$4,$5,$6) RETURNING id",
    [
      projectId,
      status,
      pr,
      pr && `https://github.com/test/repo/pull/${pr}`,
      pr && `https://github.com/test/repo/issues/${pr + 100}`,
      key,
    ],
  );
const statusOf = (id: string) =>
  db.one<{
    status: string;
    project_id: string | null;
    last_error: string | null;
    pr_url: string | null;
    issue_url: string | null;
  }>(
    "SELECT status,project_id,last_error,pr_url,issue_url FROM tasks WHERE id=$1",
    [id],
  );
const notices = (kind = "repo_missing") =>
  db.query<{ text: string; task_id: string | null }>(
    "SELECT text,task_id FROM notifications WHERE kind=$1 ORDER BY created_at",
    [kind],
  );
const bindings = () => db.query("SELECT 1 FROM group_projects");
const webhook = (app: Awaited<ReturnType<typeof buildApp>>) => {
  let n = 0;
  return (event: string, payload: object, delivery?: string) => {
    const body = JSON.stringify(payload);
    return app.inject({
      method: "POST",
      url: "/webhooks/github",
      payload: body,
      headers: {
        "content-type": "application/json",
        "x-github-delivery": delivery ?? `d${++n}`,
        "x-github-event": event,
        "x-hub-signature-256":
          "sha256=" +
          createHmac("sha256", "fictional-github").update(body).digest("hex"),
      },
    });
  };
};

describe("儲存庫找不到時先停用並記下原狀", () => {
  it("儲存庫版本由身分與遺失狀態決定，重跑遷移與指定版本都不能覆寫", async () => {
    const id = await fixture();
    const version = () =>
      db.one("SELECT repo_revision FROM projects WHERE id=$1", [id]);
    expect(await version()).toEqual({ repo_revision: 1 });
    for (const [assignment, expected] of [
      ["repo_id=17", 1],
      ["description='補充說明',repo_revision=77", 1],
      ["repo_id=18", 2],
      ["repo_missing_at=now()", 3],
      ["repo_missing_at=now()", 3],
      ["repo_missing_at=NULL", 4],
      ["repo='example/renamed',repo_revision=1", 5],
    ] as const) {
      await db.query(`UPDATE projects SET ${assignment} WHERE id=$1`, [id]);
      expect(await version()).toEqual({ repo_revision: expected });
    }
    await db.migrate();
    await db.migrate();
    expect(await version()).toEqual({ repo_revision: 5 });
  });
  it("建立與編輯專案時表單無法指定儲存庫版本", async () => {
    const template = await project(await fixture());
    const app = await buildApp(db);
    const headers = await session();
    vi.spyOn(GitHub.prototype, "installation").mockResolvedValue(17);
    const payload = {
      ...template,
      repo: "example/version",
      enabled: false,
      repo_revision: 34,
    };
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        headers,
        payload,
      });
      expect(created.statusCode).toBe(200);
      const id = created.json().id;
      expect(created.json().repo_revision).toBe(1);
      const edited = await app.inject({
        method: "PUT",
        url: `/api/projects/${id}`,
        headers,
        payload: { ...payload, repo_revision: -2 },
      });
      expect(edited.statusCode).toBe(200);
      expect(edited.json().repo_revision).toBe(1);
      const changed = await withTransactionOrder(
        () =>
          app.inject({
            method: "PUT",
            url: `/api/projects/${id}`,
            headers,
            payload: { ...payload, base_branch: "example", repo_revision: -2 },
          }),
        /FROM groups g .*FOR NO KEY UPDATE OF g/i,
        /UPDATE projects SET name=/i,
      );
      expect(changed.statusCode).toBe(200);
      expect(changed.json().repo_revision).toBe(1);
      const deleted = await withTransactionOrder(
        () =>
          app.inject({ method: "DELETE", url: `/api/projects/${id}`, headers }),
        /FROM groups g .*FOR NO KEY UPDATE OF g/i,
        /FROM projects .*FOR UPDATE/i,
      );
      expect(deleted.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
  it("舊專案第一次遷移取得預設版本，重新遷移保留已增加的版本", async () => {
    const id = await fixture();
    const sql = await readFile(
      new URL("../server/schema.sql", import.meta.url),
      "utf8",
    );
    await db.transaction(async (c) => {
      await c.query("ALTER TABLE projects DROP COLUMN repo_revision");
      await c.query(sql);
      expect(
        (await c.query("SELECT repo_revision FROM projects WHERE id=$1", [id]))
          .rows,
      ).toEqual([{ repo_revision: 1 }]);
      await c.query("UPDATE projects SET repo='example/new' WHERE id=$1", [id]);
      await c.query(sql);
      expect(
        (await c.query("SELECT repo_revision FROM projects WHERE id=$1", [id]))
          .rows,
      ).toEqual([{ repo_revision: 2 }]);
    });
  });
  it.each(["遺失", "接回"])(
    "更新說明不影響同時盤點的%s結果",
    async (transition) => {
      const id = await fixture();
      if (transition === "接回") await syncProjectRepos(db, gone);
      await syncProjectRepos(db, {
        locateRepo: async (repo) => {
          await expectNoWriteTransaction();
          await db.query(
            "UPDATE projects SET description='新說明' WHERE id=$1",
            [id],
          );
          return transition === "遺失" ? null : { id: 17, full_name: repo };
        },
      });
      expect((await project(id)).enabled).toBe(transition === "接回");
      expect(await bindings()).toHaveLength(transition === "接回" ? 1 : 0);
    },
  );
  it("解除一個專案的綁定，只讓同群組的舊核准失效", async () => {
    const lost = await fixture();
    const other = await db.one<{ id: string }>(
      "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('範例乙','example/second',true,now()) RETURNING id",
    );
    await db.query("INSERT INTO groups(id,name,enabled) VALUES('group-b','範例乙群組',true)");
    await db.query("INSERT INTO group_projects(group_id,project_id) VALUES('group-a',$1),('group-b',$1)", [other.id]);
    const shared = await task(other.id, "queued", "shared");
    const separate = await task(other.id, "queued", "separate");
    await db.query("UPDATE tasks SET group_id='group-b' WHERE id=$1", [separate.id]);
    await db.query("UPDATE tasks SET approved_version=version");
    await confirmTask(shared.id);
    await confirmTask(separate.id);
    const state = () => db.query(
      "SELECT group_id,status,version,approved_version,task_project_confirmed(id) AS valid FROM tasks WHERE project_id=$1 ORDER BY group_id",
      [other.id],
    );
    const active = { status: "queued", version: 1, approved_version: 1, valid: true };
    expect(await state()).toEqual([{ group_id: "group-a", ...active }, { group_id: "group-b", ...active }]);
    await db.transaction((c) => markRepoMissing(c, "test/repo", "missing"));
    expect((await project(lost)).enabled).toBe(false);
    expect(await project(other.id)).toMatchObject({ enabled: true, repo_missing_at: null });
    expect(await state()).toEqual([
      { group_id: "group-a", status: "awaiting_approval", version: 2, approved_version: null, valid: false },
      { group_id: "group-b", ...active },
    ]);
  });

  it("定期查詢期間遺失又接回，較早的查詢結果不能再次停用專案", async () => {
    const id = await fixture();
    const queued = await task(id, "queued", "first");
    await syncProjectRepos(db, {
      locateRepo: async () => {
        await db.transaction((c) => markRepoMissing(c, "test/repo", "access"));
        await db.transaction((c) => repoFound(c, id, { id: 17, full_name: "test/repo" }));
        return null;
      },
    });
    expect(await project(id)).toMatchObject({ enabled: true, repo_missing_at: null });
    expect(await statusOf(queued.id)).toMatchObject({ project_id: id, status: "awaiting_approval" });
    expect(await bindings()).toHaveLength(1);
    expect(await notices()).toHaveLength(1);
    expect(await notices("repo_found")).toHaveLength(1);
  });

  it("定期檢查找不到：停用專案、暫時解除綁定、還沒做的任務交回人工、待合併的保留，且只提醒一次", async () => {
    const id = await fixture();
    const queued = await task(id, "queued", "q"),
      ready = await task(id, "ready", "r", 7),
      merged = await task(id, "merged", "m", 6);
    await syncProjectRepos(db, gone);
    await syncProjectRepos(db, gone);

    const p = await project(id);
    expect(p.enabled).toBe(false);
    expect(p.validated_at).toBeNull();
    expect(p.repo_missing_at).not.toBeNull();
    expect(p.validation_error).toContain("找不到");
    expect(p.repo_missing_state).toMatchObject({
      enabled: true,
      groups: ["group-a"],
      tasks: [queued.id],
      closed: [],
    });
    expect(await bindings()).toHaveLength(0);

    const q = await statusOf(queued.id);
    expect(q.status).toBe("awaiting_approval");
    expect(q.project_id).toBeNull();
    expect(q.last_error).toContain("儲存庫找不到了");
    // 不確定是不是刪除，PR 可能還在：待合併的任務不結束。
    const r = await statusOf(ready.id);
    expect(r.status).toBe("ready");
    expect(r.project_id).toBe(id);
    const m = await statusOf(merged.id);
    expect(m.status).toBe("merged");
    expect(m.project_id).toBe(id);

    const sent = await notices();
    expect(sent).toHaveLength(1);
    expect(sent[0].task_id).toBeNull();
    expect(sent[0].text).toContain("測試專案");
    expect(sent[0].text).toContain("test/repo");
    expect(sent[0].text).toContain("「測試群組」");
    expect(sent[0].text).toContain("1 個待合併的任務先保留");
    expect(sent[0].text).toContain("搬家");
  });

  it("遺失通知計入執行中與排隊的任務，兩筆皆交還人工", async () => {
    const id = await fixture();
    await task(id, "running", "started");
    await task(id, "queued", "waiting");
    await withTransactionOrder(
      () => syncProjectRepos(db, gone),
      /LOCK TABLE group_projects IN SHARE ROW EXCLUSIVE MODE/i,
      /SELECT gp.group_id FROM group_projects .*jsonb_array_elements_text\(p.repo_missing_state->'groups'\).*SELECT t.group_id FROM tasks .*ORDER BY g.id FOR NO KEY UPDATE OF g/i,
      /FROM projects .*FOR UPDATE/i,
    );
    expect(
      await db.query("SELECT status,approved_version,project_id FROM tasks"),
    ).toEqual(
      Array(2).fill({
        status: "awaiting_approval",
        approved_version: null,
        project_id: null,
      }),
    );
    expect((await notices())[0].text).toContain("2 個待處理或執行中的任務");
  });

  it("盤點未改變的儲存庫時不占用綁定表或群組列", async () => {
    const id = await fixture();
    await syncProjectRepos(db, here);
    const tx = vi.spyOn(db, "transaction");
    await syncProjectRepos(db, here);
    expect(tx).not.toHaveBeenCalled();
    expect(await project(id)).toMatchObject({
      enabled: true,
      repo_missing_at: null,
    });
  });

  it("GitHub 暫時查不到不算找不到", async () => {
    const id = await fixture();
    await syncProjectRepos(db, {
      locateRepo: async () => {
        throw Object.assign(new Error("server error"), { status: 502 });
      },
    });
    expect((await project(id)).repo_missing_at).toBeNull();
    expect(await bindings()).toHaveLength(1);
    expect(await notices()).toHaveLength(0);
  });

  it("剛建立、還沒驗證也沒綁群組的專案不會被提醒", async () => {
    await db.query(
      "INSERT INTO projects(name,repo) VALUES('新專案','new/repo')",
    );
    await syncProjectRepos(db, gone);
    expect(await notices()).toHaveLength(0);
  });

  it("找不到的期間不查 PR 狀態，接回後才繼續同步", async () => {
    const id = await fixture();
    await task(id, "ready", "r", 7);
    const pullState = vi.fn(async () => ({
      state: "open" as const,
      merged: false,
    }));
    await syncProjectRepos(db, gone);
    await syncOpenPullRequests(db, { pullState });
    expect(pullState).not.toHaveBeenCalled();
    await syncProjectRepos(db, here);
    await syncOpenPullRequests(db, { pullState });
    expect(pullState).toHaveBeenCalledTimes(1);
  });
});

describe("儲存庫接回後照原狀復原", () => {
  it("較早的接回結果不能蓋過查詢期間再次失去的存取權", async () => {
    const id = await fixture();
    await syncProjectRepos(db, gone);
    await syncProjectRepos(db, { locateRepo: async () => {
      await db.transaction(c => repoFound(c, id, { id: 17, full_name: "test/repo" }));
      await db.transaction(c => markRepoMissing(c, "test/repo", "access"));
      return { id: 17, full_name: "test/repo" };
    } });
    expect((await project(id)).repo_missing_at).not.toBeNull();
    expect(await bindings()).toHaveLength(0);
    expect(await notices("repo_found")).toHaveLength(1);
  });
  it("又找得到：重新啟用、綁回群組、任務掛回專案等管理者重新核准", async () => {
    const id = await fixture();
    const queued = await task(id, "queued", "q");
    await syncProjectRepos(db, gone);
    await withTransactionOrder(
      () => syncProjectRepos(db, here),
      /LOCK TABLE group_projects IN SHARE ROW EXCLUSIVE MODE/i,
      /FROM groups g .*ORDER BY g.id FOR NO KEY UPDATE OF g/i,
      /FROM projects .*FOR UPDATE/i,
    );
    await syncProjectRepos(db, here);

    const p = await project(id);
    expect(p.repo_missing_at).toBeNull();
    expect(p.repo_missing_state).toBeNull();
    expect(p.enabled).toBe(true);
    expect(p.validated_at).not.toBeNull();
    expect(p.validation_error).toBeNull();
    expect(Number(p.repo_id)).toBe(1);
    expect(await bindings()).toHaveLength(1);
    const q = await statusOf(queued.id);
    expect(q.status).toBe("awaiting_approval");
    expect(q.project_id).toBe(id);
    expect(q.last_error).toBeNull();

    const back = await notices("repo_found");
    expect(back).toHaveLength(1);
    expect(back[0].text).toContain("已自動接回並重新啟用");
    expect(back[0].text).toContain("綁回群組「測試群組」");
    expect(back[0].text).toContain("1 個任務已掛回這個專案");
  });

  it("搬到已安裝 App 的新位置：直接跟過去，什麼都不停用，PR 與 Issue 連結一起換", async () => {
    const id = await fixture();
    const ready = await task(id, "ready", "r", 7);
    // 第一次檢查記下固定編號，之後就用編號找。
    await syncProjectRepos(db, here);
    const locateRepo = vi.fn(async () => ({
      id: 1,
      full_name: "new-org/renamed",
    }));
    await syncProjectRepos(db, { locateRepo });
    await syncProjectRepos(db, { locateRepo });
    expect(locateRepo).toHaveBeenNthCalledWith(1, "test/repo", 1);
    expect(locateRepo).toHaveBeenNthCalledWith(2, "new-org/renamed", 1);

    const p = await project(id);
    expect(p.repo).toBe("new-org/renamed");
    expect(p.enabled).toBe(true);
    expect(p.validated_at).not.toBeNull();
    expect(p.repo_missing_at).toBeNull();
    expect(await bindings()).toHaveLength(1);
    const r = await statusOf(ready.id);
    expect(r.status).toBe("ready");
    expect(r.pr_url).toBe("https://github.com/new-org/renamed/pull/7");
    expect(r.issue_url).toBe("https://github.com/new-org/renamed/issues/107");

    expect(await notices()).toHaveLength(0);
    const moved = await notices("repo_found");
    expect(moved).toHaveLength(1);
    expect(moved[0].text).toContain("test/repo");
    expect(moved[0].text).toContain("new-org/renamed");
  });

  it("找不到之後才在新位置出現：改用新路徑並復原", async () => {
    const id = await fixture();
    await syncProjectRepos(db, gone);
    await syncProjectRepos(db, at("new-org/repo", 9));
    const p = await project(id);
    expect(p.repo).toBe("new-org/repo");
    expect(Number(p.repo_id)).toBe(9);
    expect(p.enabled).toBe(true);
    expect(await bindings()).toHaveLength(1);
    expect((await notices("repo_found"))[0].text).toContain(
      "已從 test/repo 搬到 new-org/repo",
    );
  });

  it("找不到的期間改過設定：接回並綁回群組，但要重新驗證才啟用", async () => {
    const id = await fixture();
    await syncProjectRepos(db, gone);
    await db.query("UPDATE projects SET config_version=config_version+1");
    await syncProjectRepos(db, here);
    const p = await project(id);
    expect(p.repo_missing_at).toBeNull();
    expect(p.enabled).toBe(false);
    expect(p.validated_at).toBeNull();
    expect(p.validation_error).toContain("改過設定");
    expect(await bindings()).toHaveLength(1);
  });

  it("舊版標記沒有記下原狀：改用新路徑，但要重新驗證並重新勾選群組", async () => {
    const id = await fixture();
    await db.query(
      "UPDATE projects SET repo_missing_at=now(),enabled=false,validated_at=NULL",
    );
    await db.query("DELETE FROM group_projects");
    await syncProjectRepos(db, at("new-org/repo", 9));
    const p = await project(id);
    expect(p.repo).toBe("new-org/repo");
    expect(p.repo_missing_at).toBeNull();
    expect(p.enabled).toBe(false);
    expect(p.validated_at).toBeNull();
    expect(p.validation_error).toContain("重新驗證");
    expect(await bindings()).toHaveLength(0);
    expect((await notices("repo_found"))[0].text).toContain("重新勾選");
  });

  it("新位置已經有另一個專案在用：不合併，標成找不到交給管理者", async () => {
    const id = await fixture();
    const other = await db.one<{ id: string }>(
      "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('第二個','other/repo',true,now()) RETURNING id",
    );
    await syncProjectRepos(db, {
      locateRepo: async (repo: string) =>
        repo === "test/repo"
          ? { id: 1, full_name: "other/repo" }
          : { id: 2, full_name: repo },
    });
    expect((await project(id)).repo).toBe("test/repo");
    expect((await project(id)).repo_missing_at).not.toBeNull();
    expect((await project(other.id)).repo_missing_at).toBeNull();
    expect((await project(other.id)).enabled).toBe(true);
  });
});

describe("GitHub Webhook", () => {
  it.each([
    ["說明", "description='更新範例說明'"],
    ["權限", "full_access=NOT full_access"],
    ["編號", "repo_id=17"],
    ["排隊", "validation_error=NULL"],
  ])(
    "移除存取權的查詢期間修改%s，仍立即停用且重送不重複通知",
    async (_label, edit) => {
      const id = await fixture();
      const app = await buildApp(db);
      const payload = {
        action: "removed",
        repositories_removed: [{ id: 17, full_name: "test/repo" }],
      };
      locate(null).mockImplementation(async () => {
        await expectNoWriteTransaction();
        await db.query(`UPDATE projects SET ${edit} WHERE id=$1`, [id]);
        return null;
      });
      try {
        for (let i = 0; i < 2; i++) {
          const response = await webhook(app)(
            "installation_repositories",
            payload,
          );
          expect(response.statusCode).toBe(200);
        }
        expect(await project(id)).toMatchObject({
          enabled: false,
          validated_at: null,
          repo_missing_at: expect.anything(),
        });
        expect(await bindings()).toHaveLength(0);
        expect(await notices()).toHaveLength(1);
      } finally {
        await app.close();
      }
    },
  );

  it.each(["移除", "搬家"])(
    "查詢期間接回儲存庫，Webhook 較早的%s結果作廢",
    async (change) => {
      const id = await fixture();
      await syncProjectRepos(db, at("test/repo", 17));
      const app = await buildApp(db);
      locate(null).mockImplementation(async () => {
        await syncProjectRepos(db, gone);
        await syncProjectRepos(db, at("test/repo", 17));
        return change === "移除" ? null : { id: 17, full_name: "example/old" };
      });
      try {
        const response = await webhook(app)("installation_repositories", {
          action: "removed",
          repositories_removed: [{ id: 17, full_name: "test/repo" }],
        });
        expect(response.statusCode).toBe(200);
        expect(await project(id)).toMatchObject({
          enabled: true,
          repo: "test/repo",
          repo_missing_at: null,
        });
        expect(await bindings()).toHaveLength(1);
        expect(await notices()).toHaveLength(1);
        expect(await notices("repo_found")).toHaveLength(1);
      } finally {
        await app.close();
      }
    },
  );

  it.each(["刪除", "移除存取權"])(
    "收到另一個已知儲存庫的舊%s事件，保留現在使用同名路徑的專案",
    async (event) => {
      const id = await fixture();
      await syncProjectRepos(db, at("test/repo", 21));
      const app = await buildApp(db);
      const lookup = locate(null);
      try {
        const repo = { id: 17, full_name: "test/repo" };
        const response =
          event === "刪除"
            ? await webhook(app)("repository", {
                action: "deleted",
                repository: repo,
              })
            : await webhook(app)("installation_repositories", {
                action: "removed",
                repositories_removed: [repo],
              });
        expect(response.statusCode).toBe(200);
        expect(await project(id)).toMatchObject({
          enabled: true,
          repo_missing_at: null,
        });
        expect(await bindings()).toHaveLength(1);
        expect(await notices()).toHaveLength(0);
        expect(lookup).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    },
  );

  it.each(["單一", "批次"])(
    "%s事件等候最後一個群組時，專案仍可由別的交易鎖定",
    async (size) => {
      const a = await fixture();
      const b = (
        await db.one<{ id: string }>(
          "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('範例乙','example/second',true,now()) RETURNING id",
        )
      ).id;
      await db.query(
        "INSERT INTO groups(id,name) VALUES('group-z','第二範例群組')",
      );
      await db.query(
        "INSERT INTO group_projects(group_id,project_id) VALUES('group-z',$1)",
        [b],
      );
      const ordered = size === "批次" ? [a, b].sort() : [a];
      const lastGroup = ordered.at(-1) === b ? "group-z" : "group-a";
      const app = await buildApp(db);
      const gate = await db.pool.connect();
      const remove = () =>
        webhook(app)("installation_repositories", {
          action: "removed",
          repositories_removed: (size === "批次"
            ? ["example/second", "test/repo"]
            : ["test/repo"]
          ).map((full_name) => ({ full_name })),
        }).then((r) => r.statusCode);
      locate(null);
      let result: Promise<number> | undefined;
      try {
        await gate.query("BEGIN");
        const {
          rows: [owner],
        } = await gate.query(
          "SELECT pg_backend_pid() AS pid FROM groups WHERE id=$1 FOR UPDATE",
          [lastGroup],
        );
        result = remove();
        await waitForBlockedStatement(owner.pid, /FROM groups g/);
        expect(
          await db.query(
            "SELECT id FROM projects WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE SKIP LOCKED",
            [ordered],
          ),
        ).toEqual(ordered.map((id) => ({ id })));
      } finally {
        try {
          await gate.query("ROLLBACK");
        } finally {
          gate.release();
        }
        try {
          await result;
        } finally {
          await app.close();
        }
      }
      expect(await result).toBe(200);
      expect(
        await db.query(
          "SELECT id FROM projects WHERE NOT enabled AND repo_missing_at IS NOT NULL ORDER BY id",
        ),
      ).toEqual(ordered.map((id) => ({ id })));
      expect(await notices()).toHaveLength(ordered.length);
    },
  );
  it("整批查詢後舊名稱由另一個專案使用，只處理當初查到的專案", async () => {
    const first = await fixture();
    const second = await db.one<{ id: string }>(
      "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('範例乙','example/second',true,now()) RETURNING id",
    );
    let replacement: string | undefined;
    locate(null).mockImplementation(async (repo) => {
      if (repo === "test/repo") {
        await db.query("UPDATE projects SET repo='example/moved' WHERE id=$1", [
          first,
        ]);
        replacement = (
          await db.one<{ id: string }>(
            "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('範例丙','test/repo',true,now()) RETURNING id",
          )
        ).id;
      }
      return null;
    });
    const app = await buildApp(db);
    try {
      const res = await webhook(app)("installation_repositories", {
        action: "removed",
        repositories_removed: [
          { full_name: "test/repo" },
          { full_name: "example/second" },
        ],
      });
      expect(res.statusCode).toBe(200);
      expect(await project(first)).toMatchObject({
        enabled: true,
        repo: "example/moved",
      });
      expect(await project(replacement!)).toMatchObject({
        enabled: true,
        repo: "test/repo",
        repo_missing_at: null,
      });
      expect(await project(second.id)).toMatchObject({
        enabled: false,
        repo_missing_at: expect.anything(),
      });
      expect(await notices()).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("儲存庫刪除或 App 被移出時立即處理，其他 deleted 事件不受影響", async () => {
    const id = await fixture(),
      app = await buildApp(db),
      send = webhook(app);
    const ready = await task(id, "ready", "r", 7);
    // 刪除標籤、分支保護等事件也帶 action=deleted 與 repository。
    await send("label", {
      action: "deleted",
      repository: { full_name: "test/repo" },
    });
    expect((await project(id)).repo_missing_at).toBeNull();

    // GitHub 的儲存庫名稱不分大小寫。
    await send("repository", {
      action: "deleted",
      repository: { full_name: "Test/Repo" },
    });
    expect((await project(id)).repo_missing_at).not.toBeNull();
    expect(await bindings()).toHaveLength(0);
    // 確定刪除，PR 也不在了。
    expect((await statusOf(ready.id)).status).toBe("closed");
    expect((await notices())[0].text).toContain("已在 GitHub 上刪除");
    expect((await notices())[0].text).toContain("1 個待合併的任務已結束");

    // 這裡的憑證是虛構的，問不到 GitHub，就照失去存取權處理。
    const other = await db.one<{ id: string }>(
      "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('第二個','test/other',true,now()) RETURNING id",
    );
    await send("installation_repositories", {
      action: "removed",
      repositories_removed: [{ id: 2, full_name: "test/other" }],
    });
    expect((await project(other.id)).repo_missing_at).not.toBeNull();
    expect(await notices()).toHaveLength(2);

    // 刪除的儲存庫在 GitHub 上還原後，結束的待合併任務一併恢復。
    await syncProjectRepos(db, {
      locateRepo: async (repo: string) =>
        repo === "test/repo" ? { id: 1, full_name: repo } : null,
    });
    expect((await project(id)).enabled).toBe(true);
    expect((await statusOf(ready.id)).status).toBe("ready");
    await app.close();
  });

  it("轉移與改名：依 GitHub 給的新位置跟過去，專案照常運作", async () => {
    const id = await fixture(),
      app = await buildApp(db),
      send = webhook(app);
    await send("repository", {
      action: "transferred",
      repository: { id: 55, full_name: "new-org/repo" },
      changes: { owner: { from: { organization: { login: "Test" } } } },
    });
    let p = await project(id);
    expect(p.repo).toBe("new-org/repo");
    expect(Number(p.repo_id)).toBe(55);
    expect(p.enabled).toBe(true);
    expect(await bindings()).toHaveLength(1);

    // 記下編號之後，改名靠編號對應。
    await send("repository", {
      action: "renamed",
      repository: { id: 55, full_name: "new-org/renamed" },
      changes: { repository: { name: { from: "something-else" } } },
    });
    p = await project(id);
    expect(p.repo).toBe("new-org/renamed");
    expect(p.repo_missing_at).toBeNull();
    expect(await notices()).toHaveLength(0);
    expect(await notices("repo_found")).toHaveLength(2);
    await app.close();
  });

  it("App 被移出原帳號但儲存庫在另一個已安裝的位置：跟過去，不停用", async () => {
    const id = await fixture(),
      app = await buildApp(db),
      send = webhook(app);
    const locateRepo = locate({ id: 1, full_name: "new-org/repo" });
    await send("installation", {
      action: "deleted",
      repositories: [{ id: 1, full_name: "test/repo" }],
    });
    expect(locateRepo).toHaveBeenCalledWith("test/repo", 1);
    const p = await project(id);
    expect(p.repo).toBe("new-org/repo");
    expect(p.enabled).toBe(true);
    expect(p.repo_missing_at).toBeNull();
    expect(await bindings()).toHaveLength(1);
    expect(await notices()).toHaveLength(0);
    await app.close();
  });

  it("App 裝到新的帳號或儲存庫時，馬上再找一次找不到的專案；平常的檢查可以先跳過它們", async () => {
    const id = await fixture(),
      app = await buildApp(db),
      send = webhook(app);
    await syncProjectRepos(db, gone);
    // 每 10 分鐘那次只查還在的專案，不會為了找不到的專案去問每個安裝。
    const locateRepo = locate({ id: 1, full_name: "new-org/repo" });
    await syncProjectRepos(db, GitHub.prototype, "present");
    expect(locateRepo).not.toHaveBeenCalled();
    expect((await project(id)).repo_missing_at).not.toBeNull();
    // 其他安裝事件（例如暫停）不會觸發。
    await send("installation", { action: "suspend" });
    expect(locateRepo).not.toHaveBeenCalled();
    await send("installation_repositories", {
      action: "added",
      repositories_added: [{ id: 1, full_name: "new-org/repo" }],
    });
    const p = await project(id);
    expect(p.repo).toBe("new-org/repo");
    expect(p.enabled).toBe(true);
    expect(p.repo_missing_at).toBeNull();
    expect(await bindings()).toHaveLength(1);
    await app.close();
  });
});

describe("管理 API", () => {
  it("找不到儲存庫的專案不能綁定群組；刪除專案時保留的待合併任務一併結束、歷史任務留著", async () => {
    const id = await fixture(),
      headers = await session(),
      app = await buildApp(db);
    const done = await task(id, "merged", "done", 3),
      ready = await task(id, "ready", "r", 7);
    const remove = () =>
      app.inject({ method: "DELETE", url: `/api/projects/${id}`, headers });
    expect((await remove()).statusCode).toBe(409);
    const allowed = await withTransactionOrder(
      () =>
        app.inject({
          method: "PUT",
          url: "/api/groups/group-a",
          headers,
          payload: { name: "範例群組", enabled: true, project_ids: [id] },
        }),
      /LOCK TABLE group_projects IN ROW EXCLUSIVE MODE/i,
      /FROM groups WHERE id=\$1 FOR UPDATE/i,
    );
    expect(allowed.statusCode).toBe(200);

    await syncProjectRepos(db, gone);
    const state = (await app.inject({ url: "/api/state", headers })).json();
    expect(state.projects[0].repo_missing_at).toBeTruthy();
    expect(state.projects[0].repo_missing_state.groups).toEqual(["group-a"]);
    expect(state.groups[0].project_ids).toEqual([]);
    expect(state.alerts[0].kind).toBe("repo_missing");

    const bind = await app.inject({
      method: "PUT",
      url: "/api/groups/group-a",
      headers,
      payload: { ...state.groups[0], project_ids: [id] },
    });
    expect(bind.statusCode).toBe(409);
    expect(bind.json().error).toContain("儲存庫目前找不到");

    expect((await remove()).statusCode).toBe(200);
    expect(await db.query("SELECT 1 FROM projects")).toHaveLength(0);
    const kept = await statusOf(done.id);
    expect(kept.status).toBe("merged");
    expect(kept.project_id).toBeNull();
    expect((await statusOf(ready.id)).status).toBe("closed");
    await app.close();
  });

  it("清除舊專案時會等候沒有綁定但仍有歷史任務的群組", async () => {
    const id = await fixture();
    await db.query("DELETE FROM group_projects WHERE project_id=$1", [id]);
    const history = await task(id, "merged", "history", 5);
    const app = await buildApp(db);
    const headers = await session();
    const gate = await db.pool.connect();
    let removal: Promise<number> | undefined;
    try {
      await gate.query("BEGIN");
      const {
        rows: [owner],
      } = await gate.query(
        "SELECT pg_backend_pid() pid FROM groups WHERE id='group-a' FOR SHARE",
      );
      removal = app
        .inject({ method: "DELETE", url: `/api/projects/${id}`, headers })
        .then((r) => r.statusCode);
      await waitForBlockedStatement(owner.pid, /FROM groups g/);
      expect(
        await db.query(
          "SELECT id FROM projects WHERE id=$1 FOR UPDATE NOWAIT",
          [id],
        ),
      ).toEqual([{ id }]);
      await gate.query("COMMIT");
      expect(await removal).toBe(200);
      expect(await statusOf(history.id)).toMatchObject({
        status: "merged",
        project_id: null,
      });
    } finally {
      await gate.query("ROLLBACK");
      gate.release();
      await removal;
      await app.close();
    }
  });

  it("沒有群組使用的專案可以刪除；還有群組在用時要先解除綁定", async () => {
    const id = await fixture(),
      headers = await session(),
      app = await buildApp(db);
    const remove = () =>
      app.inject({ method: "DELETE", url: `/api/projects/${id}`, headers });
    const blocked = await remove();
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error).toContain("先到群組頁解除綁定");
    await db.query("DELETE FROM group_projects");
    expect((await remove()).statusCode).toBe(200);
    expect(await db.query("SELECT 1 FROM projects")).toHaveLength(0);
    await app.close();
  });

  it("找不到儲存庫的專案可以改選另一個儲存庫：綁定與任務掛回，環境要重新驗證", async () => {
    const id = await fixture(),
      headers = await session(),
      app = await buildApp(db);
    const queued = await task(id, "queued", "q"),
      ready = await task(id, "ready", "r", 7);
    const put = async (repo: string) => {
      const p = await project(id);
      return app.inject({
        method: "PUT",
        url: `/api/projects/${id}`,
        headers,
        payload: {
          name: p.name,
          repo,
          description: p.description,
          base_branch: p.base_branch,
          image: p.image,
          install_command: p.install_command,
          test_command: p.test_command,
          sensitive_paths: p.sensitive_paths,
          index_paths: p.index_paths,
          enabled: false,
        },
      });
    };
    // 儲存庫還在的專案不能換。
    const refused = await put("other/place");
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toContain("請新增專案");

    await syncProjectRepos(db, here);
    await syncProjectRepos(db, gone);
    const version = (await project(id)).config_version;

    locate(null);
    expect((await put("other/place")).statusCode).toBe(403);

    await db.query(
      "INSERT INTO projects(name,repo) VALUES('第二個','taken/repo')",
    );
    locate({ id: 5, full_name: "taken/repo" });
    const taken = await put("taken/repo");
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error).toContain("另一個專案");

    locate({ id: 77, full_name: "other/place" });
    const saved = await put("other/place");
    expect(saved.statusCode).toBe(200);
    expect(saved.json().repo).toBe("other/place");
    const p = await project(id);
    expect(p.repo_missing_at).toBeNull();
    expect(p.repo_missing_state).toBeNull();
    expect(Number(p.repo_id)).toBe(77);
    expect(p.enabled).toBe(false);
    expect(p.validated_at).toBeNull();
    expect(p.config_version).toBe(version + 1);
    expect(await bindings()).toHaveLength(1);
    const q = await statusOf(queued.id);
    expect(q.status).toBe("awaiting_approval");
    expect(q.project_id).toBe(id);
    // 編號不同就是另一個儲存庫，原本的 PR 不在裡面。
    expect((await statusOf(ready.id)).status).toBe("closed");
    await app.close();
  });

  it("沒記到編號的專案改選儲存庫時當成搬家：待合併任務保留，連結換到新位置", async () => {
    const id = await fixture(),
      headers = await session(),
      app = await buildApp(db);
    const ready = await task(id, "ready", "r", 7);
    await syncProjectRepos(db, gone);
    locate({ id: 9, full_name: "new-org/repo" });
    const p = await project(id);
    const saved = await app.inject({
      method: "PUT",
      url: `/api/projects/${id}`,
      headers,
      payload: {
        name: p.name,
        repo: "new-org/repo",
        description: p.description,
        base_branch: p.base_branch,
        image: p.image,
        install_command: p.install_command,
        test_command: p.test_command,
        sensitive_paths: p.sensitive_paths,
        enabled: false,
      },
    });
    expect(saved.statusCode).toBe(200);
    const r = await statusOf(ready.id);
    expect(r.status).toBe("ready");
    expect(r.pr_url).toBe("https://github.com/new-org/repo/pull/7");
    expect(await bindings()).toHaveLength(1);
    await app.close();
  });

  it("重新檢查的舊結果不能接回剛再次遺失的儲存庫", async () => {
    const id = await fixture();
    await syncProjectRepos(db, gone);
    const headers = await session();
    const app = await buildApp(db, async () => {});
    locate(null).mockImplementation(async () => {
      await syncProjectRepos(db, here);
      await syncProjectRepos(db, gone);
      return { id: 1, full_name: "test/repo" };
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${id}/validate`,
        headers,
      });
      expect(res.statusCode).toBe(202);
      expect(await project(id)).toMatchObject({
        enabled: false,
        repo_missing_at: expect.anything(),
        validation_error: expect.stringContaining("找不到"),
      });
      expect(await bindings()).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("「重新檢查」先找儲存庫的新位置，找到就接回再排程驗證", async () => {
    const id = await fixture(),
      headers = await session(),
      queuedIds: string[] = [],
      app = await buildApp(db, async (projectId) => {
        queuedIds.push(projectId);
      });
    await syncProjectRepos(db, gone);
    const locateRepo = locate({ id: 9, full_name: "new-org/repo" });
    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${id}/validate`,
      headers,
    });
    expect(res.statusCode).toBe(202);
    expect(locateRepo).toHaveBeenCalledWith("test/repo", null);
    const p = await project(id);
    expect(p.repo).toBe("new-org/repo");
    expect(p.repo_missing_at).toBeNull();
    expect(await bindings()).toHaveLength(1);
    expect(queuedIds).toEqual([id]);
    await app.close();
  });
});

it("接回只掛回遺失前未執行的四種狀態，保留人工改派及重送結果", async () => {
  const id = await fixture();
  const other = await db.one<{ id: string }>(
    "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('示範專案二','example/second',true,now()) RETURNING id",
  );
  await db.query(
    "INSERT INTO group_projects(group_id,project_id) VALUES('group-a',$1)",
    [other.id],
  );
  const states = [
    "awaiting_approval",
    "queued",
    "failed",
    "budget_wait",
    "running",
    "reviewing",
  ];
  const created = [];
  for (const state of states) created.push((await task(id, state, state)).id);
  const changed = (await task(id, "failed", "reassigned")).id;
  const app = await buildApp(db);
  const headers = await session();
  const send = webhook(app);
  locate(null);
  try {
    const loss = await send("installation_repositories", {
      action: "removed",
      repositories_removed: [{ id: 17, full_name: "test/repo" }],
    });
    expect(loss.statusCode).toBe(200);
    expect((await project(id)).repo_missing_state?.tasks.sort()).toEqual(
      [...created.slice(0, 4), changed].sort(),
    );
    const assigned = await app.inject({
      method: "POST",
      url: `/api/tasks/${changed}/actions`,
      headers,
      payload: {
        action: "assign",
        version: (
          await db.one("SELECT version FROM tasks WHERE id=$1", [changed])
        ).version,
        project_id: other.id,
      },
    });
    expect(assigned.statusCode, assigned.body).toBe(200);
    const recovered = () =>
      send(
        "repository",
        {
          action: "renamed",
          repository: { id: 17, full_name: "test/repo" },
          changes: { repository: { name: { from: "repo" } } },
        },
        "ExampleRecovery329",
      );
    expect((await recovered()).statusCode).toBe(200);
    expect((await recovered()).statusCode).toBe(200);
    for (const [i, key] of created.entries())
      expect(await statusOf(key)).toMatchObject({
        project_id: i < 4 ? id : null,
        status: "awaiting_approval",
      });
    expect((await statusOf(changed)).project_id).toBe(other.id);
    expect(await notices("repo_found")).toHaveLength(1);
  } finally {
    await app.close();
  }
});

it.each(
  ["移除", "盤點遺失", "盤點接回", "改名", "轉移", "刪除"].flatMap((event) =>
    ["資訊", "基底"].map((setting) => ({ event, setting })),
  ),
)(
  "儲存$setting期間的$event依儲存庫身分生效一次",
  async ({ event, setting }) => {
    const id = await fixture();
    const ready = await task(id, "ready", "ready", 9);
    const pending = await task(id, "awaiting_approval", "approve");
    await db.query("UPDATE projects SET repo_id=17 WHERE id=$1", [id]);
    if (event === "盤點接回") await syncProjectRepos(db, gone);
    const app = await buildApp(db);
    const headers = await session();
    const before = await project(id);
    let edits = 0;
    async function edit() {
      if (edits++) return;
      const context = setting === "資訊";
      const r = await app.inject({
        method: "PUT",
        headers,
        url: `/api/projects/${id}${context ? "/context" : ""}`,
        payload: context
          ? {
              configVersion: before.config_version,
              context: { ...emptyContext, notes: "示範設定" },
            }
          : { ...before, enabled: false, base_branch: "sample" },
      });
      expect(r.statusCode, r.body).toBe(200);
      expect((await project(id)).config_version).toBeGreaterThan(
        before.config_version,
      );
    }
    try {
      if (event.startsWith("盤點")) {
        const check = () =>
          syncProjectRepos(
            db,
            {
              locateRepo: async (repo) => {
                await edit();
                return event === "盤點接回"
                  ? { id: 17, full_name: repo }
                  : null;
              },
            },
            event === "盤點接回" ? "missing" : "present",
          );
        await check();
        expect(!!(await project(id)).repo_missing_at).toBe(
          event === "盤點遺失",
        );
        await check();
      } else {
        const removed = event === "移除",
          moved = event === "改名" || event === "轉移";
        const payload = removed
          ? {
              action: "removed",
              repositories_removed: [{ id: 17, full_name: "test/repo" }],
            }
          : {
              action:
                event === "改名"
                  ? "renamed"
                  : event === "轉移"
                    ? "transferred"
                    : "deleted",
              repository: {
                id: 17,
                full_name: moved ? "example/new" : "test/repo",
              },
              changes: {
                repository: { name: { from: "repo" } },
                owner: { from: { user: { login: "test" } } },
              },
            };
        const send = () =>
          webhook(app)(
            removed ? "installation_repositories" : "repository",
            payload,
          );
        if (removed) {
          locate(null).mockImplementation(async () => {
            await edit();
            return null;
          });
          expect((await send()).statusCode).toBe(200);
        } else {
          const transaction = db.transaction.bind(db);
          const spy = vi.spyOn(db, "transaction").mockImplementation((work) =>
            transaction((c) =>
              work(
                new Proxy(c, {
                  get(target, key) {
                    if (key !== "query") return Reflect.get(target, key);
                    return async (sql: string, params?: unknown[]) => {
                      const result = await target.query(sql, params);
                      const checkpoint = moved
                        ? /FROM projects WHERE repo_id=/
                        : /INSERT INTO events/;
                      if (!edits && checkpoint.test(sql)) await edit();
                      return result;
                    };
                  },
                }),
              ),
            ),
          );
          try {
            expect((await send()).statusCode).toBe(200);
          } finally {
            spy.mockRestore();
          }
        }
        expect((await send()).statusCode).toBe(200);
      }
      expect(edits).toBeGreaterThan(0);
      const p = await project(id);
      const available = ["盤點接回", "改名", "轉移"].includes(event);
      expect(!!p.repo_missing_at).toBe(!available);
      if (event === "改名" || event === "轉移")
        expect(p.repo).toBe("example/new");
      expect(
        await notices(available ? "repo_found" : "repo_missing"),
      ).toHaveLength(1);
      expect((await statusOf(ready.id)).status).toBe(
        event === "刪除" ? "closed" : "ready",
      );
      if (!available) {
        expect(await bindings()).toHaveLength(0);
        const t = await db.one<{ version: number }>(
          "SELECT version FROM tasks WHERE id=$1",
          [pending.id],
        );
        const approval = await app.inject({
          method: "POST",
          url: `/api/tasks/${pending.id}/actions`,
          headers,
          payload: { action: "approve", version: t.version },
        });
        expect(approval.statusCode, approval.body).toBe(409);
      }
    } finally {
      await app.close();
    }
  },
);

it("群組實體順序與識別碼相反時，盤點先保護較小的群組且允許新增外鍵", async () => {
  const id = await fixture();
  await db.query(
    "INSERT INTO groups(id,name) VALUES('group-0','第一個範例群組')",
  );
  await db.query(
    "INSERT INTO group_projects(group_id,project_id) VALUES('group-0',$1)",
    [id],
  );
  expect(await db.query("SELECT id FROM groups ORDER BY ctid")).toEqual([
    { id: "group-a" },
    { id: "group-0" },
  ]);
  await queuedOperations(
    "SELECT id FROM groups WHERE id=$1 FOR UPDATE",
    "group-a",
    [() => syncProjectRepos(db, gone)],
    async () => {
      expect(
        await db.query(
          "SELECT id FROM groups WHERE id='group-0' FOR SHARE SKIP LOCKED",
        ),
      ).toEqual([]);
      expect(
        await db.query(
          "SELECT id FROM groups WHERE id='group-0' FOR KEY SHARE SKIP LOCKED",
        ),
      ).toEqual([{ id: "group-0" }]);
    },
  );
  expect((await project(id)).repo_missing_at).toBeTruthy();
  expect(await bindings()).toHaveLength(0);
});

describe("改名或轉移事件等綁定表時，其他操作先完成", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let headers: Awaited<ReturnType<typeof session>>;
  let send: ReturnType<typeof webhook>;
  let id: string;
  beforeEach(async () => {
    id = await fixture();
    app = await buildApp(db);
    headers = await session();
    send = webhook(app);
    locate(null);
  });
  afterEach(() => app.close());

  const actions = ["renamed", "transferred"] as const;
  const groupStop = "SELECT id FROM groups WHERE id=$1 FOR UPDATE";
  const projectStop = "SELECT id FROM projects WHERE id=$1 FOR UPDATE";
  const known = () =>
    db.query("UPDATE projects SET repo_id=17 WHERE id=$1", [id]);
  const lose = (c?: DbClient) => {
    const mark = (client: DbClient) =>
      markRepoMissing(client, "test/repo", "access");
    return c ? mark(c) : db.transaction(mark);
  };
  const move = (
    to = "example/new",
    action: (typeof actions)[number] = "transferred",
    delivery = "ExampleMove329",
  ) =>
    send(
      "repository",
      {
        action,
        repository: { id: 17, full_name: to },
        changes: {
          repository: { name: { from: "repo" } },
          owner: { from: { user: { login: "test" } } },
        },
      },
      delivery,
    );
  const removeAccess = (...repos: { id: number; full_name: string }[]) =>
    send(
      "installation_repositories",
      {
        action: "removed",
        repositories_removed: [{ id: 17, full_name: "test/repo" }, ...repos],
      },
      "ExampleRemoval329",
    );
  const addProject = (repo: string, c: DbClient = db.pool) =>
    c
      .query(
        "INSERT INTO projects(name,repo,enabled,validated_at) VALUES('範例乙',$1,true,now()) RETURNING id",
        [repo],
      )
      .then(({ rows }) => rows[0].id as string);
  const repoint = async () => {
    const payload = {
      ...(await project(id)),
      repo: "example/other",
      enabled: false,
    };
    return app.inject({
      method: "PUT",
      url: `/api/projects/${id}`,
      headers,
      payload,
    });
  };
  const place = async (target = id) =>
    db.one(
      `SELECT repo,repo_id::int AS repo_id,enabled,validated_at IS NOT NULL AS valid,repo_missing_at IS NOT NULL AS missing,
         (SELECT count(*)::int FROM group_projects WHERE project_id=p.id) AS bound FROM projects p WHERE id=$1`,
      [target],
    );
  const original = {
    repo: "test/repo",
    repo_id: null,
    enabled: true,
    valid: true,
    missing: false,
    bound: 1,
  };
  const relocated = { ...original, repo: "example/new", repo_id: 17 };
  const repointed = {
    ...original,
    repo: "example/other",
    repo_id: 99,
    enabled: false,
    valid: false,
  };

  /** 真正的驗證流程，只替換 GitHub 與執行器。 */
  async function validate() {
    const github = new GitHub();
    github.base = async () => "base-sha";
    github.archive = async () => new Blob(["archive"]).stream();
    const runner: Runner = {
      async upload() {},
      async call<T>() {
        return { exitCode: 0, stdout: "", stderr: "" } as T;
      },
    };
    return new Execution(
      db,
      github,
      new Line(db),
      new Budget(db),
      runner,
    ).validate(await project(id));
  }

  /** 從另一個連線確認事件正在等綁定表，而且還沒有鎖住任何群組或專案列。 */
  const expectMoveWaiting = () =>
    vi.waitFor(
      async () =>
        expect(
          await db.query(
            `SELECT ARRAY(SELECT h.relation::regclass::text FROM pg_locks h
               WHERE h.pid=w.pid AND h.granted AND h.mode<>'AccessShareLock'
                 AND h.relation IN ('groups'::regclass,'projects'::regclass)) AS locked
             FROM pg_locks w JOIN pg_stat_activity a USING(pid)
             WHERE a.datname=current_database() AND NOT w.granted
               AND w.relation='group_projects'::regclass AND w.mode='ShareRowExclusiveLock'`,
          ),
        ).toEqual([{ locked: [] }]),
      { timeout: 5000 },
    );

  /** 先到的操作停在 stop，事件再進來；兩筆都在等鎖，且事件等的是綁定表，才放行。 */
  async function overlap(
    first: () => PromiseLike<unknown>,
    event: () => PromiseLike<unknown> = () => move(),
    stop = groupStop,
  ) {
    let started = 0;
    const errors = databaseErrors();
    const results = await queuedOperations(
      stop,
      stop === groupStop ? "group-a" : id,
      [first, event],
      async () => {
        if (++started === 2) await expectMoveWaiting();
      },
    );
    expect(errors).toEqual([]);
    expect(results[1]).toMatchObject({ statusCode: 200 });
    return results[0];
  }

  /** 另一筆交易占住綁定表。事件查到專案並開始等候後，才在這筆交易完成異動。 */
  async function changeWhileWaiting(change: (c: DbClient) => Promise<unknown>) {
    const gate = await db.pool.connect();
    let event: Promise<{ statusCode: number }> | undefined;
    try {
      await gate.query("BEGIN");
      await gate.query(
        "LOCK TABLE group_projects IN SHARE ROW EXCLUSIVE MODE",
      );
      event = Promise.resolve(move());
      await expectMoveWaiting();
      await change(gate);
      await gate.query("COMMIT");
    } finally {
      await gate.query("ROLLBACK");
      gate.release();
      await event;
    }
    expect((await event)?.statusCode).toBe(200);
  }
  const reconnectByValidation = async (c: DbClient) =>
    validatedWhileMissing(
      c,
      (
        await c.query(
          "UPDATE projects SET validated_at=now(),validation_error=NULL WHERE id=$1 RETURNING *",
          [id],
        )
      ).rows[0] as Project,
    );

  it.each(actions)("R0：移除完成後才收到 %s，移到新位置並接回", async (action) => {
    await known();
    expect((await removeAccess()).statusCode).toBe(200);
    expect(await place()).toMatchObject({ missing: true, bound: 0 });
    expect((await move("example/new", action)).statusCode).toBe(200);
    expect(await place()).toEqual(relocated);
  });

  it.each(actions)(
    "R1：移除先取得表鎖、%s 在等，最後移到新位置並接回；重送與定期檢查不再改變",
    async (action) => {
      await known();
      expect(
        await overlap(removeAccess, () => move("example/new", action)),
      ).toMatchObject({ statusCode: 200 });
      expect(await place()).toEqual(relocated);
      expect((await move("example/new", action)).statusCode).toBe(200);
      expect(await place()).toEqual(relocated);
      for (const scope of ["present", "all"] as const) {
        await syncProjectRepos(db, at("example/new", 17), scope);
        expect(await place()).toEqual(relocated);
      }
    },
  );

  it.each(actions)("R2：連續兩次 %s 同時等鎖，使用後到的名稱", async (action) => {
    await known();
    const last = { ...relocated, repo: "test/c" };
    expect(
      await overlap(
        () => move("test/b", action, "ExampleFirst329"),
        () => move("test/c", action),
        projectStop,
      ),
    ).toMatchObject({ statusCode: 200 });
    expect(await place()).toEqual(last);
    for (const scope of ["present", "all"] as const) {
      await syncProjectRepos(db, at("test/c", 17), scope);
      expect(await place()).toEqual(last);
    }
  });

  it.each(actions)("R3：%s 先到、移除在等，保留新位置", async (action) => {
    await known();
    const results = await queuedOperations(projectStop, id, [
      () => move("example/new", action),
      () => removeAccess(),
    ]);
    expect(results).toMatchObject([{ statusCode: 200 }, { statusCode: 200 }]);
    expect(await place()).toEqual(relocated);
  });

  it("V2：沒有對應專案的轉移不等綁定表", async () => {
    await db.query("UPDATE projects SET repo_id=18,repo='example/kept'");
    const gate = await db.pool.connect();
    let event: Promise<{ statusCode: number }> | undefined;
    try {
      await gate.query("BEGIN");
      await gate.query("LOCK TABLE group_projects IN ROW EXCLUSIVE MODE");
      event = Promise.resolve(move());
      expect(
        await Promise.race([
          event.then((r) => r.statusCode),
          new Promise((resolve) => setTimeout(resolve, 3000, "仍在等鎖")),
        ]),
      ).toBe(200);
    } finally {
      await gate.query("ROLLBACK");
      gate.release();
      await event;
    }
    expect(await place()).toEqual({
      ...original,
      repo: "example/kept",
      repo_id: 18,
    });
  });

  it("新位置已有其他專案：照現有規則標成遺失，不改動另一個專案", async () => {
    await known();
    let other = "";
    await changeWhileWaiting(async (c) => {
      other = await addProject("example/new", c);
    });
    expect(await place()).toEqual({
      ...original,
      repo_id: 17,
      enabled: false,
      valid: false,
      missing: true,
      bound: 0,
    });
    expect(await place(other)).toEqual({
      ...original,
      repo: "example/new",
      bound: 0,
    });
  });

  it("固定編號在等待時遺失後又接回：編號仍是 17，接受轉移", async () => {
    await known();
    await changeWhileWaiting(async (c) => {
      await lose(c);
      await repoFound(c, id, { id: 17, full_name: "test/repo" });
    });
    expect(await place()).toEqual(relocated);
  });

  it.each(["固定編號", "舊名稱"])(
    "第一次以%s找到已遺失的專案，等待時由驗證接回：保留接回結果",
    async (found) => {
      if (found === "固定編號") await known();
      await lose();
      expect(await overlap(validate)).toEqual({ ok: true });
      expect(await place()).toEqual(original);
    },
  );

  it.each(["固定編號", "舊名稱"])(
    "V1：第一次以%s找到專案，等待時管理者改用其他儲存庫：保留管理者的選擇",
    async (found) => {
      if (found === "固定編號") await known();
      await lose();
      locate({ id: 99, full_name: "example/other" });
      expect(await overlap(repoint)).toMatchObject({ statusCode: 200 });
      expect(await place()).toEqual(repointed);
    },
  );

  // 目前沒有操作會產生下面兩種狀態，所以直接改資料，分別確認舊名稱備援的兩個條件。
  it("第一次以固定編號找到專案，重查時編號是空的：不可改用舊名稱", async () => {
    await known();
    await changeWhileWaiting((c) =>
      c.query("UPDATE projects SET repo_id=NULL WHERE id=$1", [id]),
    );
    expect(await place()).toEqual(original);
  });

  it("第一次以舊名稱找到時已遺失，等待時版本加 1 但仍遺失：不依舊名稱移動", async () => {
    await lose();
    await changeWhileWaiting((c) =>
      c.query("UPDATE projects SET repo='Test/Repo' WHERE id=$1", [id]),
    );
    expect(await place()).toEqual({
      ...original,
      repo: "Test/Repo",
      enabled: false,
      valid: false,
      missing: true,
      bound: 0,
    });
  });

  it("以舊名稱找到的專案在等待時被移除：移到新位置並接回", async () => {
    expect(await overlap(removeAccess)).toMatchObject({ statusCode: 200 });
    expect(await place()).toEqual(relocated);
  });

  it.each([
    [17, relocated],
    [99, { ...original, repo_id: 99 }],
  ] as const)(
    "以舊名稱找到的專案在等待時補上編號 %i，只有 17 才接受",
    async (repoId, expected) => {
      await overlap(() => syncProjectRepos(db, at("test/repo", repoId)));
      expect(await place()).toEqual(expected);
    },
  );

  it("以舊名稱找到的專案在等待時移除、驗證接回又移除：不依舊名稱移動", async () => {
    await changeWhileWaiting(async (c) => {
      await lose(c);
      await reconnectByValidation(c);
      await lose(c);
    });
    expect(await place()).toEqual({
      ...original,
      enabled: false,
      valid: false,
      missing: true,
      bound: 0,
    });
  });

  it("等待時另一個專案補上編號 17：只移動另一個專案", async () => {
    const other = await addProject("example/second");
    await db.query("INSERT INTO group_projects VALUES('group-a',$1)", [other]);
    await overlap(() =>
      syncProjectRepos(db, {
        locateRepo: async (repo) => {
          if (repo !== "example/second") throw new Error("暫時查不到");
          return { id: 17, full_name: repo };
        },
      }),
    );
    expect(await place(other)).toEqual(relocated);
    expect(await place()).toEqual(original);
  });

  it.each(["搬走", "由管理者改用其他儲存庫"])(
    "等待時原專案%s，舊名稱改由沒有編號的新專案使用：兩個專案都不動",
    async (change) => {
      const manual = change !== "搬走";
      if (manual) await lose();
      const elsewhere = { id: 99, full_name: "example/other" };
      let replacement = "";
      await changeWhileWaiting(async (c) => {
        if (manual) await repointRepo(c, await project(id), elsewhere);
        else await repoFound(c, id, elsewhere);
        replacement = await addProject("test/repo", c);
      });
      expect(await place()).toMatchObject({
        repo: "example/other",
        repo_id: 99,
        missing: false,
        bound: 1,
      });
      expect(await place(replacement)).toEqual({ ...original, bound: 0 });
    },
  );

  describe.each(["操作先到", "轉移先到"])("%s", (order) => {
    const eventFirst = order === "轉移先到";
    /** 兩筆都確認在等鎖才放行；回傳操作的結果，失敗時回傳錯誤。 */
    async function cross(
      operation: () => PromiseLike<unknown>,
      needsTable = true,
    ) {
      const work = () =>
        Promise.resolve(operation()).catch((error: unknown) => error);
      const errors = databaseErrors();
      let started = 0;
      const results = await queuedOperations(
        groupStop,
        "group-a",
        eventFirst ? [() => move(), work] : [work, () => move()],
        async () => {
          if (++started === 2 && needsTable && !eventFirst)
            await expectMoveWaiting();
        },
      );
      expect(errors).toEqual([]);
      const [event, result] = eventFirst ? results : [...results].reverse();
      expect(event).toMatchObject({ statusCode: 200 });
      return result;
    }

    it("批次結束與轉移都完成", async () => {
      await known();
      const { id: waiting } = await task(id, "awaiting_approval", "Batch329");
      const result = await cross(
        () =>
          app.inject({
            method: "POST",
            url: "/api/tasks/batch-end",
            headers,
            payload: {
              tasks: [{ id: waiting, status: "awaiting_approval", version: 1 }],
              end_reason: "duplicate",
              notify: false,
            },
          }),
        false,
      );
      expect(result).toMatchObject({ statusCode: 200 });
      expect((await statusOf(waiting)).status).toBe("rejected");
      expect(await place()).toEqual(relocated);
    });

    it("一次移除兩個專案：轉移的專案接回，另一個標成遺失", async () => {
      await known();
      const other = await addProject("example/second");
      await db.query("INSERT INTO group_projects VALUES('group-a',$1)", [
        other,
      ]);
      expect(
        await cross(() => removeAccess({ id: 18, full_name: "example/second" })),
      ).toMatchObject({ statusCode: 200 });
      expect(await place()).toEqual(relocated);
      expect(await place(other)).toMatchObject({ missing: true, bound: 0 });
    });

    it("群組解除綁定與轉移都完成", async () => {
      await known();
      expect(
        await cross(() =>
          app.inject({
            method: "PUT",
            url: "/api/groups/group-a",
            headers,
            payload: { name: "測試群組", enabled: false, project_ids: [] },
          }),
        ),
      ).toMatchObject({ statusCode: 200 });
      expect(await place()).toEqual({ ...relocated, bound: 0 });
    });

    it("驗證接回：先完成的一方有效", async () => {
      await known();
      await lose();
      const result = await cross(validate);
      if (eventFirst) expect(result).toMatchObject({ statusCode: 409 });
      else expect(result).toEqual({ ok: true });
      expect(await place()).toEqual(eventFirst ? relocated : original);
    });

    it("管理者改用其他儲存庫：先完成的一方有效", async () => {
      await known();
      await lose();
      locate({ id: 99, full_name: "example/other" });
      expect(await cross(repoint)).toMatchObject({
        statusCode: eventFirst ? 409 : 200,
      });
      expect(await place()).toEqual(eventFirst ? relocated : repointed);
    });
  });
});
