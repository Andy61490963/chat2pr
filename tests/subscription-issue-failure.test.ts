import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { HttpRunner, RunInferenceDiagnostics, type PhaseResult } from "../server/execution.js";
import { db, fixture as seed, reset, session } from "./helpers.js";
import { buildApp } from "../server/app.js";
import { CodexClassifier, ModeClassifier, Triage } from "../server/triage.js";
import { triageNextStep, triageReason } from "../shared/triage-diagnostic.js";
import { modelFailure } from "../server/triage-diagnostic.js";
import { ContainerDeadline, WorkerImageError } from "../server/containers.js";
import { Budget } from "../server/budget.js";
import { reviewProtocol } from "../server/pr-body.js";
import { GitHub } from "../server/github.js";
import { Line } from "../server/line.js";
import { subscriptionGateName } from "../server/subscription-gate.js";
import { runTriageJob } from "../server/jobs.js";
import { SubscriptionBroker, subscriptionLimits } from "../server/subscription-broker.js";
import { classifyFailure } from "../server/failure.js";
import type { AddressInfo } from "node:net";
import { taskRetryDelays, upstreamFailureText, type UpstreamFailure } from "../shared/upstream-failure.js";
import { AppError } from "../server/policy.js";
import type { SubscriptionIdentity } from "../server/subscription-broker.js";

const fixture = vi.hoisted(() => ({
  runner: undefined as FastifyInstance | undefined,
  broker: undefined as FastifyInstance | undefined,
  upstream: vi.fn<typeof fetch>(),
  key: "SyntheticRunner123456789012345678901234",
  credentials: vi.fn<() => Promise<SubscriptionIdentity>>(),
  container: vi.fn(),
  inspectImage: vi.fn(),
}));
vi.mock("fastify", async (load) => {
  const original = await load<typeof import("fastify")>();
  return { ...original, default: (options: import("fastify").FastifyServerOptions) => {
    const app = original.default(options);
    vi.spyOn(app, "listen").mockImplementation(async () => {
      await app.ready();
      if (app.hasRoute({ method: "POST", url: "/phase" })) fixture.runner = app;
      if (app.hasRoute({ method: "POST", url: "/v1/:runId/:phaseId/responses" })) fixture.broker = app;
      return "http://runner.invalid";
    });
    return app;
  } };
});
vi.mock("../server/containers.js", async (load) => ({
  ...await load<typeof import("../server/containers.js")>(),
  Containers: class {
    cleanup = async () => {};
    phase = fixture.container;
    begin = (_runId:string,timeout:number,error:AppError) => new ContainerDeadline(timeout,error);
    docker = {getImage:(image:string) => ({inspect:() => fixture.inspectImage(image)})};
  },
}));
vi.mock("../server/check-environments.js", () => ({
  CheckEnvironments: class { cleanupAll = async () => {}; },
}));
vi.mock("../server/subscription-identity.js", () => ({ subscriptionIdentity: () => fixture.credentials }));
vi.mock("../server/subscription-http.js", async (load) => ({
  ...await load<typeof import("../server/subscription-http.js")>(), subscriptionFetch: fixture.upstream,
}));
vi.mock("node:fs", async (load) => ({
  ...await load<typeof import("node:fs")>(),
  readFileSync: (file: string) => {
    if (file !== resolve("verify-issue-267", "fixture.json")) throw new Error("測試不讀取主機檔案");
    return JSON.stringify({ runnerSecret: fixture.key });
  },
}));
vi.mock("../server/config.js", async (load) => ({
  ...await load<typeof import("../server/config.js")>(),
  secrets: () => ({ runnerSecret: fixture.key }), config: () => ({ runnerUrl: "http://runner.invalid", publicUrl: "http://localhost:4310", adminId: "1000001" }),
}));
vi.mock("../server/runner-secrets.js", () => ({ registerRunnerSecrets: () => {} }));
beforeAll(async () => {
  vi.stubEnv("RUNNER_LISTEN_PORT", "34312");
  vi.stubEnv("SUBSCRIPTION_BROKER_PORT", "34313");
  vi.stubEnv("AGENTFLOW_INSTANCE", "verify-issue-267");
  vi.stubEnv("SECRETS_FILE", resolve("verify-issue-267", "fixture.json"));
  vi.stubEnv("CODEX_SERVICE_HOME", resolve("verify-issue-267", "fixture-home"));
  const startupLog = vi.spyOn(console, "log").mockImplementation(() => {});
  try { await import("../server/runner-main.js"); }
  finally { startupLog.mockRestore(); }
});
afterAll(async () => { await db.close(); await fixture.runner?.close(); await fixture.broker?.close(); vi.unstubAllEnvs(); });
beforeEach(() => { fixture.credentials.mockReset(); fixture.container.mockReset(); fixture.upstream.mockReset(); });

