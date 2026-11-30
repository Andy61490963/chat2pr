import { generateKeyPairSync } from "node:crypto";
import { createAppAuth } from "@octokit/auth-app";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { gunzipSync } from "node:zlib";
import { Octokit } from "@octokit/rest";
import { extract } from "tar-stream";
import { expect, it, vi } from "vitest";
import { createGitHubProvider } from "../scripts/acceptance/flows/github-provider.js";
import { GitHub } from "../server/github.js";
import type { Project, Task } from "../shared/types.js";

vi.mock("../server/config.js", () => ({
  secrets: () => { throw new Error("驗收不應讀取任何憑證"); },
}));

async function serve(options?: Parameters<typeof createGitHubProvider>[0]) {
  const { fixture, state, handler, readPr, commitFixture, mergeFixturePr, registerApp, publications } = await createGitHubProvider(options);
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("未取得驗收埠號");
  const origin = "http://127.0.0.1:" + address.port;
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  registerApp("26601", keys.publicKey);
  const app = new Octokit({ baseUrl: origin, authStrategy: createAppAuth,
    auth: { appId: "26601", privateKey: keys.privateKey.export({ type: "pkcs1", format: "pem" }).toString() } });
  const { data: { token } } = await app.apps.createInstallationAccessToken({ installation_id: fixture.installationId });
  const api = new Octokit({ baseUrl: origin, auth: token });
  const github = new GitHub();
  github.client = async () => api;
  const project: Project = {
    id: "lantern", name: "燈會票務", repo: fixture.repo,
    base_branch: fixture.defaultBranch, config_version: 1, description: "虛構票務專案",
    image: "", install_command: "", test_command: "", sensitive_paths: [],
    enabled: true, validated_at: null, validation_error: null, created_at: "2026-01-01",
  };
  const task: Task = {
    id: "ticket-sum", project_id: project.id, group_id: "lantern-volunteers",
    title: "新增票數摘要", summary: "提供各批票數摘要", acceptance: ["輸出合計"],
    target_branch: fixture.defaultBranch, base_sha: fixture.baseSha, branch: "work/ticket-sum",
    pending_paths: [], approved_paths: [], risk_reasons: [], missing: [], suggestions: [],
    source_ids: [], status: "reviewing", version: 1, approved_version: 1,
    issue_number: null, issue_url: null, pr_number: null, pr_url: null, parent_id: null,
    last_error: null, mode: "change", answer: null, created_at: "2026-01-01", updated_at: "2026-01-01",
  };
  return {
    app, api, token, publications, github, project, task, fixture, state, origin, readPr, commitFixture, mergeFixturePr,
    parts: github.parts(fixture.repo),
    async [Symbol.asyncDispose]() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}

async function archive(origin: string, repo: string, sha: string, token: string) {
  const response = await fetch(`${origin}/repos/${repo}/tarball/${sha}`, { headers: { authorization: "Bearer " + token } });
  expect(response.status).toBe(200);
  const tar = extract();
  tar.end(gunzipSync(Buffer.from(await response.arrayBuffer())));
  const files = new Map<string, Buffer>();
  for await (const entry of tar) {
    const bytes = await buffer(entry);
    if (entry.header.type === "file") {
      expect(entry.header.name).toMatch(/^[\w.-]+\/.+/);
      files.set(entry.header.name.slice(entry.header.name.indexOf("/") + 1), bytes);
    }
  }
  return files;
}

it("安裝、分支、context 與指定 SHA 封存使用同一份燈會票務 fixture", async () => {
  await using peer = await serve();
  const { api, github, project, parts, fixture } = peer;
  expect((await peer.app.apps.getRepoInstallation(parts)).data.id).toBe(fixture.installationId);
  expect((await peer.app.apps.listInstallations()).data.map(i => i.id)).toContain(fixture.installationId);
  expect((await api.apps.listReposAccessibleToInstallation()).data.repositories[0]).toMatchObject({
    id: fixture.repositoryId, full_name: fixture.repo, default_branch: fixture.defaultBranch,
  });
  expect((await peer.app.apps.createInstallationAccessToken({ installation_id: fixture.installationId })).data.token)
    .toBeTruthy();
  expect(await github.base(project)).toBe(fixture.baseSha);
  const context = await github.context(project);
  expect(context.sha).toBe(fixture.baseSha);
  expect(context.files["package.json"]).toContain("lantern-tickets");
  const files = await archive(peer.origin, fixture.repo, fixture.baseSha, peer.token);
  const paths = ["package-lock.json", "package.json", "tickets.mjs", "tickets.test.mjs"];
  expect([...files.keys()].sort()).toEqual(paths);
  for (const path of paths) {
    const bytes = await readFile(new URL("../scripts/acceptance/fixtures/lantern-tickets/" + path, import.meta.url));
    expect(files.get(path)).toEqual(bytes);
  }
  expect((await fetch(peer.origin + "/repos/other/unknown", { headers: { authorization: "Bearer " + peer.token } })).status).toBe(404);
  expect((await fetch(peer.origin + "/repos/" + fixture.repo + "/tarball/unknown", { headers: { authorization: "Bearer " + peer.token } })).status).toBe(404);
});

const summaryPath = "reports/摘要.bin";
const summary = Buffer.from([0, 42, 128, 255]);
const changes = [
  { path: summaryPath, content: summary.toString("base64"), mode: "100755" },
  { path: "tickets.test.mjs", content: null, mode: "100644" },
] satisfies Parameters<GitHub["publish"]>[2];

it("在同一棵樹提交故障、發布修復 PR、合併後從新的 main 封存讀回修復內容", async () => {
  await using peer = await serve();
  const { github, project, task, fixture } = peer;
  const broken = await peer.commitFixture({ "tickets.mjs": "故障版本", "README.md": "票務說明" });
  expect(await github.base(project)).toBe(broken);
  const before = await archive(peer.origin, fixture.repo, fixture.baseSha, peer.token);
  const red = await archive(peer.origin, fixture.repo, broken, peer.token);
  expect(red.get("tickets.test.mjs")).toEqual(before.get("tickets.test.mjs"));
  expect(red.get("tickets.mjs")?.toString()).toBe("故障版本");
  expect(before.get("tickets.mjs")?.toString()).toContain("total + tickets");
  task.base_sha = broken;
  task.issue_number = (await github.ensureIssue(project, task)).number;
  const pr = await github.publish(project, task, [{
    path: "tickets.mjs", mode: "100644", content: before.get("tickets.mjs")!.toString("base64"),
  }], "已修復票數");
  const merged = await peer.mergeFixturePr(pr.number);
  expect(merged).not.toBe(broken);
  expect(await github.base(project)).toBe(merged);
  expect(await github.pullState(project, pr.number)).toEqual({ state: "closed", merged: true });
  expect((await github.findPr(project, task.branch!))?.merged_at).toBeTruthy();
  const green = await archive(peer.origin, fixture.repo, merged, peer.token);
  expect(green.get("tickets.mjs")).toEqual(before.get("tickets.mjs"));
  expect(green.get("README.md")).toEqual(red.get("README.md"));
  expect((await peer.readPr(pr.number))?.files).toEqual({ "tickets.mjs": before.get("tickets.mjs")!.toString() });
  const later = await peer.commitFixture({ "README.md": "後續獨立變更" });
  expect(await peer.mergeFixturePr(pr.number)).toBe(merged);
  expect(await github.base(project)).toBe(later);
});

it("無效路徑、找不到的 PR 或已分歧的修復分支都不能覆寫 main", async () => {
  await using peer = await serve();
  const { github, project, task, fixture } = peer;
  await expect(peer.commitFixture({ "tickets.mjs": "尚未提交", "../wrong": "無效" })).rejects.toThrow();
  await expect(peer.mergeFixturePr(999)).rejects.toThrow();
  expect(await github.base(project)).toBe(fixture.baseSha);
  task.issue_number = (await github.ensureIssue(project, task)).number;
  const pr = await github.publish(project, task, changes, "修改票數摘要");
  const next = await peer.commitFixture({ "README.md": "另一筆更新" });
  await expect(peer.mergeFixturePr(pr.number)).rejects.toThrow("分歧");
  expect(await github.base(project)).toBe(next);
  expect(await github.pullState(project, pr.number)).toEqual({ state: "open", merged: false });
});

it("Issue 重試沿用編號；PR head 的 commit、tree、blob 與封存保留實際檔案，追加後可回查舊版", async () => {
  await using peer = await serve();
  const { api, github, project, task, fixture, parts } = peer;
  const issue = await github.ensureIssue(project, task);
  task.title = "整理票數摘要";
  expect(await github.ensureIssue(project, task)).toEqual(issue);
  task.issue_number = issue.number;
  await github.commentIssue(project, issue.number, "已核對批次");
  expect((await api.issues.get({ ...parts, issue_number: issue.number })).data.title).toBe(task.title);
  expect((await api.issues.listComments({ ...parts, issue_number: issue.number })).data.map(c => c.body))
    .toEqual(["已核對批次"]);

  const pr = await github.publish(project, task, changes, "初版");
  expect(pr.number).not.toBe(issue.number);
  expect(pr.body).toContain("Closes #" + issue.number);
  const sha = pr.head.sha;
  expect(await github.pullHead(project, pr.number)).toMatchObject({
    headRef: task.branch, headSha: sha, base: fixture.defaultBranch, sameRepo: true,
  });
  const commit = (await api.git.getCommit({ ...parts, commit_sha: sha })).data;
  expect(commit.parents.map(p => p.sha)).toEqual([fixture.baseSha]);
  const tree = (await api.git.getTree({ ...parts, tree_sha: commit.tree.sha, recursive: "1" })).data;
  const blob = tree.tree.find(f => f.path === summaryPath);
  expect(blob).toMatchObject({ mode: "100755", type: "blob", size: summary.length });
  expect((await api.git.getBlob({ ...parts, file_sha: blob!.sha! })).data.content).toBe(summary.toString("base64"));
  const files = await archive(peer.origin, fixture.repo, sha, peer.token);
  expect([...files.keys()].sort()).toEqual(["package-lock.json", "package.json", summaryPath, "tickets.mjs"]);
  expect(files.get(summaryPath)).toEqual(summary);
  expect((await github.publish(project, task, changes, "重試")).number).toBe(pr.number);
  expect(await github.findPr(project, "work/other")).toBeUndefined();
  task.base_sha = sha;
  task.version++;
  await github.continuePr(project, task, pr.number, [{ ...changes[0], content: "" }], "追加空摘要");
  const head = await github.pullHead(project, pr.number);
  expect(head.headSha).not.toBe(sha);
  expect(await peer.readPr(pr.number)).toMatchObject({
    number: pr.number, head: task.branch, headSha: head.headSha, base: fixture.defaultBranch,
    body: expect.stringContaining("追加空摘要"), deletedFiles: ["tickets.test.mjs"],
  });
  expect((await peer.readPr(pr.number))?.files).toEqual({ [summaryPath]: "" });
  expect((await github.findPr(project, task.branch!))?.body).toContain("追加空摘要");
  expect((await github.compareCommits(project, fixture.baseSha, head.headSha)).aheadBy).toBe(2);
  expect((await github.compareCommits(project, head.headSha, head.headSha)).aheadBy).toBe(0);
  expect((await archive(peer.origin, fixture.repo, head.headSha, peer.token)).get(summaryPath)).toEqual(Buffer.alloc(0));
  expect((await archive(peer.origin, fixture.repo, sha, peer.token)).get(summaryPath)).toEqual(summary);
  expect(await github.base(project)).toBe(fixture.baseSha);
});

it("注入缺少 PR 時仍可查驗已提交的分支；解除故障後重試沿用該提交", async () => {
  await using peer = await serve({ omitPullRequest: true });
  const { github, project, task, state, fixture, api, parts } = peer;
  task.issue_number = (await github.ensureIssue(project, task)).number;
  await expect(github.publish(project, task, changes, "故障注入")).rejects.toMatchObject({ status: 503 });
  expect(await github.findPr(project, task.branch!)).toBeUndefined();
  expect(state.pulls.size).toBe(0);
  expect(await peer.readPr(1)).toBeNull();
  const head = (await api.git.getRef({ ...parts, ref: "heads/" + task.branch })).data.object.sha;
  expect((await archive(peer.origin, fixture.repo, head, peer.token)).get(summaryPath)).toEqual(summary);
  await expect(api.git.updateRef({ ...parts, ref: "heads/" + task.branch, sha: fixture.baseSha, force: false }))
    .rejects.toMatchObject({ status: 422 });
  state.omitPullRequest = false;
  const pr = await github.publish(project, task, changes, "重試");
  expect(pr.head.sha).toBe(head);
  expect(state.pulls.size).toBe(1);
  state.omitPullRequest = true;
  expect(await peer.readPr(pr.number)).toBeNull();
  expect(await github.findPr(project, task.branch!)).toBeUndefined();
  await expect(github.pullState(project, pr.number)).rejects.toMatchObject({ status: 404 });
  state.omitPullRequest = false;
  expect(await github.pullState(project, pr.number)).toEqual({ state: "open", merged: false });
});

it("儲存庫內容與安裝權杖端點拒絕沒有授權的讀取及寫入", async () => {
  await using peer = await serve();
  const repo = "/repos/" + peer.fixture.repo;
  for (const [method, path] of [["GET", repo], ["GET", repo + "/installation"], ["POST", "/app/installations/72001/access_tokens"], ["POST", repo + "/issues"]]) {
    expect((await fetch(peer.origin + path, { method })).status).toBe(401);
  }
});

it("結案稽核讀到 GitHub 實際收下的 Issue、PR 標題、本文及留言", async () => {
  await using peer = await serve();
  const { api, project, task, github, parts } = peer;
  const marker = "ExampleAudit266";
  const issue = await api.issues.create({ ...parts, title: "清點" + marker, body: "需求" + marker });
  task.issue_number = issue.data.number;
  task.base_sha = await github.base(project);
  const pull = await github.publish(project, task, changes, "調整票務");
  await api.pulls.update({ ...parts, pull_number: pull.number, title: "驗收" + marker, body: "說明" + marker });
  await api.issues.createComment({ ...parts, issue_number: pull.number, body: "留言" + marker });
  const matches = peer.publications().filter(value => value.includes(marker)).length;
  expect(matches).toBe(5);
});

it("App 及安裝授權不可互換，另一個實例的安裝授權也不能使用", async () => {
  await using one = await serve();
  await using two = await serve();
  const repo = "/repos/" + one.fixture.repo;
  const installation = { authorization: "Bearer " + one.token };
  expect((await fetch(one.origin + repo + "/installation", { headers: installation })).status).toBe(401);
  expect((await fetch(two.origin + repo, { headers: installation })).status).toBe(401);
  const app = await one.app.auth({ type: "app" }) as { token: string };
  expect((await fetch(one.origin + repo, { headers: { authorization: "Bearer " + app.token } })).status).toBe(401);
});
