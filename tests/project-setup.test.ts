import {
  withTransactionOrder,
  groupsBeforeProject,
  waitForBlockedStatement,
} from "./transaction-order.js";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { db, fixture, reset, session } from "./helpers.js";
import { buildApp } from "../server/app.js";
import { GitHub } from "../server/github.js";
import {
  Execution,
  type Runner,
  type PhaseResult,
} from "../server/execution.js";
import { Line } from "../server/line.js";
import { Budget } from "../server/budget.js";
import type { Project } from "../shared/types.js";
import { prReport } from "../server/pr-body.js";
import { Octokit } from "@octokit/rest";
import { emptyContext, type InputQuestion } from "../shared/project-context.js";
vi.mock("../server/config.js", async (original) => ({
  ...(await original<typeof import("../server/config.js")>()),
  secrets: () => ({ openaiKey: "fictional-setup-key" }),
}));

let app: Awaited<ReturnType<typeof buildApp>>;
const files = {
  "package.json": '{"scripts":{"test":"vitest run","build":"vite build"}}',
};
const answer = {
  summary: "",
  questions: [] as InputQuestion[],
  install: "npm ci",
  test: "npm test",
  verification: "tests",
  dataSource: "none",
  limitations: "",
  explanation: "依套件腳本安裝並執行測試",
  evidence: [{ path: "package.json", quote: '"test":"vitest run"' }],
};
beforeEach(async () => {
  await reset();
  await db.query("DELETE FROM service_health");
  await db.query(
    "UPDATE settings SET value=jsonb_set(value,'{ai_mode}','\"subscription\"')",
  );
});
afterEach(async () => {
  await app?.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(() => db.close());

async function scenario() {
  const id = await fixture();
  await db.query(
    "UPDATE projects SET setup_mode='auto',install_command='',test_command='',enabled=false,validated_at=NULL WHERE id=$1",
    [id],
  );
  const github = new GitHub();
  github.base = vi.fn(async () => "fixed-commit");
  github.setupContext = vi.fn(async () => ({
    files,
    locks: [{ path: "package-lock.json", sha: "lock-sha" }],
  }));
  github.archive = vi.fn(async () => new Blob(["來源"]).stream());
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  let response = { ...answer },
    fail = "",
    changedFiles = false;
  const runner: Runner = {
    account: async () => ({
      allowed: true,
      checkedAt: new Date().toISOString(),
    }),
    upload: vi.fn(async () => {}),
    call: async <T>(path: string, raw: unknown): Promise<T> => {
      const body = raw as Record<string, unknown>;
      calls.push({ path, body });
      return {
        exitCode: body.phase === fail ? 1 : 0,
        stderr: body.phase === fail ? "缺少測試資料庫" : "",
        stdout:
          path === "ai"
            ? JSON.stringify({ final: JSON.stringify(response) })
            : body.phase === "collect"
              ? JSON.stringify({
                  files: changedFiles ? [{ path: "package.json" }] : [],
                })
              : "全部通過",
      } as T;
    },
  };
  const execution = new Execution(
    db,
    github,
    new Line(db),
    new Budget(db),
    runner,
  );
  app = await buildApp(db, async (projectId) => {
    await execution.validate(
      await db.one<Project>("SELECT * FROM projects WHERE id=$1", [projectId]),
    );
  });
  const headers = await session();
  const validate = () =>
    app.inject({
      method: "POST",
      url: `/api/projects/${id}/validate`,
      headers,
    });
  const project = () =>
    db.one<Project>("SELECT * FROM projects WHERE id=$1", [id]);
  return {
    id,
    github,
    runner,
    execution,
    calls,
    validate,
    project,
    headers,
    change: (overrides: Partial<typeof answer>) => {
      response = { ...answer, ...overrides };
    },
    fail: (phase: string) => {
      fail = phase;
    },
    mutate: () => {
      changedFiles = true;
    },
  };
}

it("管理 API 新增預設自動；驗證成功才保存命令並啟用，手動欄位不被覆寫", async () => {
  const s = await scenario();
  expect((await s.validate()).statusCode).toBe(202);
  const p = await s.project();
  expect(p).toMatchObject({
    enabled: true,
    install_command: "",
    test_command: "",
    setup_status: "安裝與測試通過",
  });
  expect(p.setup_plan).toMatchObject({
    branch: "main",
    sha: "fixed-commit",
    install: "npm ci",
    test: "npm test",
    verification: "tests",
  });
  expect(
    s.calls
      .filter((c) => c.path === "phase")
      .map((c) => [c.body.phase, c.body.command]),
  ).toEqual([
    ["install", "npm ci"],
    ["test", "npm test"],
    ["collect", undefined],
  ]);
  expect(s.calls.at(-1)?.path).toBe("dispose");
  vi.spyOn(GitHub.prototype, "installation").mockResolvedValue(1);
  const created = await app.inject({
    method: "POST",
    url: "/api/projects",
    headers: s.headers,
    payload: {
      name: "新專案",
      repo: "test/new",
      base_branch: "develop",
      image: "worker:test",
      sensitive_paths: [],
      enabled: false,
    },
  });
  expect(created.statusCode).toBe(200);
  expect(created.json()).toMatchObject({
    setup_mode: "auto",
    test_command: "",
  });
});

it("相同建置設定沿用已驗證命令；鎖定檔變動必須重新判讀", async () => {
  const s = await scenario();
  await s.validate();
  await s.validate();
  expect(s.calls.filter((c) => c.path === "ai")).toHaveLength(1);
  s.github.setupContext = async () => ({
    files,
    locks: [{ path: "package-lock.json", sha: "new-lock" }],
  });
  await s.validate();
  expect(s.calls.filter((c) => c.path === "ai")).toHaveLength(2);
});

it("從管理 API 更換分支或模式，清除舊驗證與 AI 設定並增加版本", async () => {
  const s = await scenario();
  await s.validate();
  const p = await s.project();
  const updated = await app.inject({
    method: "PUT",
    url: `/api/projects/${s.id}`,
    headers: s.headers,
    payload: { ...p, base_branch: "develop", enabled: false },
  });
  expect(updated.statusCode).toBe(200);
  expect(updated.json()).toMatchObject({
    validated_at: null,
    setup_plan: null,
    config_version: p.config_version + 1,
  });
  await s.validate();
  expect((await s.project()).setup_plan?.branch).toBe("develop");
  expect(s.calls.filter((c) => c.path === "ai")).toHaveLength(2);
});

it.each(["install", "test"])(
  "%s 失敗不會改用跳過命令，停用並清理容器",
  async (phase) => {
    const s = await scenario();
    s.fail(phase);
    expect((await s.validate()).statusCode).toBeGreaterThanOrEqual(400);
    expect(await s.project()).toMatchObject({
      enabled: false,
      validated_at: null,
      setup_plan: null,
    });
    expect((await s.project()).validation_error).toContain("缺少測試資料庫");
    expect(s.calls.filter((c) => c.path === "ai")).toHaveLength(3);
    expect(s.calls.at(-1)?.path).toBe("dispose");
  },
);

it.each([
  "true",
  "echo done",
  "npm test || true",
  "vitest run --passWithNoTests",
])("拒絕以 %s 假裝測試通過", async (test) => {
  const s = await scenario();
  s.change({ test });
  expect((await s.validate()).statusCode).toBe(422);
  expect(s.calls.some((c) => c.path === "phase")).toBe(false);
  expect((await s.project()).enabled).toBe(false);
});

it("虛構引用與不足資訊皆不執行安裝", async () => {
  const s = await scenario();
  s.change({ evidence: [{ path: "other/package.json", quote: "vitest run" }] });
  expect((await s.validate()).statusCode).toBe(422);
  s.change({
    verification: "needs_input",
    explanation: "請提供測試資料庫的隔離環境",
    test: "",
    install: "",
  });
  const result = await s.validate();
  expect(result.statusCode).toBe(202);
  expect((await s.project()).setup_input?.details).toContain(
    "請提供測試資料庫",
  );
  expect((await s.project()).setup_input?.reason).toContain("你才知道的資訊");
  const alerts = async () =>
    (
      await app.inject({ method: "GET", url: "/api/state", headers: s.headers })
    ).json().alerts;
  expect(await alerts()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "project_input", project_id: s.id }),
    ]),
  );
  // 舊版補問只在通知鍵裡記錄問題編號，還在等回答時也要能直達專案。
  await db.query(
    "UPDATE notifications SET dedupe_key=$1 WHERE kind='project_input'",
    ["project-input:" + (await s.project()).setup_input!.id],
  );
  expect(await alerts()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "project_input", project_id: s.id }),
    ]),
  );
  expect(s.calls.some((c) => c.path === "phase")).toBe(false);
});