const identity = {
  accessToken: "SyntheticAccess1234", accountId: "SyntheticAccount1234", secrets: [],
  models: ["model-test"], defaultModel: "model-test",
};
const runner = new HttpRunner(() => fixture.key, async (address, options) => {
  const response = await fixture.runner!.inject({
    method: "POST", url: new URL(address).pathname, headers: options.headers, payload: String(options.body),
  });
  return { status: response.statusCode, body: response.body };
});
function work(phase: string, job = { mode: "subscription" }) {
  return { runId: randomUUID(), image: "test-worker", phase, job: {...job,...(phase === "review" ? {review:true,reviewProtocol} : {})}, timeoutMs: 10000 };
}

it("可信執行器的測試介面回傳實際映像身分", async () => {
  const imageId = `sha256:${"a".repeat(64)}`;
  fixture.container.mockResolvedValue({exitCode:0,stdout:"",stderr:"",imageId});
  const result = await runner.call<PhaseResult>("phase",{runId:randomUUID(),phase:"test",timeoutMs:10000,image:"test-worker",command:"npm test"});
  expect(result).toMatchObject({exitCode:0,imageId});
  expect(fixture.container).toHaveBeenCalledOnce();
  expect(fixture.container.mock.calls[0][9]).toMatchObject({reportTestImage:true});
});

it.each([false,true])("可信執行器保留映像識別碼的資料庫複驗，失敗不進入模型審查（明訂資料庫：%s）", async required => {
  const image = `sha256:${"b".repeat(64)}`;
  fixture.inspectImage.mockResolvedValue({Id:image,Config:{Labels:required ? {} : {"io.agentflow.sqlserver-helper":"1"}}});
  fixture.container.mockResolvedValue({exitCode:1,stdout:"",stderr:"示範必要測試失敗"});
  const result = await runner.call<PhaseResult>("phase",{...work("review"),image,command:"npm test",requiresSqlServer:required});
  expect(fixture.inspectImage).toHaveBeenCalledWith(image);
  expect(fixture.container).toHaveBeenCalledOnce();
  expect(fixture.container.mock.calls[0].slice(1,4)).toEqual([image,["node","/opt/agentflow/review-sql.mjs"],"none"]);
  expect(result).toMatchObject({sqlReviewFailure:true,exitCode:1});
  expect(fixture.credentials).not.toHaveBeenCalled();
});

it.each([
  ["一般", {}],
  ["SQL Server", { "io.agentflow.sqlserver-helper": "1" }],
  ["專案衍生", { "io.agentflow.derived": "v1" }],
  ["SQL Server 專案衍生", { "io.agentflow.derived": "v1", "io.agentflow.sqlserver-helper": "1" }],
] as const)("%s映像的審查結果都要有相同協定回執，SQL 複驗輸出不能代替", async (_name, labels) => {
  fixture.credentials.mockResolvedValue(identity);
  fixture.inspectImage.mockResolvedValue({ Id: "sha256:" + "c".repeat(64), Config: { Labels: labels } });
  let receipt = {};
  fixture.container.mockImplementation(async (_run, _image, command: string[]) =>
    command.includes("/opt/agentflow/review-sql.mjs")
      ? { exitCode: 0, stdout: JSON.stringify({ reviewProtocol }), stderr: "" }
      : { exitCode: 0, stdout: JSON.stringify({ final: "{}", ...receipt }), stderr: "" });
  const review = () => runner.call<PhaseResult>("phase", { ...work("review"), command: "npm test" });
  await expect(review()).rejects.toThrow("審查輸出無效或不完整");
  receipt = { reviewProtocol: "review-checks-v1" };
  await expect(review()).rejects.toThrow("審查協定版本不相容");
  receipt = { reviewProtocol };
  await expect(review()).resolves.toMatchObject({ exitCode: 0 });
  expect(fixture.container).toHaveBeenCalledTimes("io.agentflow.sqlserver-helper" in labels ? 6 : 3);
});

const privateData = "SyntheticPrivate312";
const eventStream = (event: unknown) => new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } });
type Case = {
  name: string; code: string; kind?: UpstreamFailure["kind"]; status?: number; runnerStatus?: number;
  exitCode?: number; oomKilled?: boolean; reply?: () => Response; containerError?: boolean; authError?: boolean;
  containerFailure?: () => Promise<unknown>;
  output?: string; connectionCode?: string; limit?: "requestBytes" | "responseBytes"; outputProblem?: string;
};
const cases: Case[] = [
  ...([
    [400, "upstream_invalid_request", "upstream_failure", { type: "invalid_request_error" }],
    [401, "auth", "model_config", {}], [404, "model_unavailable", "model_config", { code: "model_not_found" }],
    [502, "upstream_http", "service_unavailable", {}],
  ] as const).map(([status, kind, code, error]) => ({ name: `上游 HTTP ${status}`, status, kind, code, exitCode: 1,
    reply: () => new Response(JSON.stringify({ error: { ...error, message: privateData } }), { status }) })),
  { name: "串流錯誤", code: "upstream_failure", kind: "stream_error", status: 200, exitCode: 1,
    reply: () => eventStream({ type: "response.failed", response: { error: { code: "other", message: privateData } } }) },
  { name: "請求過大", code: "upstream_failure", kind: "request_limit", exitCode: 1, limit: "requestBytes" },
  { name: "回應過大", code: "upstream_failure", kind: "response_limit", status: 200, exitCode: 1, limit: "responseBytes",
    reply: () => eventStream({ type: "response.completed" }) },
  { name: "輸出過量", code: "upstream_failure", kind: "output_limit", status: 200, exitCode: 1,
    reply: () => eventStream({ type: "response.completed", response: { usage: { input_tokens: 2, output_tokens: subscriptionLimits.outputTokens + 1 } } }) },
  { name: "讀取登入失敗", code: "model_config", kind: "auth", runnerStatus: 503, authError: true },
  { name: "工作自行逾時", code: "timeout", exitCode: 124, output: JSON.stringify({ timedOut: true }) },
  { name: "上游先回五百而容器隨後記憶體不足", code: "worker_oom", kind: "upstream_http", status: 500,
    exitCode: 137, oomKilled: true, reply: () => new Response(null, { status: 500 }) },
  { name: "容器記憶體不足", code: "worker_oom", exitCode: 137, oomKilled: true },
  { name: "結束碼 124 缺少逾時輸出", code: "worker_exit", exitCode: 124, output: "" },
  { name: "結束碼 124 的逾時輸出含其他欄位", code: "worker_exit", exitCode: 124, output: JSON.stringify({ timedOut: true, other: privateData }) },
  { name: "逾時輸出搭配一般結束碼", code: "worker_exit", exitCode: 1, output: JSON.stringify({ timedOut: true }) },
  { name: "只有結束碼", code: "worker_exit", exitCode: 1 },
  ...[400, 404, 409, 429, 500].map(runnerStatus => ({
    name: ({ 400: "映像過舊", 404: "映像不存在", 409: "引擎衝突", 429: "引擎限流", 500: "引擎離線" } as Record<number,string>)[runnerStatus],
    code: runnerStatus === 500 ? "service_unavailable" : runnerStatus === 400 ? "worker_image_invalid" : runnerStatus === 404 ? "worker_image_missing" : "runner_error", runnerStatus, containerError: true, ...(runnerStatus === 500 && { connectionCode: "ENOENT" }),
  })),
  { name: "工作網路標記不符", code: "runner_error", runnerStatus: 409, containerFailure: async () => {
    const { Containers } = await vi.importActual<typeof import("../server/containers.js")>("../server/containers.js");
    const c = new Containers("verify-group-test");
    vi.spyOn(c.docker, "getNetwork").mockReturnValue({ inspect: async () => ({ Labels: {} }) } as ReturnType<typeof c.docker.getNetwork>);
    return c.assertNetwork("verify-group-test_workers");
  } },
  { name: "引擎衝突後清理也失敗", code: "runner_error", runnerStatus: 409, containerFailure: async () => {
    const { Containers } = await vi.importActual<typeof import("../server/containers.js")>("../server/containers.js");
    const c = new Containers("verify-group-test");
    vi.spyOn(c, "removeOwnedContainer").mockRejectedValue(new Error(privateData));
    return c.finishContainer("example", randomUUID(), Object.assign(new Error(privateData), { statusCode: 409 }));
  } },
  { name: "執行器在容器階段丟出限流", code: "runner_error", runnerStatus: 429,
    containerFailure: async () => { throw new AppError(429, privateData); } },
  { name: "空白輸出", code: "invalid_output", exitCode: 0, output: "  ", outputProblem: "empty" },
];