it("判讀沙箱限制是系統錯誤，不建立補問或要求使用者修復容器", async () => {
  const s = await scenario();
  s.change({
    verification: "needs_input",
    install: "",
    test: "",
    summary: "沙箱阻止命令啟動",
    explanation: "嘗試 exec 遭到 operation not permitted",
    questions: [{ kind: "information", question: "請管理者提供可寫入的容器" }],
  });
  expect((await s.validate()).statusCode).toBe(503);
  expect((await s.project()).setup_input).toBeNull();
  expect(
    await db.query("SELECT 1 FROM notifications WHERE kind='project_input'"),
  ).toHaveLength(0);
  expect(s.calls.at(-1)?.path).toBe("dispose");
});

it("第一次測試失敗後 AI 使用診斷自行調整，成功才啟用，不要求使用者安裝服務", async () => {
  const s = await scenario(),
    call = s.runner.call;
  let attempts = 0;
  s.runner.call = async <T>(path: string, raw: unknown): Promise<T> => {
    if (
      path === "phase" &&
      (raw as { phase: string }).phase === "test" &&
      attempts++ === 0
    )
      return { exitCode: 1, stdout: "", stderr: "本機 Redis 尚未啟動" } as T;
    return call<T>(path, raw);
  };
  expect((await s.validate()).statusCode).toBe(202);
  expect(attempts).toBe(2);
  const prompts = s.calls
    .filter((c) => c.path === "ai")
    .map((c) => JSON.stringify(c.body));
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("本機 Redis 尚未啟動");
  expect(await s.project()).toMatchObject({ enabled: true, setup_input: null });
  expect(
    await db.query("SELECT 1 FROM notifications WHERE kind='project_input'"),
  ).toHaveLength(0);
});

it("實際失敗需要私有資料時只發布白話問題，技術細節分開保存並清理", async () => {
  const s = await scenario(),
    call = s.runner.call;
  let attempts = 0;
  s.runner.call = async <T>(path: string, raw: unknown): Promise<T> => {
    if (path === "phase" && (raw as { phase: string }).phase === "test") {
      attempts++;
      s.change({
        verification: "needs_input",
        install: "",
        test: "",
        summary: "還缺測試用的資料，暫時無法完成驗證。",
        explanation: "已嘗試執行測試；找不到初始化資料。",
        questions: [
          {
            kind: "information",
            question:
              "測試資料放在哪裡？可以提供檔案位置，不知道也可以直接說。",
          },
        ],
      });
      return { exitCode: 1, stdout: "", stderr: "缺少初始化資料" } as T;
    }
    return call<T>(path, raw);
  };
  expect((await s.validate()).statusCode).toBe(202);
  expect(attempts).toBe(1);
  expect((await s.project()).setup_input).toMatchObject({
    reason: "還缺測試用的資料，暫時無法完成驗證。",
    details: "已嘗試執行測試；找不到初始化資料。",
  });
  expect(s.calls.at(-1)?.path).toBe("dispose");
  await s.validate();
  expect(attempts).toBe(1);
});

it("自動調整期間設定變更，不能繼續舊版本測試或啟用", async () => {
  const s = await scenario(),
    call = s.runner.call;
  s.runner.call = async <T>(path: string, raw: unknown): Promise<T> => {
    if (path === "phase" && (raw as { phase: string }).phase === "install") {
      await db.query(
        "UPDATE projects SET config_version=config_version+1 WHERE id=$1",
        [s.id],
      );
      return { exitCode: 1, stdout: "", stderr: "套件安裝中斷" } as T;
    }
    return call<T>(path, raw);
  };
  expect((await s.validate()).statusCode).toBe(409);
  expect(s.calls.filter((c) => c.path === "ai")).toHaveLength(1);
  expect((await s.project()).validated_at).toBeNull();
});

it("只有建置時，看板及 PR 明確標示未執行自動測試", async () => {
  const s = await scenario();
  s.change({
    test: "npm run build",
    verification: "build",
    explanation: "只有建置檢查，未執行自動測試",
  });
  expect((await s.validate()).statusCode).toBe(202);
  expect((await s.project()).setup_status).toBe("建置通過；未執行自動測試");
  const body = prReport({
    codexSummary: "修改完成",
    testCommand: "npm run build",
    testOutput: "built in 1s",
    verification: "build",
  });
  expect(body).toContain("建置：通過；未執行自動測試");
  expect(body).not.toContain("測試：通過");
});

it("驗證期間改設定，舊命令不能繼續執行或發布", async () => {
  const s = await scenario();
  s.github.archive = async () => {
    const p = await s.project();
    const r = await app.inject({
      method: "PUT",
      url: `/api/projects/${s.id}`,
      headers: s.headers,
      payload: { ...p, base_branch: "release", enabled: false },
    });
    expect(r.statusCode).toBe(200);
    return new Blob(["來源"]).stream();
  };
  expect((await s.validate()).statusCode).toBe(409);
  expect(s.calls.some((c) => c.path === "phase")).toBe(false);
  expect(await s.project()).toMatchObject({
    base_branch: "release",
    setup_plan: null,
    enabled: false,
  });
});

it("同一專案重複驗證，不會同時重開 AI 或容器", async () => {
  const s = await scenario();
  const original = s.github.archive;
  s.github.archive = async () => {
    expect(await s.execution.validate(await s.project())).toEqual({
      ok: false,
    });
    return original(await s.project(), "fixed-commit");
  };
  expect((await s.validate()).statusCode).toBe(202);
  expect(s.calls.filter((c) => c.path === "ai")).toHaveLength(1);
});