it.each(cases)("群組判讀從執行器取得$name，保存退避並在管理看板回報", async c => {
  await reset();
  await seed();
  await db.query("UPDATE settings SET value=value||'{\"codex_model\":\"model-test\",\"ai_mode\":\"subscription\"}'::jsonb");
  await db.query("INSERT INTO messages(id,group_id,type,text,trigger_mode) VALUES('example','group-a','text',$1,'auto')", [privateData]);
  await db.query("UPDATE groups SET triage_failures=2,first_pending_at=now()-interval '6 minutes',last_pending_at=now()-interval '6 minutes'");
  const github = new GitHub();
  vi.spyOn(github, "context").mockResolvedValue({ sha: "base", paths: [], files: {}, truncated: false,
    branches: { names: ["main"], defaultBranch: "main", truncated: false }, branchError: null });
  fixture.credentials.mockResolvedValue(identity);
  if (c.authError) fixture.credentials.mockRejectedValue(new Error(privateData));
  if (c.reply) fixture.upstream.mockImplementation(async () => c.reply!());
  const prior = c.limit && subscriptionLimits[c.limit];
  if (c.limit) subscriptionLimits[c.limit] = 8;
  const app = await buildApp(db);
  try {
    fixture.container.mockImplementation(async (_id, _image, _command, _net, input: string) => {
      if (c.containerFailure) return c.containerFailure();
      if (c.runnerStatus === 400 || c.runnerStatus === 404) throw new WorkerImageError(c.runnerStatus === 400 ? "worker_image_invalid" : "worker_image_missing", c.runnerStatus, privateData);
      if (c.containerError) throw Object.assign(new Error(privateData), { statusCode: c.runnerStatus === 500 ? undefined : c.runnerStatus, code: c.connectionCode });
      const job = JSON.parse(input);
      expect(job.timeoutMs).toBe(290000);
      expect(job.diagnoseTriage).toBe(true);
      if (c.reply || c.limit) await fixture.broker!.inject({ method: "POST", url: new URL(job.proxyUrl).pathname + "/responses",
        headers: { authorization: `Bearer ${job.token}` }, payload: { model: job.model, input: [], stream: true, store: false } });
      return { exitCode: c.exitCode, stdout: c.output ?? privateData, stderr: privateData,
        ...(c.oomKilled !== undefined && { oomKilled: c.oomKilled }) };
    });
    await db.query("INSERT INTO service_health(name,ok,detail) VALUES($1,true,'額度可用') ON CONFLICT(name) DO UPDATE SET ok=true,checked_at=now()", [subscriptionGateName]);
    const model = new CodexClassifier(runner);
    const triage = new Triage(db, new ModeClassifier(db, model, model), github, new Line(db), new Budget(db));
    await expect(runTriageJob(db, triage, "group-a")).rejects.toThrow();
    const response = await app.inject({ url: "/api/state", headers: await session() });
    expect(response.statusCode).toBe(200);
    const { groups, health, alerts } = response.json();
    const reading = health.find((h: { name: string }) => h.name === "triage");
    const expected = { stage: c.outputProblem ? "validate" : "model", code: c.code,
      ...(c.kind && { upstreamKind: c.kind }), ...(c.status && { upstreamStatus: c.status }),
      ...(c.runnerStatus && { runnerStatus: c.runnerStatus }), ...(c.exitCode !== undefined && { exitCode: c.exitCode }), ...(c.connectionCode && { connectionCode: c.connectionCode }),
      ...(c.oomKilled && { oomKilled: true }), ...(c.outputProblem && { outputProblem: c.outputProblem }) };
    const saved = await db.one("SELECT triage_recent,triage_error,triage_last_stop,extract(epoch FROM triage_retry_at-now()) AS delay FROM groups");
    expect(saved.triage_last_stop).toMatchObject(expected);
    expect(await db.one("SELECT ok FROM service_health WHERE name=$1", [subscriptionGateName])).toEqual({ ok: true });
    expect(Number(saved.delay)).toBeGreaterThan(57);
    expect(Number(saved.delay)).toBeLessThanOrEqual(60);
    expect(groups[0]).toMatchObject({ triage_failures: 3, triage_pending: 1, triage_recent: [saved.triage_last_stop], triage_last_stop: saved.triage_last_stop });
    expect(reading).toMatchObject({ ok: false, detail: expect.stringContaining("1 個群組停止判讀") });
    if (c.oomKilled) expect(triageReason(groups[0].triage_last_stop)).toMatch(/^判讀容器因記憶體不足終止/);
    if (c.kind) expect(reading.detail).toContain(upstreamFailureText({ kind: c.kind, status: c.status }));
    const notices = await db.query("SELECT text FROM notifications WHERE kind='triage'");
    expect(notices).toHaveLength(1);
    expect(reading.detail).toContain(triageReason(groups[0].triage_last_stop));
    expect(notices[0].text).toContain(triageReason(groups[0].triage_last_stop));
    expect(reading.detail.split(triageReason(groups[0].triage_last_stop))).toHaveLength(2);
    expect(JSON.stringify([saved, groups, alerts, health, notices])).not.toContain(privateData);
  } finally {
    if (c.limit && prior !== undefined) subscriptionLimits[c.limit] = prior;
    await db.query("DELETE FROM service_health WHERE name=$1", [subscriptionGateName]);
    await app.close();
  }
});

it.each([
  ["舊呼叫", { kind: "triage" }], ["關閉診斷", { kind: "triage", diagnoseTriage: false }],
  ["其他工作", { kind: "review", diagnoseTriage: true }],
] as const)("%s 的容器衝突不加上群組診斷", async (_name, job) => {
  fixture.container.mockRejectedValue(Object.assign(new Error("虛構衝突"), { statusCode: 409 }));
  await expect(runner.call("ai", { image: "test-worker", timeoutMs: 10000, job }))
    .rejects.toMatchObject({ statusCode: 409, runnerFailure: undefined });
});

it.each([["ECONNRESET", "ECONNRESET"], [privateData, undefined]])("應用程式只接收白名單內的執行器連線代碼（%s）", async (input, expected) => {
  const appRunner = new HttpRunner(() => fixture.key, async () => ({
    status: 500, body: JSON.stringify({ runnerFailure: "container", connectionCode: input }),
  }));
  const error = await appRunner.call("ai", {}).catch(e => e);
  expect(error).toHaveProperty("connectionCode", expected);
  const diagnostic = modelFailure(error);
  expect(diagnostic).toMatchObject({ code: "service_unavailable", evidence: { runnerStatus: 500 } });
  if (expected) expect(diagnostic).toHaveProperty("evidence.connectionCode", expected);
  else expect(diagnostic).not.toHaveProperty("evidence.connectionCode");
});

it.each([409, 429])("判讀簽發階段的 %i 保留原本控制流程", async status => {
  fixture.credentials.mockResolvedValue(identity);
  if (status === 429) fixture.credentials.mockRejectedValue(new AppError(429, "Codex 訂閱額度已達上限"));
  const original = SubscriptionBroker.prototype.issue;
  const issue = vi.spyOn(SubscriptionBroker.prototype, "issue");
  if (status === 409) issue.mockImplementationOnce(async function(this: SubscriptionBroker, input) {
    const held = await original.call(this, input);
    try { return await original.call(this, input); } finally { held.revoke(); }
  });
  try {
    const error = await runner.call("ai", { image: "test-worker", timeoutMs: 10000,
      job: { mode: "subscription", kind: "triage", diagnoseTriage: true } }).catch(e => e);
    expect(error).toMatchObject({ statusCode: status, runnerFailure: undefined, upstreamFailure: { kind: status === 429 ? "quota" : "concurrent_request" } });
    expect(modelFailure(error)).toBe(error);
    expect(fixture.container).not.toHaveBeenCalled();
  } finally { issue.mockRestore(); }
});

it("其他一次性推論成功時不新增完成訊號", async () => {
  fixture.credentials.mockResolvedValue(identity);
  fixture.upstream.mockImplementation(async () => eventStream({ type: "response.completed", response: {
    usage: { input_tokens: 2, output_tokens: 1 }, output: [{ type: "message", content: [{ type: "output_text", text: "完成" }] }],
  } }));
  const expected = { exitCode: 0, stdout: "完成", stderr: "" };
  fixture.container.mockImplementation(async (_id, _image, _cmd, _net, input: string) => {
    const job = JSON.parse(input);
    expect((await fixture.broker!.inject({ method: "POST", url: new URL(job.proxyUrl).pathname + "/responses",
      headers: { authorization: `Bearer ${job.token}` }, payload: { model: job.model, input: [], stream: true, store: false } })).statusCode).toBe(200);
    return expected;
  });
  expect(await runner.call("ai", { image: "test-worker", job: { mode: "subscription", kind: "triage" }, timeoutMs: 10000 })).toEqual(expected);
});

it("連線取消只說明已觀察到的中止，工作有更具體原因時優先顯示", () => {
  const cancelled = { upstreamFailure: { kind: "phase_cancelled" } };
  const diagnostic = { code: "worker_exit", upstreamKind: "phase_cancelled", exitCode: 7 } as const;
  expect(modelFailure(cancelled, { exitCode: 7, timedOut: false })).toMatchObject({ code: diagnostic.code, evidence: { upstreamKind: diagnostic.upstreamKind, exitCode: 7 } });
  expect(triageReason(diagnostic)).toMatch(/^判讀工作異常結束.*工作結束碼 7.*已取消.*原因未確認/);
  expect(modelFailure({ upstreamFailure: { kind: "phase_cancelled" } }, { exitCode: 124, timedOut: true }))
    .toMatchObject({ code: "timeout", evidence: { upstreamKind: "phase_cancelled", exitCode: 124 } });
  expect(modelFailure({ upstreamFailure: { kind: "phase_cancelled" } }, { exitCode: 137, timedOut: false, oomKilled: true }))
    .toMatchObject({ code: "worker_oom" });
});

it("只有取得上游狀態碼時才提示查看狀態碼", () => {
  expect(triageNextStep({ code: "upstream_failure", upstreamKind: "invalid_request" })).not.toContain("狀態碼");
  expect(triageNextStep({ code: "upstream_failure", upstreamKind: "invalid_request", upstreamStatus: 400 })).toContain("狀態碼");
});