it("安裝或測試修改了專案內容，不保存成功結果", async () => {
  const s = await scenario();
  s.mutate();
  expect((await s.validate()).statusCode).toBe(422);
  expect(await s.project()).toMatchObject({ enabled: false, setup_plan: null });
});

it("暫停或訂閱額度不可用時，不呼叫 AI", async () => {
  const s = await scenario();
  await db.query(
    "UPDATE settings SET value=jsonb_set(value,'{paused}','true')",
  );
  expect((await s.validate()).statusCode).toBe(409);
  await db.query(
    "UPDATE settings SET value=jsonb_set(value,'{paused}','false')",
  );
  s.runner.account = async () => ({
    allowed: false,
    checkedAt: new Date().toISOString(),
  });
  const execution = new Execution(
    db,
    s.github,
    new Line(db),
    new Budget(db),
    s.runner,
  );
  await expect(execution.validate(await s.project())).rejects.toThrow(
    "訂閱額度",
  );
  expect(s.calls.some((c) => c.path === "ai")).toBe(false);
});

it("API 模式記錄用量並釋放預留額度，沒有額度時不呼叫模型", async () => {
  const s = await scenario();
  await db.query(
    "UPDATE settings SET value=jsonb_set(value,'{ai_mode}','\"api\"')",
  );
  const fetch = vi.fn(async () =>
    Response.json({
      id: "fake-response",
      object: "response",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: JSON.stringify(answer),
              annotations: [],
            },
          ],
        },
      ],
      usage: {
        input_tokens: 1000,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 100,
      },
    }),
  );
  vi.stubGlobal("fetch", fetch);
  expect((await s.validate()).statusCode).toBe(202);
  expect(fetch).toHaveBeenCalledOnce();
  expect(
    (
      await db.one<{ count: number }>(
        "SELECT count(*)::int AS count FROM usage",
      )
    ).count,
  ).toBe(1);
  expect(
    await db.query("SELECT 1 FROM reservations WHERE NOT released"),
  ).toHaveLength(0);
  await db.query("UPDATE projects SET setup_plan=NULL,validated_at=NULL");
  await db.query(
    "UPDATE settings SET value=jsonb_set(value,'{daily_budget}','0')",
  );
  expect((await s.validate()).statusCode).toBe(429);
  expect(fetch).toHaveBeenCalledOnce();
});

it.each([
  "No test is available in this assembly",
  "ℹ tests 0",
  "0 tests passed",
  "Tests run: 0",
])("命令成功但沒有找到測試（%s），不標示測試通過", async (stdout) => {
  const s = await scenario(),
    call = s.runner.call;
  s.runner.call = async <T>(path: string, raw: unknown): Promise<T> => {
    if (path === "phase" && (raw as { phase: string }).phase === "test")
      return {
        exitCode: 0,
        stdout,
        stderr: "",
      } as T;
    return call<T>(path, raw);
  };
  expect((await s.validate()).statusCode).toBe(422);
  expect((await s.project()).enabled).toBe(false);
});

it("npm 套件版本 1.0.0 test 不會被誤認為零個測試", async () => {
  const s = await scenario(),
    call = s.runner.call;
  s.runner.call = async <T>(path: string, raw: unknown): Promise<T> => {
    if (path === "phase" && (raw as { phase: string }).phase === "test")
      return {
        exitCode: 0,
        stdout:
          "> example@1.0.0 test\n> node --test\nℹ tests 1\nℹ pass 1\nℹ fail 0",
        stderr: "",
      } as T;
    return call<T>(path, raw);
  };
  expect((await s.validate()).statusCode).toBe(202);
  expect((await s.project()).setup_status).toBe("安裝與測試通過");
});

it("讀取固定 commit 的真實 CI 與套件設定，排除機密、符號連結及自訂敏感路徑", async () => {
  const s = await scenario(),
    github = new GitHub();
  const source: Record<string, string> = {
    ".github/workflows/ci.yml": "steps:\n  - run: npm ci\n  - run: npm test",
    "package.json": files["package.json"],
    "private/README.md": "不得提供",
    ".local/README.md": "不得提供",
    "linked/README.md": "符號連結",
    "NuGet.Config":
      "<packageSourceCredentials><Password>fictional-only</Password></packageSourceCredentials>",
    "pnpm-lock.yaml": "只提供雜湊",
  };
  const fetched: string[] = [];
  const api = new Octokit({
    request: {
      fetch: async (url: string) => {
        const u = new URL(url);
        if (u.pathname.includes("/git/trees/")) {
          expect(u.pathname.endsWith("/fixed-commit")).toBe(true);
          return Response.json({
            truncated: false,
            tree: Object.keys(source).map((path) => ({
              path,
              sha: "blob",
              type: "blob",
              size: 100,
              mode: path.startsWith("linked/") ? "120000" : "100644",
            })),
          });
        }
        expect(u.searchParams.get("ref")).toBe("fixed-commit");
        const path = decodeURIComponent(u.pathname.split("/contents/")[1]);
        fetched.push(path);
        return Response.json({
          type: "file",
          content: Buffer.from(source[path]).toString("base64"),
        });
      },
    },
  });
  github.client = async () => api;
  const context = await github.setupContext(
    { ...(await s.project()), sensitive_paths: ["private/"] },
    "fixed-commit",
  );
  expect(context.files).toEqual({
    ".github/workflows/ci.yml": source[".github/workflows/ci.yml"],
    "package.json": files["package.json"],
  });
  expect(fetched).not.toContain("pnpm-lock.yaml");
  expect(fetched).not.toContain("linked/README.md");
  expect(context.locks).toEqual([{ path: "pnpm-lock.yaml", sha: "blob" }]);
});

function setupFiles(
  github: GitHub,
  source: Record<string, string>,
  truncated = false,
) {
  const fetched: string[] = [];
  github.client = async () =>
    new Octokit({
      request: {
        fetch: async (url: string) => {
          const u = new URL(url);
          if (u.pathname.includes("/git/trees/")) {
            expect(u.pathname.endsWith("/fixed-commit")).toBe(true);
            return Response.json({
              truncated,
              tree: Object.entries(source).map(([path, content]) => ({
                path,
                sha: `blob-${path}`,
                type: "blob",
                mode: "100644",
                size: Buffer.byteLength(content),
              })),
            });
          }
          expect(u.searchParams.get("ref")).toBe("fixed-commit");
          const path = decodeURIComponent(u.pathname.split("/contents/")[1]);
          fetched.push(path);
          return Response.json({
            type: "file",
            content: Buffer.from(source[path]).toString("base64"),
          });
        },
      },
    });
  github.setupContext = GitHub.prototype.setupContext.bind(github);
  return fetched;
}