const categories = {
  model_denied: "model_config", model_unavailable: "model_config", auth: "model_config",
  phase_deadline: "timeout", connection: "service_unavailable", invalid_stream: "service_unavailable",
  stream_interrupted: "service_unavailable", stream_server_error: "service_unavailable",
  invalid_request: "upstream_failure", invalid_tools: "upstream_failure", tool_denied: "upstream_failure",
  tool_limit: "upstream_failure", tool_choice_denied: "upstream_failure", phase_cancelled: "upstream_failure",
  concurrent_request: "upstream_failure", usage_limit: "upstream_failure", request_limit: "upstream_failure",
  upstream_http: "upstream_failure", upstream_invalid_request: "upstream_failure", redirect: "upstream_failure",
  quota: "upstream_failure", quota_unavailable: "upstream_failure", missing_body: "upstream_failure",
  response_limit: "upstream_failure", frame_limit: "upstream_failure", invalid_event: "upstream_failure",
  stream_error: "upstream_failure", invalid_usage: "upstream_failure", duplicate_completion: "upstream_failure",
  output_limit: "upstream_failure", protected_data: "upstream_failure",
} satisfies Record<UpstreamFailure["kind"], string>;
it.each(Object.entries(categories))("上游種類 %s 保留原分類與固定說明", (kind, code) => {
  const failure = modelFailure({ upstreamFailure: { kind, status: 600, privateData } });
  expect(failure).toMatchObject({ code, evidence: { upstreamKind: kind } });
  expect(failure).not.toHaveProperty("evidence.upstreamStatus");
  expect(JSON.stringify(failure)).not.toContain(privateData);
});