it("長篇 README 的尾端測試手順仍可供管理 API 自動驗證，不要求手動指令", async () => {
  const s = await scenario();
  setupFiles(s.github, {
    "README.md":
      "# 專案說明\n" +
      "歷史功能說明與欄位清單。\n".repeat(1500) +
      "\n## 安裝與測試\nnpm ci\nnpm test\n",
    ...files,
  });
  s.change({ evidence: [{ path: "README.md", quote: "npm test" }] });
  expect((await s.validate()).statusCode).toBe(202);
  expect((await s.project()).enabled).toBe(true);
  expect((await s.project()).setup_input).toBeNull();
  const prompt = (
    s.calls.find((c) => c.path === "ai")!.body.job as { prompt: string }
  ).prompt;
  expect(prompt).toContain("僅提供安裝、測試與環境相關原文摘錄");
  expect(s.calls.some((c) => c.body.phase === "test")).toBe(true);
});

it("README 摘錄前先掃描完整內容，尾端有虛構機密時整份排除", async () => {
  const s = await scenario();
  setupFiles(s.github, {
    ...files,
    "README.md":
      "# 說明\n" +
      "一般功能說明\n".repeat(5000) +
      '\ntoken = "fictional-only-secret-value"\n',
  });
  const context = await s.github.setupContext(
    await s.project(),
    "fixed-commit",
  );
  expect(context.files["README.md"]).toBeUndefined();
  expect(context.files["package.json"]).toBe(files["package.json"]);
});

it("多份長說明不會擠掉建置設定，UTF-8 原文與總量上限保持有效", async () => {
  const s = await scenario();
  const source: Record<string, string> = {
    ...files,
    "scripts/test.mjs": "console.log('實際測試入口');",
  };
  for (let i = 0; i < 8; i++)
    source[`docs/${i}/README.md`] =
      "# 說明\n" +
      "繁體中文🙂功能細節\n".repeat(4000) +
      "\n## 測試\nnpm test\n";
  const fetched = setupFiles(s.github, source);
  const context = await s.github.setupContext(
    await s.project(),
    "fixed-commit",
  );
  expect(fetched.slice(0, 2)).toEqual(["package.json", "scripts/test.mjs"]);
  expect(context.files["scripts/test.mjs"]).toBe(source["scripts/test.mjs"]);
  expect(
    Object.values(context.files).reduce(
      (sum, text) => sum + Buffer.byteLength(text),
      0,
    ),
  ).toBeLessThanOrEqual(100000);
  expect(context.files["docs/0/README.md"]).toContain("npm test");
  expect(context.files["docs/0/README.md"]).not.toContain("�");
  expect(context.omissions?.length).toBe(8);
});

it("超大 README 不下載；建置設定全都無法使用時才請人改用進階設定並附原因", async () => {
  const s = await scenario();
  const fetched = setupFiles(s.github, {
    ...files,
    "README.md": "大量說明".repeat(100000),
  });
  const context = await s.github.setupContext(
    await s.project(),
    "fixed-commit",
  );
  expect(fetched).toEqual(["package.json"]);
  expect(context.omissions?.[0].reason).toContain("未提供內容");
  // 單行過長的設定無法依行摘錄；加上略過的 README，已沒有任何可用內容。
  setupFiles(s.github, {
    "package.json": " ".repeat(24001),
    "README.md": "大量說明".repeat(100000),
  });
  await s.validate();
  const project = await s.project();
  expect(project.enabled).toBe(false);
  expect(project.validation_error).toContain("沒有可用的建置設定");
  expect(project.validation_error).toContain("請在進階設定指定安裝與測試指令");
  expect(project.validation_error).toMatch(/package\.json（[^）]*無法依行摘錄/);
  expect(project.validation_error).toMatch(/README\.md（[^）]*未提供內容/);
  expect(s.calls.some((c) => c.path === "ai")).toBe(false);
});

it("300 KB 的 package-lock.json 不下載也不中斷，自動設定成功並在說明列出該檔已摘要", async () => {
  const s = await scenario();
  const lock = JSON.stringify(
    {
      name: "fictional-shop",
      lockfileVersion: 3,
      packages: Object.fromEntries(
        Array.from({ length: 2500 }, (_, i) => [
          `node_modules/fictional-pkg-${i}`,
          {
            version: "1.0.0",
            resolved: `https://registry.example.test/fictional-pkg-${i}.tgz`,
          },
        ]),
      ),
    },
    null,
    2,
  );
  expect(Buffer.byteLength(lock)).toBeGreaterThan(300000);
  const fetched = setupFiles(s.github, {
    ...files,
    "package-lock.json": lock,
  });
  expect((await s.validate()).statusCode).toBe(202);
  const project = await s.project();
  expect(project.enabled).toBe(true);
  expect(project.validation_error).toBeNull();
  expect(fetched).not.toContain("package-lock.json");
  expect(project.setup_plan?.omissions).toEqual([
    {
      path: "package-lock.json",
      reason: expect.stringContaining("只提供路徑與雜湊"),
    },
  ]);
  const prompt = (
    s.calls.find((c) => c.path === "ai")!.body.job as { prompt: string }
  ).prompt;
  expect(prompt).toContain("blob-package-lock.json");
  expect(prompt).not.toContain("fictional-pkg-1");
  const detail = await app.inject({
    method: "GET",
    url: "/api/state",
    headers: s.headers,
  });
  expect(detail.body).toContain("鎖定檔過大，只提供路徑與雜湊");
});