it.each(["code", "review", "triage"])("%s 並行遭拒後原連線中止，開發與審查不記健康失敗、不補測也不重試", async phase => {
  const broker = fixture.broker!;
  if (!broker.server.listening)
    await new Promise<void>(resolve => broker.server.listen(0, "127.0.0.1", resolve));
  const port = (broker.server.address() as AddressInfo).port;
  let start!: () => void, abort!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const aborted = new Promise<void>(resolve => { abort = resolve; });
  fixture.credentials.mockResolvedValue(identity);
  fixture.upstream.mockImplementation(async (_url, options) => new Promise((_resolve, reject) => {
    options!.signal!.addEventListener("abort", () => { reject(new Error("虛構中止")); abort(); }, { once: true });
    start();
  }));
  fixture.container.mockImplementation(async (_id, _image, _cmd, _net, input: string) => {
    const job = JSON.parse(input);
    const url = `http://127.0.0.1:${port}${new URL(job.proxyUrl).pathname}/responses`;
    const options = { method: "POST", headers: { authorization: `Bearer ${job.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: job.model, input: [], stream: true, store: false }) };
    const client = new AbortController();
    const first = fetch(url, { ...options, signal: client.signal });
    try {
      await started;
      const second = await fetch(url, options);
      await second.text();
      expect(second.status).toBe(429);
    } finally { client.abort(); }
    await expect(first).rejects.toThrow();
    await aborted;
    await new Promise(resolve => setImmediate(resolve));
    return { exitCode: 1, stderr: "虛構失敗", stdout: "" };
  });
  if (phase === "triage") {
    const request = { image: "test-worker", timeoutMs: 10000, job: { mode: "subscription", kind: "triage", diagnoseTriage: true } };
    expect((await runner.call<PhaseResult>("ai", request)).upstreamFailure).toEqual({ kind: "concurrent_request" });
    return;
  }
  const health = vi.fn(), probe = vi.fn(), recover = vi.fn();
  const diagnostics = new RunInferenceDiagnostics();
  const result = await diagnostics.phase(true, phase, runner.call<PhaseResult>("phase", work(phase)), async () => {}, recover, health);
  diagnostics.finish(probe);
  expect(result.upstreamFailure).toEqual({ kind: "phase_cancelled" });
  expect(health).not.toHaveBeenCalled();
  expect(probe).not.toHaveBeenCalled();
  expect(recover).not.toHaveBeenCalled();
  const failure = classifyFailure(result.stderr, phase, "task", undefined, diagnostics.failure);
  expect(taskRetryDelays(failure.category, diagnostics.failure)).toEqual([]);
});

const current = async () => {};
const recovered = async () => {};

it.each(["code", "review"])("%s 只把主機代理的失敗類別交給健康檢查，容器結束碼零不能取代完成證據", async (phase) => {
  fixture.credentials.mockResolvedValue(identity);
  const evidence = vi.fn();
  const recover = vi.fn();
  const probe = vi.fn();
  const diagnostics = new RunInferenceDiagnostics();
  let exitCode = 0;
  let callBroker = false;
  fixture.container.mockImplementation(async (_id, _image, _command, _net, input: string) => {
    if (callBroker) {
      const job = JSON.parse(input);
      const response = await fixture.broker!.inject({
        method: "POST", url: new URL(job.proxyUrl).pathname + "/responses",
        headers: { authorization: `Bearer ${job.token}` },
        payload: { model: job.model, input: [], stream: true, store: false },
      });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
    }
    return { exitCode, stdout: JSON.stringify({ ...(phase === "review" ? {reviewProtocol} : {}), inferenceCompleted: true, upstreamFailure: { kind: "auth" } }), stderr: "" };
  });
  fixture.upstream.mockImplementation(async () => new Response(null, { status: 502 }));
  const run = () => diagnostics.phase(true, phase, runner.call<PhaseResult>("phase", work(phase)), current, recover, evidence);
  await run();
  exitCode = 1;
  await run();
  expect(evidence).not.toHaveBeenCalled();
  callBroker = true;
  exitCode = 0;
  await run();
  expect(recover).not.toHaveBeenCalled();
  expect(evidence).not.toHaveBeenCalled();
  exitCode = 1;
  await run();
  expect(evidence.mock.calls).toEqual([[{ kind: "upstream_http", status: 502 }]]);
  diagnostics.finish(probe);
  expect(probe).toHaveBeenCalledOnce();
});

it.each(["code", "review"])("%s 只有本階段代理真的傳回完成的推論才回報恢復", async (phase) => {
  fixture.credentials.mockResolvedValue(identity);
  const recoveredWork = vi.fn(async () => {});
  const result = { exitCode: 0, stdout: phase === "review" ? JSON.stringify({reviewProtocol,final:"推論成功"}) : "推論成功", stderr: "" };
  const diagnostics = new RunInferenceDiagnostics();
  const body = work(phase);
  const run = () => diagnostics.phase(true, phase, runner.call<PhaseResult>("phase", body), current, recoveredWork);
  fixture.container.mockResolvedValue(result);
  await run();
  expect(recoveredWork).not.toHaveBeenCalled();
  fixture.container.mockImplementation(async (_id, _image, _command, _net, input: string) => {
    const job = JSON.parse(input);
    await fixture.broker!.inject({
      method: "POST", url: new URL(job.proxyUrl).pathname + "/responses",
      headers: { authorization: `Bearer ${job.token}` },
      payload: { model: job.model, input: [], stream: true, store: false },
    });
    return result;
  });
  const reply = (output: number, text: string, tail = "") => new Response(
    `data: ${JSON.stringify({ type: "response.completed", response: { output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 3, output_tokens: output } } })}\n\n${tail}`,
    { headers: { "content-type": "text/event-stream" } },
  );
  fixture.upstream.mockResolvedValueOnce(reply(0, "完成")).mockResolvedValueOnce(reply(2, ""))
    .mockResolvedValueOnce(reply(2, "完成", "截斷")).mockResolvedValueOnce(reply(2, "完成"));
  await run();
  await run();
  await run();
  expect(recoveredWork).not.toHaveBeenCalled();
  await run();
  expect(recoveredWork).toHaveBeenCalledTimes(1);
  fixture.container.mockResolvedValue(result);
  await run();
  expect(recoveredWork).toHaveBeenCalledTimes(1);
  expect(fixture.upstream).toHaveBeenCalledTimes(4);
});

it.each([
  ["期限已到", "階段失敗"], ["需求版本已改變", "授權失敗"], ["需求版本已改變", "階段成功"],
] as const)("%s 時以實際停止原因優先，%s 不得觸發補測或恢復", async (stop, source) => {
  const diagnostics = new RunInferenceDiagnostics();
  const recover = vi.fn(async () => {});
  const probe = vi.fn();
  const transport = new HttpRunner(() => fixture.key, async () => ({
    status: 502, body: JSON.stringify({ error: "上游未回應", upstreamFailure: { kind: "upstream_http", status: 502 } }),
  }));
  const phase = source === "授權失敗" ? transport.call<PhaseResult>("phase", work("code"))
    : Promise.resolve<PhaseResult>(source === "階段成功"
      ? { exitCode: 0, stdout: "", stderr: "", inferenceCompleted: true }
      : { exitCode: 1, stdout: "", stderr: "", upstreamFailure: { kind: "upstream_http", status: 502 } });
  const evidence = vi.fn();
  await expect(diagnostics.phase(true, "code", phase, async () => { throw new Error(stop); }, recover, evidence)).rejects.toThrow(stop);
  expect(evidence).not.toHaveBeenCalled();
  expect(diagnostics.failure).toBeUndefined();
  diagnostics.finish(probe);
  expect(probe).not.toHaveBeenCalled();
  expect(recover).not.toHaveBeenCalled();
});

it("失敗證據寫入失敗時不蓋掉原本的訂閱錯誤，也不丟掉補測請求", async () => {
  fixture.credentials.mockRejectedValue(new Error("SyntheticPrivate1234"));
  const diagnostics = new RunInferenceDiagnostics();
  const evidence = vi.fn(async () => { throw new Error("SyntheticPrivate1234"); });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const request = vi.fn();
  try {
    await expect(diagnostics.phase(true, "review", runner.call<PhaseResult>("phase", work("review")), current, recovered, evidence))
      .rejects.toMatchObject({ statusCode: 503, upstreamFailure: { kind: "auth" } });
    diagnostics.finish(request);
    expect(evidence).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    expect(warn.mock.calls.flat().join(" ")).not.toContain("SyntheticPrivate1234");
  } finally { warn.mockRestore(); }
});

it("健康讀數無法寫入仍交回原本的工作結果，不觸發補測也不公開錯誤原文", async () => {
  const diagnostics = new RunInferenceDiagnostics();
  const request = vi.fn();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const result: PhaseResult = { exitCode: 0, stdout: "修改完成", stderr: "", inferenceCompleted: true };
  try {
    await expect(diagnostics.phase(true, "code", Promise.resolve(result), current,
      async () => { throw new Error("SyntheticPrivate1234"); })).resolves.toBe(result);
    diagnostics.finish(request);
    expect(request).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("SyntheticPrivate1234");
  } finally {
    warn.mockRestore();
  }
});

it.each([
  ["code", "auth", 503, new Error("SyntheticPrivate1234"), "訂閱登入讀取失敗，未使用其他計費方式"],
  ["review", "quota_unavailable", 429, new AppError(429, "無法確認訂閱額度，暫停新的推論"), "無法確認訂閱額度，暫停新的推論"],
  ["code", "quota", 429, new AppError(429, "Codex 訂閱額度已達上限"), "Codex 訂閱額度已達上限"],
  ["review", "model_denied", 403, null, "訂閱登入或指定模型不可用"],
] as const)("%s 授權失敗時保留 %s、原狀態碼與執行事件，不啟動工作", async (phase, kind, statusCode, error, message) => {
  if (error) fixture.credentials.mockRejectedValue(error);
  else fixture.credentials.mockResolvedValue({ ...identity, models: [] });
  const body = work(phase);
  const request = vi.fn();
  const diagnostics = new RunInferenceDiagnostics();
  const evidence = vi.fn();
  await expect(diagnostics.phase(true, phase, runner.call<PhaseResult>("phase", body), current, recovered, evidence)).rejects.toMatchObject({
    message, statusCode, upstreamFailure: { kind },
  });
  expect(await runner.observations(body.runId, 0)).toContainEqual(expect.objectContaining({
    kind: "phase_end", phase, detail: kind, exitCode: 1,
  }));
  expect(fixture.container).not.toHaveBeenCalled();
  expect(evidence.mock.calls).toEqual([[{ kind }]]);
  expect(request).not.toHaveBeenCalled();
  diagnostics.finish(request);
  expect(request).toHaveBeenCalledTimes(1);
});

it.each([
  ["付費模式", false, "code", { kind: "auth" }],
  ["非推論階段", true, "install", { kind: "auth" }],
  ["任意上游字串", true, "review", { kind: "SyntheticPrivate1234" }],
] as const)("%s 不以執行器錯誤觸發訂閱重測", async (_label, subscription, phase, upstreamFailure) => {
  const transport = new HttpRunner(() => fixture.key, async () => ({
    status: 503, body: JSON.stringify({ error: "執行器無法完成工作", upstreamFailure }),
  }));
  const diagnostics = new RunInferenceDiagnostics();
  await expect(diagnostics.phase(subscription, phase, transport.call<PhaseResult>("phase", work(phase)), current, recovered))
    .rejects.toMatchObject({ statusCode: 503 });
  const request = vi.fn();
  diagnostics.finish(request);
  expect(request).not.toHaveBeenCalled();
});

it("一般容器錯誤即使文字或狀態相同，也不當成訂閱代理的授權診斷", async () => {
  fixture.credentials.mockResolvedValue(identity);
  fixture.container.mockRejectedValue(new AppError(503, "訂閱登入讀取失敗，未使用其他計費方式"));
  const body = work("code");
  const request = vi.fn();
  const diagnostics = new RunInferenceDiagnostics();
  const error = await diagnostics.phase(true, "code", runner.call<PhaseResult>("phase", body), current, recovered).catch((reason: Error) => reason);
  expect(error).toMatchObject({ statusCode: 503 });
  expect(error).not.toMatchObject({ upstreamFailure: expect.anything() });
  expect(await runner.observations(body.runId, 0)).not.toContainEqual(expect.objectContaining({ detail: "auth" }));
  diagnostics.finish(request);
  expect(request).not.toHaveBeenCalled();
});