it("大型 .sln 與 Directory.Packages.props 改用原文摘錄，仍找出測試專案並設定 dotnet test", async () => {
  const s = await scenario();
  const type = "{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}";
  const guid = (i: number) =>
    `{00000000-0000-0000-0000-${String(i).padStart(12, "0")}}`;
  const names = [
    ...Array.from({ length: 180 }, (_, i) => `Fictional.Module${i}`),
    "Fictional.Shop.Tests",
  ];
  const sln = [
    "Microsoft Visual Studio Solution File, Format Version 12.00",
    "VisualStudioVersion = 17.8.34330.188",
    ...names.flatMap((name, i) => [
      `Project("${type}") = "${name}", "${name.endsWith("Tests") ? "tests" : "src"}\\${name}\\${name}.csproj", "${guid(i)}"`,
      "EndProject",
    ]),
    "Global",
    "\tGlobalSection(ProjectConfigurationPlatforms) = postSolution",
    ...names.flatMap((_, i) =>
      ["Debug", "Release", "Staging", "Production"].flatMap((c) => [
        `\t\t${guid(i)}.${c}|Any CPU.ActiveCfg = ${c}|Any CPU`,
        `\t\t${guid(i)}.${c}|Any CPU.Build.0 = ${c}|Any CPU`,
      ]),
    ),
    "\tEndGlobalSection",
    "EndGlobal",
  ].join("\r\n");
  const props = [
    "<Project>",
    "  <PropertyGroup>",
    "    <ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally>",
    "  </PropertyGroup>",
    ...Array.from(
      { length: 400 },
      (_, i) =>
        `  <!-- 虛構套件 ${i} 的升級紀錄：沿用既有版本，等待相依套件釋出相容版本後再調整 -->`,
    ),
    "  <ItemGroup>",
    '    <PackageVersion Include="Microsoft.NET.Test.Sdk" Version="17.11.1" />',
    '    <PackageVersion Include="xunit" Version="2.9.2" />',
    "  </ItemGroup>",
    "</Project>",
  ].join("\n");
  const testProject = [
    '<Project Sdk="Microsoft.NET.Sdk">',
    "  <PropertyGroup><TargetFramework>net8.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup>",
    '  <ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /><PackageReference Include="xunit" /></ItemGroup>',
    "</Project>",
  ].join("\n");
  const testPath = "tests/Fictional.Shop.Tests/Fictional.Shop.Tests.csproj";
  const source = {
    "Fictional.Shop.sln": sln,
    "Directory.Packages.props": props,
    [testPath]: testProject,
  };
  expect(Buffer.byteLength(sln)).toBeGreaterThan(100000);
  expect(Buffer.byteLength(props)).toBeGreaterThan(24000);
  setupFiles(s.github, source);
  const context = await s.github.setupContext(
    await s.project(),
    "fixed-commit",
  );
  const excerpt = context.files["Fictional.Shop.sln"];
  expect(Buffer.byteLength(excerpt)).toBeLessThanOrEqual(24000);
  expect(excerpt).toContain('"Fictional.Shop.Tests"');
  expect(excerpt).toContain("[此處省略建置設定內容]");
  // 摘錄只保留原文行，不改寫。
  const original = new Set(sln.split("\n"));
  for (const line of excerpt.split("\n"))
    if (line && !line.startsWith("[")) expect(original.has(line)).toBe(true);
  expect(context.files["Directory.Packages.props"]).toContain(
    '<PackageVersion Include="Microsoft.NET.Test.Sdk" Version="17.11.1" />',
  );
  expect(context.files[testPath]).toBe(testProject);
  const testLine = `Project("${type}") = "Fictional.Shop.Tests"`;
  s.change({
    install: "dotnet restore Fictional.Shop.sln",
    test: "dotnet test Fictional.Shop.sln --no-restore",
    explanation: "方案包含 xunit 測試專案，先還原再執行測試",
    evidence: [
      { path: "Fictional.Shop.sln", quote: testLine },
      { path: testPath, quote: "<IsTestProject>true</IsTestProject>" },
    ],
  });
  expect((await s.validate()).statusCode).toBe(202);
  const project = await s.project();
  expect(project.enabled).toBe(true);
  expect(project.setup_plan?.test).toBe(
    "dotnet test Fictional.Shop.sln --no-restore",
  );
  expect(project.setup_plan?.omissions).toEqual([
    {
      path: "Directory.Packages.props",
      reason: expect.stringContaining("專案檔過大"),
    },
    {
      path: "Fictional.Shop.sln",
      reason: expect.stringContaining("方案檔過大"),
    },
  ]);
  expect(s.calls.find((c) => c.body.phase === "test")?.body.command).toContain(
    "dotnet test",
  );
});

it("大型 CI 保留尾端測試步驟；其他大型檔案取開頭並註記截斷；機密仍先看完整內容", async () => {
  const s = await scenario();
  const ci = [
    "name: ci",
    "on: [push]",
    ...Array.from(
      { length: 600 },
      (_, i) =>
        `# 第 ${i} 次調整的歷史紀錄：說明為何保留舊的分支規則與通知對象`,
    ),
    "jobs:",
    "  verify:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: npm ci",
    "      - run: npm test",
  ].join("\n");
  const makefile = Array.from(
    { length: 2000 },
    (_, i) => `target${i}:\n\t@printf "虛構目標 ${i}"`,
  ).join("\n");
  const dockerfile =
    "FROM node:22\n" +
    "RUN printf 'build'\n".repeat(3000) +
    'ENV token = "fictional-only-secret-value"\n';
  setupFiles(s.github, {
    ...files,
    ".github/workflows/ci.yml": ci,
    Makefile: makefile,
    Dockerfile: dockerfile,
  });
  const context = await s.github.setupContext(
    await s.project(),
    "fixed-commit",
  );
  const kept = context.files[".github/workflows/ci.yml"];
  expect(Buffer.byteLength(kept)).toBeLessThanOrEqual(24000);
  expect(kept).toContain("      - run: npm test");
  expect(kept).toContain("name: ci");
  expect(context.files.Makefile.startsWith("target0:")).toBe(true);
  expect(context.files.Makefile).toMatch(/\[以下建置設定內容已截斷\]$/);
  expect(context.files.Dockerfile).toBeUndefined();
  expect(context.omissions).toEqual([
    {
      path: "Makefile",
      sha: "blob-Makefile",
      reason: expect.stringContaining("開頭一段"),
    },
    {
      path: ".github/workflows/ci.yml",
      sha: "blob-.github/workflows/ci.yml",
      reason: expect.stringContaining("CI 設定過大"),
    },
  ]);
});

it("超過 60 份、檔案清單截斷或總量超過上限時仍提供可用部分，並註記略過原因", async () => {
  const s = await scenario();
  const source: Record<string, string> = { ...files };
  for (let i = 0; i < 70; i++)
    source[`src/Module${String(i).padStart(2, "0")}/Module.csproj`] =
      '<Project Sdk="Microsoft.NET.Sdk"></Project>';
  setupFiles(s.github, source, true);
  const context = await s.github.setupContext(
    await s.project(),
    "fixed-commit",
  );
  expect(Object.keys(context.files)).toHaveLength(60);
  expect(context.files["package.json"]).toBe(files["package.json"]);
  expect(context.omissions?.[0]).toEqual({
    path: "（檔案清單）",
    reason: expect.stringContaining("部分檔案清單"),
  });
  expect(context.omissions?.[1].path).toBe("src/Module59/Module.csproj");
  expect(context.omissions?.at(-1)).toEqual({
    path: "（另外 1 份）",
    reason: "超過 60 份檔案上限，未讀取",
  });

  const many: Record<string, string> = {};
  for (let i = 0; i < 6; i++)
    many[`scripts/step${i}.sh`] = `echo 第 ${i} 段準備步驟\n`.repeat(740);
  expect(Buffer.byteLength(many["scripts/step0.sh"])).toBeLessThan(24000);
  setupFiles(s.github, many);
  const limited = await s.github.setupContext(
    await s.project(),
    "fixed-commit",
  );
  const sizes = Object.values(limited.files).map((t) => Buffer.byteLength(t));
  expect(sizes.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(100000);
  expect(limited.files["scripts/step0.sh"]).toBe(many["scripts/step0.sh"]);
  expect(limited.files["scripts/step5.sh"]).toContain("已截斷");
  expect(limited.omissions?.map((o) => o.path)).toEqual(["scripts/step5.sh"]);
});

it("補問只通知一次、不重開容器，回覆後帶入資訊重新驗證", async () => {
  const s = await scenario();
  s.change({
    verification: "needs_input",
    test: "",
    install: "",
    explanation: "需要隔離資料庫",
    questions: [{ kind: "information", question: "授權伺服器的網址是什麼？" }],
  });
  await s.validate();
  const p = await s.project();
  expect(p.setup_input?.questions[0].question).toContain("授權伺服器");
  expect(p.setup_status).toBe("等待你補充資訊");
  await s.validate();
  expect(s.calls.filter((c) => c.path === "ai")).toHaveLength(1);
  expect(s.calls.some((c) => c.path === "phase")).toBe(false);
  expect(
    await db.query("SELECT id FROM notifications WHERE kind='project_input'"),
  ).toHaveLength(1);
  s.change({});
  const response = await app.inject({
    method: "PUT",
    url: `/api/projects/${s.id}/context`,
    headers: s.headers,
    payload: {
      configVersion: p.config_version,
      context: emptyContext,
      requestId: p.setup_input!.id,
      answers: ["使用 scripts/test-db.sql 建立隔離資料庫"],
      validate: true,
    },
  });
  expect(response.statusCode).toBe(200);
  expect((await s.project()).validated_at).toBeTruthy();
  expect((await s.project()).setup_input).toBeNull();
  const prompt = (
    s.calls.filter((c) => c.path === "ai").at(-1)!.body.job as {
      prompt: string;
    }
  ).prompt;
  expect(prompt).toContain("scripts/test-db.sql");
  expect((await s.project()).project_context?.notes).toContain("回覆：");
  const replay = await app.inject({
    method: "PUT",
    url: `/api/projects/${s.id}/context`,
    headers: s.headers,
    payload: {
      configVersion: p.config_version,
      context: emptyContext,
      requestId: p.setup_input!.id,
      answers: ["重複回答"],
    },
  });
  expect(replay.statusCode).toBe(409);
});

it("等待專案期間多了一個綁定群組，專案資訊回 409 且可重讀後儲存", async () => {
  const s = await scenario();
  const old = await s.project();
  await db.query("INSERT INTO groups(id,name) VALUES('another','範例乙群組')");
  const gate = await db.pool.connect();
  const save = () =>
    app.inject({
      method: "PUT",
      url: `/api/projects/${s.id}/context`,
      headers: s.headers,
      payload: {
        configVersion: old.config_version,
        context: { ...emptyContext, notes: "新版說明" },
      },
    });
  let saving: Promise<number> | undefined;
  try {
    await gate.query("BEGIN");
    const {
      rows: [owner],
    } = await gate.query(
      "SELECT pg_backend_pid() AS pid FROM projects WHERE id=$1 FOR NO KEY UPDATE",
      [s.id],
    );
    saving = save().then((res) => res.statusCode);
    await waitForBlockedStatement(
      owner.pid,
      /FROM projects WHERE id=\$1 FOR UPDATE/,
    );
    // 模擬這筆合法綁定先提交。若儲存持有整張綁定表的互斥鎖，立即報錯而非互等。
    await gate.query("LOCK TABLE group_projects IN ROW EXCLUSIVE MODE NOWAIT");
    await gate.query(
      "INSERT INTO group_projects(group_id,project_id) VALUES('another',$1)",
      [s.id],
    );
    await gate.query("COMMIT");
    expect(await saving).toBe(409);
    expect((await s.project()).config_version).toBe(old.config_version);
    expect((await save()).statusCode).toBe(200);
    expect((await s.project()).project_context?.notes).toBe("新版說明");
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
    await saving;
  }
});

it("專案資訊與未合併記憶都提供給設定 AI；編輯後清除舊驗證並拒絕過期頁面", async () => {
  const s = await scenario();
  await s.validate();
  const p = await s.project();
  const body = {
    configVersion: p.config_version,
    context: {
      ...emptyContext,
      environment: "使用隔離 SQL Server 與 Redis",
      constraints: "禁止寫入正式資料庫",
    },
  };
  const save = await withTransactionOrder(() => app.inject({
    method: "PUT",
    url: `/api/projects/${s.id}/context`,
    headers: s.headers,
    payload: body,
  }), ...groupsBeforeProject);
  expect(save.statusCode).toBe(200);
  expect(await s.project()).toMatchObject({
    enabled: false,
    validated_at: null,
    setup_plan: null,
    config_version: p.config_version + 1,
  });
  expect(
    (
      await app.inject({
        method: "PUT",
        url: `/api/projects/${s.id}/context`,
        headers: s.headers,
        payload: body,
      })
    ).statusCode,
  ).toBe(409);
  await app.inject({
    method: "POST",
    url: `/api/projects/${s.id}/knowledge`,
    headers: s.headers,
    payload: { content: "測試時間固定使用 UTC" },
  });
  await s.validate();
  const prompt = (
    s.calls.filter((c) => c.path === "ai").at(-1)!.body.job as {
      prompt: string;
    }
  ).prompt;
  expect(prompt).toContain("隔離 SQL Server");
  expect(prompt).toContain("測試時間固定使用 UTC");
});

it("補答需要登入管理權限；拒絕將密碼與驗證碼存入長期資訊", async () => {
  const s = await scenario();
  const p = await s.project();
  const url = `/api/projects/${s.id}/context`;
  const payload = { configVersion: p.config_version, context: emptyContext };
  expect((await app.inject({ method: "PUT", url, payload })).statusCode).toBe(
    401,
  );
  for (const secret of [
    "密碼：fictional-only",
    "password=fake-only",
    "123456",
    "postgres://fake:fake@example.test/db",
  ]) {
    const r = await app.inject({
      method: "PUT",
      url,
      headers: s.headers,
      payload: { ...payload, context: { ...emptyContext, notes: secret } },
    });
    expect(r.statusCode).toBe(422);
    expect(r.body).not.toContain(secret);
  }
  expect((await s.project()).project_context).toEqual({});
});

it("外部驗證問題只能回報完成，回報後仍執行驗證，不直接啟用", async () => {
  const s = await scenario();
  s.change({
    verification: "needs_input",
    explanation: "需要套件來源授權",
    questions: [{ kind: "authentication", question: "請到套件服務完成授權" }],
  });
  await s.validate();
  const p = await s.project();
  const payload = {
    configVersion: p.config_version,
    context: emptyContext,
    requestId: p.setup_input!.id,
    answers: ["fictional-code"],
    validate: true,
  };
  const url = `/api/projects/${s.id}/context`;
  expect(
    (await app.inject({ method: "PUT", url, headers: s.headers, payload }))
      .statusCode,
  ).toBe(422);
  s.change({});
  s.fail("install");
  const result = await app.inject({
    method: "PUT",
    url,
    headers: s.headers,
    payload: { ...payload, answers: ["已在服務完成驗證"] },
  });
  expect(result.statusCode).toBe(200);
  expect(result.json().queued).toBe(false);
  expect((await s.project()).enabled).toBe(false);
  expect(s.calls.some((c) => c.body.phase === "install")).toBe(true);
});

it("AI 新增測試篩選時先詢問完整環境，不採用縮小範圍的命令", async () => {
  const s = await scenario();
  s.change({ test: "npm test -- --exclude integration" });
  await s.validate();
  expect((await s.project()).setup_input?.reason).toContain("縮小測試範圍");
  expect(s.calls.some((c) => c.path === "phase")).toBe(false);
});

it("舊 AI 回覆不能在專案資訊更新後發布問題", async () => {
  const s = await scenario();
  const original = s.runner.call.bind(s.runner);
  s.runner.call = async <T>(path: string, raw: unknown): Promise<T> => {
    if (path === "ai") {
      const p = await s.project();
      await app.inject({
        method: "PUT",
        url: `/api/projects/${s.id}/context`,
        headers: s.headers,
        payload: {
          configVersion: p.config_version,
          context: { ...emptyContext, testing: "測試準備已更新" },
        },
      });
    }
    return original<T>(path, raw);
  };
  s.change({ verification: "needs_input", explanation: "過期的問題" });
  await s.validate();
  expect((await s.project()).setup_input).toBeNull();
  expect(
    await db.query("SELECT id FROM notifications WHERE kind='project_input'"),
  ).toHaveLength(0);
});

it("資料庫類補問先被攔下；AI 改用推測結構後直接完成驗證，不等人回答", async () => {
  const s = await scenario();
  s.change({
    verification: "needs_input",
    test: "",
    install: "",
    explanation: "找不到建庫腳本",
    questions: [
      { kind: "information", question: "測試資料庫的結構要去哪裡拿？" },
    ],
  });
  const original = s.runner.call.bind(s.runner);
  let asked = 0;
  s.runner.call = async <T>(path: string, raw: unknown): Promise<T> => {
    const result = await original<T>(path, raw);
    if (path === "ai" && ++asked === 1)
      s.change({ dataSource: "inferred", explanation: "依模型類別推測結構" });
    return result;
  };
  await s.validate();
  const ai = s.calls.filter((c) => c.path === "ai");
  expect(ai).toHaveLength(2);
  expect(JSON.stringify(ai[1].body)).toContain("policyReminder");
  const p = await s.project();
  expect(p.setup_input).toBeNull();
  expect(p.enabled).toBe(true);
  expect(p.setup_status).toBe("安裝與測試通過（資料庫結構由 AI 推測）");
  expect(p.setup_plan?.dataSource).toBe("inferred");
  expect(
    await db.query("SELECT id FROM notifications WHERE kind='project_input'"),
  ).toHaveLength(0);
});

it("提醒後仍堅持就資料庫補問時才交給使用者，而且只多問一次 AI", async () => {
  const s = await scenario();
  s.change({
    verification: "needs_input",
    test: "",
    install: "",
    explanation: "沒有任何資料存取程式碼可以推測",
    questions: [{ kind: "information", question: "資料庫的種子資料在哪裡？" }],
  });
  await s.validate();
  expect(s.calls.filter((c) => c.path === "ai")).toHaveLength(2);
  expect((await s.project()).setup_status).toBe("等待你補充資訊");
});

it("部分測試必須說明排除範圍，通過後狀態與 PR 都標示不是完整驗證", async () => {
  const s = await scenario();
  s.change({
    verification: "partial",
    test: "npm test -- --exclude integration",
    limitations: "",
  });
  await s.validate();
  expect((await s.project()).validation_error).toContain("沒有說明排除了什麼");
  expect((await s.project()).enabled).toBe(false);

  await db.query("UPDATE projects SET validation_error=NULL WHERE id=$1", [
    s.id,
  ]);
  s.change({
    verification: "partial",
    test: "npm test -- --exclude integration",
    limitations: "整合測試需要產線的真實資料，已排除",
  });
  await s.validate();
  const p = await s.project();
  expect(p.enabled).toBe(true);
  expect(p.setup_status).toBe("部分測試通過；AI 依環境限制縮小了測試範圍");
  expect(p.setup_plan).toMatchObject({
    verification: "partial",
    limitations: "整合測試需要產線的真實資料，已排除",
  });
  const body = prReport({
    codexSummary: "調整報表",
    testCommand: p.setup_plan!.test,
    testOutput: "",
    verification: p.setup_plan!.verification,
    limitations: p.setup_plan!.limitations,
  });
  expect(body).toContain("測試：部分通過");
  expect(body).toContain("整合測試需要產線的真實資料");
  expect(
    prReport({
      codexSummary: "調整報表",
      testCommand: "npm test",
      testOutput: "",
      verification: "tests",
      dataSource: "inferred",
    }),
  ).toContain("資料庫結構由 AI 從程式碼推測");
});

it("部分測試或只有建置時用了推測結構，看板狀態與 PR 都標示 AI 推測", async () => {
  const s = await scenario();
  s.change({
    verification: "partial",
    dataSource: "inferred",
    test: "npm test -- --exclude integration",
    limitations: "整合測試需要真實資料庫，已排除",
  });
  await s.validate();
  const partial = await s.project();
  expect(partial.enabled).toBe(true);
  expect(partial.setup_status).toBe(
    "部分測試通過；AI 依環境限制縮小了測試範圍（資料庫結構由 AI 推測）",
  );
  const body = prReport({
    codexSummary: "調整報表",
    testCommand: partial.setup_plan!.test,
    testOutput: "",
    verification: partial.setup_plan!.verification,
    dataSource: partial.setup_plan!.dataSource,
    limitations: partial.setup_plan!.limitations,
  });
  expect(body).toContain("測試：部分通過");
  expect(body).toContain("資料庫結構由 AI 推測");
});

it("只有建置且用了推測結構時，看板狀態標示 AI 推測", async () => {
  const s = await scenario();
  s.change({
    verification: "build",
    dataSource: "inferred",
    test: "npm run build",
    explanation: "只有建置檢查，未執行自動測試",
  });
  expect((await s.validate()).statusCode).toBe(202);
  expect((await s.project()).setup_status).toBe(
    "建置通過；未執行自動測試（資料庫結構由 AI 推測）",
  );
});

it("有結構快照時掛進工作容器並告訴規劃器，驗證結果標示以快照模擬", async () => {
  const s = await scenario();
  await db.query(
    "INSERT INTO project_schema_snapshots(project_id,version,engine,hash,objects,tables,files,bytes) VALUES($1,1,'sqlserver','fictional-hash',$2,$3,$4,10)",
    [
      s.id,
      JSON.stringify({ tables: 1 }),
      JSON.stringify(["dbo.Orders"]),
      JSON.stringify({
        "schema.sql": "CREATE TABLE [dbo].[Orders] ([Id] int NOT NULL);",
        "README.md": "說明",
      }),
    ],
  );
  s.change({ dataSource: "snapshot" });
  await s.validate();
  const provided = s.calls.find((c) => c.path === "environment-files");
  expect(provided?.body.files).toEqual(
    expect.arrayContaining([
      {
        path: "database/schema.sql",
        content: "CREATE TABLE [dbo].[Orders] ([Id] int NOT NULL);",
      },
    ]),
  );
  const order = s.calls.map((c) => c.path);
  expect(order.indexOf("environment-files")).toBeLessThan(
    order.indexOf("phase"),
  );
  const prompt = JSON.stringify(s.calls.find((c) => c.path === "ai")?.body);
  expect(prompt).toContain("/agentflow/env/database");
  expect(prompt).toContain("dbo.Orders");
  expect(prompt).not.toContain("CREATE TABLE");
  expect((await s.project()).setup_status).toBe(
    "安裝與測試通過（資料庫以結構快照模擬）",
  );
});

it("沒有快照卻回報使用快照時，如實標示為 AI 推測", async () => {
  const s = await scenario();
  s.change({ dataSource: "snapshot" });
  await s.validate();
  expect(s.calls.some((c) => c.path === "environment-files")).toBe(false);
  expect((await s.project()).setup_plan?.dataSource).toBe("inferred");
});

const sqlFiles = {
  "tests/Orders.Tests/Orders.Tests.csproj":
    '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.1" /><PackageReference Include="Microsoft.Data.SqlClient" Version="5.2.2" /></ItemGroup></Project>',
};
const sqlAnswer = {
  install: "dotnet restore",
  test: "dotnet test --no-restore",
  explanation: "依測試專案還原並執行測試",
  evidence: [
    {
      path: "tests/Orders.Tests/Orders.Tests.csproj",
      quote: "Microsoft.NET.Test.Sdk",
    },
  ],
};

it("測試需要 SQL Server 時自動改用 SQL Server 映像，依據寫進設定說明，測試命令由系統導向 LocalDB", async () => {
  const s = await scenario();
  s.github.setupContext = vi.fn(async () => ({ files: sqlFiles, locks: [] }));
  s.change(sqlAnswer);
  expect((await s.validate()).statusCode).toBe(202);
  const environment = s.calls.find((c) => c.path === "environment");
  expect(environment?.body.image).toBe("line-agentflow-worker-mssql:local");
  const prompt = JSON.stringify(s.calls.find((c) => c.path === "ai")?.body);
  expect(prompt).toContain("Microsoft.Data.SqlClient");
  expect(prompt).toContain("sqlServer 不是 null 時");
  const phases = s.calls.filter((c) => c.path === "phase");
  expect(phases.map((c) => c.body.image)).toEqual([
    "line-agentflow-worker-mssql:local",
    "line-agentflow-worker-mssql:local",
    "line-agentflow-worker-mssql:local",
  ]);
  expect(phases[0].body.command).toBe("dotnet restore");
  expect(phases[1].body.command).toContain(
    "exec agentflow-sqlserver run -- sh -c 'dotnet test --no-restore'",
  );
  const p = await s.project();
  expect(p.enabled).toBe(true);
  expect(p.image).toBe("line-agentflow-worker:local");
  expect(p.setup_plan?.sqlServer).toMatchObject({
    image: "line-agentflow-worker-mssql:local",
    source: "detected",
  });
  expect(p.setup_plan?.explanation).toContain(
    "測試需要 SQL Server（依據：tests/Orders.Tests/Orders.Tests.csproj",
  );
});

it("不需要 SQL Server 的專案維持預設映像，測試命令不外包", async () => {
  const s = await scenario();
  await s.validate();
  expect(s.calls.find((c) => c.path === "environment")?.body.image).toBe(
    "line-agentflow-worker:local",
  );
  const test = s.calls.find(
    (c) => c.path === "phase" && c.body.phase === "test",
  );
  expect(test?.body).toMatchObject({
    image: "line-agentflow-worker:local",
    command: "npm test",
  });
  expect((await s.project()).setup_plan?.sqlServer).toBeUndefined();
});

it("管理者在進階設定選「不提供」時不改映像", async () => {
  const s = await scenario();
  await db.query("UPDATE projects SET sql_server='never' WHERE id=$1", [s.id]);
  s.github.setupContext = vi.fn(async () => ({ files: sqlFiles, locks: [] }));
  s.change(sqlAnswer);
  await s.validate();
  expect(s.calls.find((c) => c.path === "environment")?.body.image).toBe(
    "line-agentflow-worker:local",
  );
  expect((await s.project()).setup_plan?.sqlServer).toBeUndefined();
});

it("SQL Server 起不來時標示為測試環境問題，不交給 AI 改命令重試", async () => {
  const s = await scenario();
  s.github.setupContext = vi.fn(async () => ({ files: sqlFiles, locks: [] }));
  s.change(sqlAnswer);
  const call = s.runner.call;
  s.runner.call = async <T>(path: string, raw: unknown): Promise<T> => {
    const body = raw as Record<string, unknown>;
    if (path === "phase" && body.phase === "test") {
      s.calls.push({ path, body });
      return {
        exitCode: 86,
        stdout:
          'AGENTFLOW_TEST_ENVIRONMENT {"ok":false,"stage":"start","reason":"SQL Server 程序啟動後結束。"}\n',
        stderr: "",
      } as T;
    }
    return call<T>(path, raw);
  };
  expect((await s.validate()).statusCode).toBeGreaterThanOrEqual(400);
  const p = await s.project();
  expect(p.enabled).toBe(false);
  expect(p.validation_error).toContain("測試環境問題（不是程式沒過）");
  expect(p.validation_error).toContain(
    "已跳過的測試：測試命令「dotnet test --no-restore」整個沒有執行",
  );
  expect(s.calls.filter((c) => c.path === "ai")).toHaveLength(1);
  expect(s.calls.at(-1)?.path).toBe("dispose");
});

it("PR 說明註明測試在容器內的 SQL Server 執行、未修改專案檔案", () => {
  expect(
    prReport({
      codexSummary: "調整訂單匯入",
      testCommand: "dotnet test",
      testOutput: "Passed!  - Failed: 0, Passed: 3",
      verification: "tests",
      sqlServer: true,
    }),
  ).toContain("LocalDB 連線只在容器內暫時導向，未修改專案檔案");
});

// 部署後驗收：已通過的專案重新驗證時碰到暫時性問題（訂閱短暫讀不到），被停用而無法派工。
it("已驗證通過的專案重新驗證時遇到暫時性問題，沿用先前設定、不停用", async () => {
  const s = await scenario();
  expect((await s.validate()).statusCode).toBe(202);
  const before = await s.project();
  expect(before.enabled).toBe(true);
  expect(before.validated_at).not.toBeNull();
  // 自動設定結果有快取，重新驗證不一定再呼叫 AI；用實際發生過的執行器逾時模擬暫時性問題。
  const passThrough = s.runner.call.bind(s.runner);
  s.runner.call = async <T>(path: string, raw: unknown): Promise<T> => {
    if (path === "phase" && (raw as { phase?: string }).phase === "install")
      throw new Error(
        "執行器連線失敗（UND_ERR_HEADERS_TIMEOUT）；請檢查執行器、網路及逾時紀錄",
      );
    return passThrough<T>(path, raw);
  };
  expect((await s.validate()).statusCode).toBeGreaterThanOrEqual(400);
  const after = await s.project();
  expect(after.enabled).toBe(true);
  expect(after.validated_at).toEqual(before.validated_at);
  expect(after.setup_plan).toEqual(before.setup_plan);
  expect(after.test_command).toBe(before.test_command);
  expect(after.setup_status).toContain("沿用先前通過的設定");
  expect(after.validation_error).toContain("UND_ERR_HEADERS_TIMEOUT");
});

it("已驗證通過的專案重新驗證時測試真的失敗，照舊停用", async () => {
  const s = await scenario();
  expect((await s.validate()).statusCode).toBe(202);
  expect((await s.project()).enabled).toBe(true);
  s.fail("test");
  expect((await s.validate()).statusCode).toBeGreaterThanOrEqual(400);
  expect(await s.project()).toMatchObject({
    enabled: false,
    validated_at: null,
    setup_plan: null,
  });
});
