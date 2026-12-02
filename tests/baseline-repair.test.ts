import { ingestDiscord } from "../server/discord.js";
import { syncProjectRepos } from "../server/repo-missing.js";
import {
  groupGate,
  queuedOperations,
  queuedAt,
  withTransactionOrder,
} from "./transaction-order.js";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { reviewDecision } from "./review-fixture.js";
import { db, reset, fixture, confirmTask } from "./helpers.js";
import {
  Execution,
  type PhaseResult,
  type Runner,
} from "../server/execution.js";
import { GitHub } from "../server/github.js";
import { Line } from "../server/line.js";
import { Budget } from "../server/budget.js";
import { subscriptionGateName } from "../server/subscription-gate.js";
import type { Project, Task } from "../shared/types.js";
import { parseFailure, primaryFix } from "../shared/failure-text.js";
import { createBaselineRepair } from "../server/baseline.js";
import { AppError } from "../server/policy.js";
import { buildApp } from "../server/app.js";
import { dashboardAction, session } from "./helpers.js";

beforeEach(reset);
afterAll(() => db.close());

// 虛構專案的 xUnit 測試輸出：兩個測試在修改前就失敗。
export const redBaseline: PhaseResult = {
  exitCode: 1,
  stdout: [
    "隔離測試服務已備妥；開始完整測試。",
    "[xUnit.net 00:00:02.10]     Demo.Shop.Tests.StockTests.Reserve_ShouldLock(rush: True) [FAIL]",
    "[xUnit.net 00:00:02.10]       Assert.Equal() Failure: Values differ",
    "[xUnit.net 00:00:02.10]       Stack Trace:",
    "[xUnit.net 00:00:02.20]     Demo.Shop.Tests.StockTests.Release_ShouldUnlock [FAIL]",
    "[xUnit.net 00:00:02.20]       System.InvalidOperationException : 找不到虛構庫存 B-002",
    "Failed!  - Failed:     2, Passed:    40, Skipped:     0, Total:    42",
  ].join("\n"),
  stderr:
    "    at command (file:///workspace/scripts/test.mjs:31:34)\n\nNode.js v24.0.0",
};

/** 自動設定的專案：驗證通過後派一筆修改；每次測試階段依序取 tests 的結果，用完後一律通過。 */
async function autoScenario(
  tests: PhaseResult[],
  opts: {
    path?: string;
    additions?: string[];
    deleted?: string[];
    buildOnly?: boolean;
    previousContent?: string;
    keepSetup?: boolean;
    failCleanTest?: boolean;
    dotnet?: boolean;
    imageIds?: string[];
    modelText?: string;
    excludedProof?: { path: string; content: string };
    acceptance?: string;
    resumable?: boolean;
    phaseStarted?: (phase: string, timeoutMs: number) => void;
    reviewObservation?: (observation: unknown) => { passed: boolean; findings: string[]; notes: string[]; blocker: string };
    review?: { passed?: boolean; findings: string[]; notes?: string[]; blocker?: string; evidenceBasis?: string };
  } = {},
) {
  const projectId = await fixture();
  const task = await db.one<Task>(
    "INSERT INTO tasks(project_id,group_id,title,summary,acceptance,status,approved_version,dedupe_key,target_branch) VALUES($1,'group-a','修正按鈕','按鈕顯示綠色','[\"顯示綠色\"]','queued',1,'one','main') RETURNING *",
    [projectId],
  );
  await db.query(
    "UPDATE settings SET value=jsonb_set(value,'{ai_mode}','\"subscription\"')",
  );
  await db.query("DELETE FROM service_health WHERE name=$1", [
    subscriptionGateName,
  ]);
  await db.query(
    "UPDATE projects SET setup_mode='auto',validated_at=NULL,enabled=false,install_command='',test_command=''",
  );
  const github = new GitHub();
  github.client = async () => { throw new Error("測試禁止呼叫外部 GitHub"); };
  if (opts.acceptance) await db.query("UPDATE tasks SET acceptance=jsonb_build_array($2::text) WHERE id=$1", [task.id,opts.acceptance]);
  let sha = "1111111aaaaaaaaa";
  github.base = async () => sha;
  github.archive = async () => new Blob(["archive"]).stream();
  github.ensureIssue = async () => ({
    number: 1,
    url: "https://github.com/test/repo/issues/1",
  });
  github.findPr = async () => undefined!;
  let published = 0;
  let publishedReport = "";
  github.publish = async (_p, _t, _files, report, guard) => {
    await guard?.();
    publishedReport = report;
    published++;
    return {
      number: 2,
      html_url: "https://github.com/test/repo/pull/2",
    } as Awaited<ReturnType<GitHub["publish"]>>;
  };
  const projectFiles: Record<string, string> = opts.dotnet
    ? { "tests/Example.Tests.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /></ItemGroup></Project>' }
    : { "package.json": opts.buildOnly ? '{"scripts":{"build":"tsc"}}' : '{"scripts":{"test":"vitest run"}}' };
  github.setupContext = async () => ({
    files: projectFiles,
    locks: [],
  });
  const queue = [...tests];
  const observations: unknown[] = [];
  const commands: (string | undefined)[] = [];
  const content = (path: string) => Buffer.from(opts.dotnet
    ? path.endsWith(".cs") ? "using Xunit; public class ExampleTests { [Fact] public void Example() => Assert.Equal(4, 2 + 2); }" : "# 示範驗收說明"
    : "a");
  const metadata = (bytes: Buffer) => ({bytes:bytes.length, mode:"100644", hash:createHash("sha256").update(bytes).digest("hex")});
  let workspaceChanged = false;
  let coded = 0,
    testCalls = 0,
    prompt = "",
    feedback = "";
  const runner: Runner = {
    async upload() { workspaceChanged = false; },
    ...(opts.resumable ? { async applyCandidate() { workspaceChanged = true; } } : {}),
    account: async () => ({
      allowed: true,
      checkedAt: new Date().toISOString(),
    }),
    async call<T>(path: string, raw: unknown): Promise<T> {
      const body = raw as {
        phase?: string;
        timeoutMs?: number;
        command?: string;
        job?: { prompt?: string; feedback?: string; testObservation?: unknown };
      };
      const ok: PhaseResult = { exitCode: 0, stdout: "", stderr: "" };
      if (path === "ai")
        return {
          ...ok,
          stdout: JSON.stringify({
            final: JSON.stringify({
              install: opts.dotnet ? "dotnet restore tests/Example.Tests.csproj" : "npm ci",
              test: opts.dotnet ? "dotnet test tests/Example.Tests.csproj --no-restore" : opts.buildOnly ? "npm run build" : "npm test",
              verification: opts.buildOnly ? "build" : "tests",
              explanation: "依實際套件設定執行測試",
              evidence: opts.dotnet ? [{ path: "tests/Example.Tests.csproj", quote: "Microsoft.NET.Test.Sdk" }] : [
                { path: "package.json", quote: opts.buildOnly ? '"build":"tsc"' : '"test":"vitest run"' },
              ],
            }),
          }),
        } as T;
      if (path !== "phase") return ok as T;
      opts.phaseStarted?.(body.phase!, body.timeoutMs!);
      if (body.phase === "test") {
        testCalls++;
        commands.push(body.command);
        return { ...(opts.failCleanTest && testCalls>1 && !workspaceChanged ? redBaseline : queue.shift() ?? ok), imageId: opts.imageIds?.[testCalls - 1] ?? `sha256:${"1".repeat(64)}` } as T;
      }
      if (body.phase === "code") {
        coded++;
        workspaceChanged = true;
        prompt = body.job?.prompt ?? "";
        feedback = body.job?.feedback ?? "";
        if (opts.modelText) return { ...ok, stdout: JSON.stringify({final: opts.modelText}) } as T;
      }
      if (body.phase === "collect")
        return {
          ...ok,
          stdout: JSON.stringify({
            ...(opts.excludedProof ? { comparison: opts.excludedProof } : {}),
            ...(workspaceChanged && opts.additions ? { manifest: [...opts.additions.map(path => ({ path, before: opts.previousContent === undefined ? null : metadata(Buffer.from(opts.previousContent)), after: metadata(content(path)) })), ...(opts.deleted ?? []).map(path => ({path, before:metadata(content(path)),after:null}))] } : {}),
            files: workspaceChanged && opts.additions ? [...opts.additions.map(path => ({ path, content: content(path).toString("base64"), mode: "100644" })), ...(opts.deleted ?? []).map(path => ({path,content:null,mode:"100644"}))] : workspaceChanged
              ? [
                  {
                    path: opts.path ?? "src/stock.ts",
                    content: "YQ==",
                    mode: "100644",
                  },
                ]
              : [],
          }),
        } as T;
      if (body.phase === "review") {
        observations.push(body.job?.testObservation);
        const decision = opts.reviewObservation?.(body.job?.testObservation) ?? opts.review ?? reviewDecision();
        return {
          ...ok,
          stdout: JSON.stringify({
            final: JSON.stringify(
              decision.blocker === undefined ? decision : {evidenceBasis:"none", notes:[], ...decision},
            ),
          }),
        } as T;
      }
      return ok as T;
    },
  };
  const execution = new Execution(
    db,
    github,
    new Line(db),
    new Budget(db),
    runner,
  );
  await execution.validate(await db.one<Project>("SELECT * FROM projects"));
  // 驗證之後換了建置設定：派工不能沿用驗證結果，要先驗證新基底。
  if (!opts.keepSetup) github.setupContext = async () => ({
    files: {
      ...projectFiles,
      "vitest.config.ts": "export default {};",
    },
    locks: [],
  });
  await confirmTask(task.id);
  return {
    task,
    github,
    execution,
    setSha: (next: string) => (sha = next),
    counts: () => ({ coded, testCalls, published, prompt, feedback }),
    observations,
    publishedReport: () => publishedReport,
    commands,
    restart: () => new Execution(db, github, new Line(db), new Budget(db), runner),
    reload: (id = task.id) =>
      db.one<Task>("SELECT * FROM tasks WHERE id=$1", [id]),
  };
}

it("只新增說明與一項測試，兩次完整命令成功而有三十四項略過時，不重修且保留逐項狀態待確認", async () => {
  const output = (passed: number) => ({ exitCode: 0, stdout: `Passed!  - Failed: 0, Passed: ${passed}, Skipped: 34, Total: ${passed + 34}`, stderr: "" });
  const run = await autoScenario([output(10), output(10), output(11)], {
    dotnet: true,
    additions: ["docs/example.md", "tests/ExampleTests.cs"],
    reviewObservation: observation => {
      const sufficient = (observation as { conclusion?: string } | null)?.conclusion === "兩邊完整命令成功，差異僅新增一般檔案";
      return sufficient
        ? { passed: true, blocker: "none", evidenceBasis: "selectionReviewed", findings: [], notes: ["略過的三十四項是否相同仍待人工確認"] }
        : { passed: false, blocker: "evidence", findings: ["缺少兩次執行可支持的結論"], notes: [] };
    },
  });
  await run.execution.execute(run.task.id);
  expect(run.counts()).toMatchObject({ coded: 1, published: 1, testCalls: 3 });
  expect(run.commands.slice(-2)).toEqual(Array(2).fill("dotnet test tests/Example.Tests.csproj --no-restore"));
  const task = await db.one<{ review_note: string }>("SELECT review_note FROM tasks WHERE id=$1", [run.task.id]);
  expect(task.review_note).toContain("略過的三十四項是否相同仍待人工確認");
  expect(task.review_note).toContain("沒有觀察到既有測試由通過變成失敗");
});

it.each([300,800])("修改後剩半秒，收集耗時 %i 毫秒時只接續已收集的候選",async cost=>{
  const start=Date.now(); let now=start, tracking=false, seen=false;
  const clock=vi.spyOn(Date,"now").mockImplementation(()=>now);
  try {
    const run=await autoScenario([ok,ok],{keepSetup:true,resumable:true,phaseStarted:(phase,left)=>{
      if(!tracking)return;
      if(phase==="code"){now+=left-500;seen=true;}
      else if(seen&&phase==="collect"){now+=cost;seen=false;}
      else if(phase==="test") now+=1000;
    }});
    tracking=true;
    await run.execution.execute(run.task.id);
    expect((await run.reload()).status).toBe(cost===300?"queued":"failed");
    expect(await db.query("SELECT id FROM runs WHERE task_id=$1 AND result->'candidate' IS NOT NULL",[run.task.id])).toHaveLength(cost===300?1:0);
  } finally {clock.mockRestore();}
});

it("快取命中時基底命令本會失敗、候選通過，仍只依候選測試發布",async()=>{
  const run=await autoScenario([ok,ok],{keepSetup:true,failCleanTest:true});
  await run.execution.execute(run.task.id);
  expect(run.counts()).toMatchObject({coded:1,testCalls:2,published:1});
  expect(run.observations[0]).toMatchObject({baselineStatus:"not_run",conclusion:null});
});

it.each(["缺少原因","仍須修正","無效後重試"])("快取且沒有基底時保留審查退回的理由與有效操作：%s", async reason=>{
  let retry=false;
  const run=await autoScenario(Array(6).fill(ok),{keepSetup:true,resumable:true,reviewObservation:()=>{
    if(retry)return reviewDecision();
    if(reason==="無效後重試")return {passed:true,blocker:"格式錯誤",notes:[],findings:[]};
    if(reason==="仍須修正")return {passed:false,blocker:"change",findings:["庫存更新順序錯誤"],notes:[]};
    return {passed:false,blocker:"evidence",findings:[" "],notes:[]};
  }});
  await run.execution.execute(run.task.id);
  const task=await run.reload();
  expect(run.observations[0]).toMatchObject({baselineStatus:"not_run",conclusion:null});
  expect(run.counts()).toMatchObject({published:0,coded:reason==="仍須修正"?2:1});
  const failure=parseFailure(task.last_error);
  if(reason==="缺少原因")expect(failure?.detail).toContain("審查未說明");
  if(reason==="缺少原因")expect(primaryFix(failure).kind).toBe("amend");
  if(reason==="無效後重試"){
    expect(primaryFix(failure).kind).toBe("retry");
    retry=true;
    await dashboardAction(task.id,"retry",task.version);
    await run.restart().execute(task.id);
    expect(run.counts()).toMatchObject({published:1,coded:1});
  }
});

it("只有候選成功的結論不能冒充逐檔比對，系統限制與十項審查意見分開",async()=>{
  const notes=Array.from({length:10},(_,index)=>"請人工核對示範項目"+(index+1));
  const run=await autoScenario([ok,ok],{keepSetup:true,review:{...reviewDecision(),evidenceBasis:"selectionReviewed",notes}});
  const sha = "2".repeat(40);
  const object = async () => ({data:{sha}});
  const create = vi.fn(async (_request:{body:string}) => ({
    data:{number:2,html_url:"https://github.com/test/repo/pull/2"},
  }));
  run.github.client = async () => ({
    git:{getCommit:async()=>({data:{tree:{sha}}}),createBlob:object,createTree:object,createCommit:object,createRef:object},
    pulls:{create},
  } as unknown as Awaited<ReturnType<GitHub["client"]>>);
  run.github.publish = GitHub.prototype.publish.bind(run.github);
  await run.execution.execute(run.task.id);
  expect((await run.reload()).status).toBe("ready");
  expect(create).toHaveBeenCalledOnce();
  const body = create.mock.calls[0][0].body;
  expect(body).toContain("Closes #1");
  expect(body).toContain("系統觀測限制");
  expect(body).not.toContain("沒有觀察到既有測試由通過變成失敗");
  expect(body.split("\n").filter(line=>line.startsWith("- [ ] "))).toEqual(notes.map(item=>"- [ ] "+item));
  expect(body.indexOf("不能證明既有測試未受影響")).toBeLessThan(body.indexOf("審查員認為"));
});

const modes = ["none", "commandPair"];
it.each(modes)("僅有建置的專案照常發布，不能據此推斷既有測試通過（%s）", async basis => {
  const run = await autoScenario([ok,ok,ok], {buildOnly:true,keepSetup:true,additions:["src/example.ts"],review:{...reviewDecision(),evidenceBasis:basis}});
  await run.execution.execute(run.task.id);
  expect(run.commands.at(-1)).toBe("npm run build");
  expect(run.observations[0]).toMatchObject({conclusion:null});
  expect(run.counts()).toMatchObject({published:1,coded:1});
  const task = await db.one<{status:string;review_note:string}>("SELECT status,review_note FROM tasks WHERE id=$1",[run.task.id]);
  expect(task.status).toBe("ready");
  expect(run.publishedReport()).toContain("未執行自動測試");
  expect(task.review_note.includes("不能證明既有測試未受影響")).toBe(basis === "commandPair");
});
it.each(modes.flatMap(basis => ["src/button.ts", "tests/test_stock.py", "src/stock.test.ts", "conftest.py", "vitest.config.ts", "Directory.Build.props", "scripts/test.sh"].map(path => ({basis,path}))))("新增 $path 的完整差異只證明新增，不代表測試選取未變（$basis）", async ({path,basis}) => {
  const run = await autoScenario([ok,ok,ok], { additions:[path], review:{...reviewDecision(),evidenceBasis:basis} });
  await run.execution.execute(run.task.id);
  expect(run.observations[0]).toMatchObject({ conclusion:"兩邊完整命令成功，差異僅新增一般檔案" });
  expect(run.counts()).toMatchObject({published:1,coded:1});
  const task = await db.one<{review_note:string}>("SELECT review_note FROM tasks WHERE id=$1", [run.task.id]);
  expect(task.review_note.includes("不能證明既有測試未受影響")).toBe(basis === "commandPair");
});

it.each(modes.flatMap(basis => ["刪除", "改名"].map(action => ({basis,action}))))("$action 既有程式仍發布，不能宣稱只有新增（$basis）", async ({basis,action}) => {
  const run = await autoScenario([ok,ok,ok], { additions:action === "改名" ? ["src/current.ts"] : [], deleted:["src/previous.ts"], review:{...reviewDecision(),evidenceBasis:basis} });
  await run.execution.execute(run.task.id);
  expect(run.counts()).toMatchObject({published:1,coded:1});
  expect(run.observations[0]).toMatchObject({conclusion:null});
  const task = await db.one<{status:string; review_note:string}>("SELECT status,review_note FROM tasks WHERE id=$1",[run.task.id]);
  expect(task.status).toBe("ready");
  expect(task.review_note.includes("不能證明既有測試未受影響")).toBe(basis === "commandPair");
});

it("只有命令比對時，即使審查漏寫備註也不能讓使用者誤認略過項目已逐項核對", async () => {
  const run = await autoScenario([ok, ok, ok], {
    additions: ["docs/example.md", "tests/ExampleTests.cs"],
    review: { passed: true, blocker: "none", evidenceBasis: "commandPair", findings: [], notes: [] },
  });
  await run.execution.execute(run.task.id);
  expect(run.counts()).toMatchObject({ published: 1, coded: 1 });
  const task = await db.one<{ review_note: string }>("SELECT review_note FROM tasks WHERE id=$1", [run.task.id]);
  expect(task.review_note).toContain("未取得逐項報告，略過項目是否相同仍待人工確認");
});

it("基底命令通過但兩次測試使用同名不同映像時不得宣稱未觀察到退步", async () => {
  const first = `sha256:${"1".repeat(64)}`;
  const second = `sha256:${"2".repeat(64)}`;
  const run = await autoScenario([ok, ok, ok], {
    additions: ["docs/example.md", "tests/ExampleTests.cs"], imageIds: [first, first, second],
    review: { passed: false, blocker: "evidence", findings: ["基底與候選的映像不同"] },
  });
  await run.execution.execute(run.task.id);
  expect(run.observations[0]).toMatchObject({ baselineStatus:"passed", baselineImageId: first, candidateImageId: second, conclusion: null });
  expect(run.counts()).toMatchObject({ coded: 1, published: 0 });
});

it.each(["obj/result.trx", "obj/comparison.json", "obj/tests.log", "模型摘要"])("候選自行提供%s時，不能讓獨立審查把逐項相同當成系統結論", async source => {
  const claim = "示範測試逐項相同";
  const run = await autoScenario([ok,ok,ok], {
    additions: ["docs/example.md", "tests/ExampleTests.cs"],
    excludedProof: {path:source,content:claim}, modelText: claim,
    review: {passed:true,blocker:"none",evidenceBasis:"individualCases",findings:[],notes:[]},
  });
  await run.execution.execute(run.task.id);
  expect(JSON.stringify(run.observations)).not.toContain(claim);
  expect(run.counts()).toMatchObject({published:0,coded:1});
  expect((await run.reload()).last_error).toContain("逐項報告");
});

it("核准條件要求提供逐項測試報告時，不可用兩次退出碼或模型通過判決代替", async () => {
  const run = await autoScenario([ok,ok,ok], {
    additions: ["docs/example.md", "tests/ExampleTests.cs"], acceptance:"交付既有測試各項的前後結果",
    review: {passed:false,blocker:"evidence",evidenceBasis:"individualCases",findings:["交付既有測試各項的前後結果"],notes:[]},
  });
  await run.execution.execute(run.task.id);
  expect(run.counts()).toMatchObject({ published:0, coded:1 });
  expect((await run.reload()).last_error).toContain("逐項報告");
});

it("逐項證據判決引用不存在的驗收條件時，不接受為有效退回原因", async () => {
  const run = await autoScenario([ok,ok,ok], { acceptance:"匯出庫存明細", review:{passed:false,blocker:"evidence",evidenceBasis:"individualCases",findings:["交付既有測試各項的前後結果"],notes:[]} });
  await run.execution.execute(run.task.id);
  expect(run.counts()).toMatchObject({published:0,coded:1});
  expect((await run.reload()).last_error).toContain("沒有對應的驗收條件");
});

it.each(modes.flatMap(basis => ["src/stock.ts", "tests/ExampleTests.cs", "tests/vitest.config.ts", "Directory.Build.props", "scripts/test.sh"].map(path => ({basis,path}))))("更動既有 $path 時發布通過審查的候選，並說明證據限制（$basis）", async ({path,basis}) => {
  const run = await autoScenario([ok,ok,ok], { additions:[path], previousContent:"既有內容", review:{...reviewDecision(),evidenceBasis:basis} });
  await run.execution.execute(run.task.id);
  expect(run.observations[0]).toMatchObject({conclusion:null});
  expect(run.counts()).toMatchObject({published:1,coded:1});
  const task = await db.one<{ status: string; review_note: string }>("SELECT status,review_note FROM tasks WHERE id=$1", [run.task.id]);
  expect(task.status).toBe("ready");
  expect(task.review_note.includes("不能證明既有測試未受影響")).toBe(basis === "commandPair");
});

it.each(["必須提供逐項報告，讓倉管核對庫存", "須提供逐項報告匯出檔", "需提供逐項報告畫面", "不需提供既有測試的逐項報告"])("業務或否定條件「%s」不會要求系統補測試報告", async acceptance => {
  const run = await autoScenario([ok,ok,ok], { additions:["src/stock.ts"], acceptance, review:{passed:true,blocker:"none",evidenceBasis:"none",findings:[],notes:[]} });
  await run.execution.execute(run.task.id);
  expect(run.counts()).toMatchObject({published:1,coded:1});
  expect((await run.reload()).status).toBe("ready");
});

it.each(["基底", "命令"])("設定指紋命中但%s不同時，先前的成功不能取代本次失敗", async change => {
  const run = await autoScenario([ok, redBaseline, redBaseline], {keepSetup:true});
  if (change === "基底") run.setSha("2222222bbbbbbbbb");
  else await db.query("UPDATE projects SET setup_plan=jsonb_set(setup_plan,'{test}',to_jsonb($1::text))", ["npm run test:all"]);
  await run.execution.execute(run.task.id);
  expect(run.counts()).toMatchObject({testCalls:3,published:0,coded:2});
  expect(run.commands.at(-1)).toBe(change === "基底" ? "npm test" : "npm run test:all");
  const failure = parseFailure((await run.reload()).last_error);
  expect(failure?.plain).not.toBe("還沒修改前，目標分支本身就建置或測試失敗");
  expect(failure?.plain).toBe("AI 修改後，測試或獨立審查仍沒有通過");
  expect(run.counts().feedback).toContain("StockTests");
});

it("審查指出缺少可信基底證據時，不發布也不花掉程式修復次數", async () => {
  const result = { exitCode: 0, stdout: "Passed!  - Failed: 0, Passed: 3, Skipped: 0, Total: 3", stderr: "" };
  const run = await autoScenario([result, result, result, result], {
    review: { passed: false, blocker: "evidence", findings: ["缺少可信基底結果，不需修改專案檔案"], notes: [] },
  });
  await run.execution.execute(run.task.id);
  expect(run.counts().testCalls).toBeGreaterThanOrEqual(3);
  expect(run.counts().published).toBe(0);
  expect(run.counts().coded).toBe(1);
  expect(run.observations).toEqual([expect.objectContaining({
    baseSha: "1111111aaaaaaaaa", baselineExitCode: 0, candidateExitCode: 0,
    candidateDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    commandDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
  })]);
  expect((await run.reload()).last_error).toContain("缺少必要的系統證據");
});

it("固定時鐘記錄安裝、修改、測試及審查的剩餘時間", async () => {
  let elapsed = 0, tracking = false;
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => start + elapsed);
  const trace: { phase:string; elapsed:number; left:number }[] = [];
  const cost: Record<string, number> = {install:90000, test:210000, code:240000, review:60000, collect:10000};
  try {
    const run = await autoScenario(Array(4).fill(ok), {keepSetup:true, dotnet:true, additions:["docs/example.md", "tests/ExampleTests.cs"],
      phaseStarted: (phase,left) => {
        if (!tracking) return;
        trace.push({phase,elapsed,left});
        elapsed += cost[phase] ?? 0;
      },
    });
    await db.query("UPDATE settings SET value=jsonb_set(value,'{task_minutes}','30')");
    tracking = true;
    await run.execution.execute(run.task.id);
    expect(run.counts()).toMatchObject({coded:1, published:1});
    expect(trace.filter(step => step.phase !== "collect").map(step => step.phase)).toEqual([
      "install","code","test","review",
    ]);
    for (const step of trace) expect(step.left).toBe(30 * 60000 - step.elapsed);
    expect(elapsed).toBeLessThan(30 * 60000);
  } finally { clock.mockRestore(); }
});

it.each([[8,9,5,22],[14,6,5,25],[0,16,0,16],[8,2,5,15]])("快取命中，修改 %i、測試 %i、審查 %i 分鐘，第一次就能發布", async (code,test,review,total) => {
  const start = Date.now();
  let elapsed = 0, tracking = false;
  const clock = vi.spyOn(Date,"now").mockImplementation(() => start + elapsed);
  try {
    const costs:Record<string,number>={code,test,review};
    const run = await autoScenario([ok,ok], {keepSetup:true, acceptance:"既有測試結果不變",review:{...reviewDecision(),evidenceBasis:"commandPair"},
      phaseStarted:(phase,left)=>{if(tracking){const cost=(costs[phase]??0)*60000; elapsed+=Math.min(cost,left);if(cost>left)throw new AppError(408,"執行超過時間限制");}}});
    await db.query("UPDATE settings SET value=jsonb_set(value,'{task_minutes}','30')");
    tracking=true;
    await run.execution.execute(run.task.id);
    expect(run.counts()).toMatchObject({coded:1,testCalls:2,published:1});
    expect(run.observations[0]).toMatchObject({baselineStatus:"not_run",baselineExitCode:null,conclusion:null});
    expect(elapsed).toBe(total*60000);
    expect(await db.query("SELECT id FROM audit WHERE task_id=$1 AND kind='auto_resume'",[run.task.id])).toHaveLength(0);
  } finally {clock.mockRestore();}
});

it("隔離環境的審查不把必須人工驗證的條件列為阻擋類型，也不要求系統重跑候選", async () => {
  const modulePath = "../worker/review-prompt.mjs";
  const { reviewSchema, reviewPrompt } = await import(modulePath);
  expect(reviewSchema.properties.blocker.enum).toEqual(["none", "change", "evidence"]);
  expect(Object.keys(reviewSchema.properties)).toEqual(["passed","blocker","evidenceBasis","findings","notes"]);
  const prompt = reviewPrompt({ open: false }, { complete: true, manifestPath: "/example/manifest.json" });
  expect(prompt).not.toContain("填 environment");
  expect(prompt).toContain("不要要求系統重跑相同候選和相同命令");
});

it.each(["外部資料庫", "IIS", "實體設備", "三十四項略過的逐項狀態"])("隔離環境無法確認%s時保留在待人工確認，不終止發布", async condition => {
  const note = `${condition}需人工核對`;
  const run = await autoScenario([ok, ok, ok], { review: { blocker: "none", passed: true, findings: [], notes: [note] } });
  await run.execution.execute(run.task.id);
  expect(run.counts()).toMatchObject({ coded: 1, published: 1 });
  const task = await db.one<{ review_note: string }>("SELECT review_note FROM tasks WHERE id=$1", [run.task.id]);
  expect(task.review_note).toContain(note);
});

it.each([
  ["environment", true, "審查沒有回傳有效判決"],
  [undefined, false, "審查結果格式不符"],
  ["none", false, "審查結果與阻擋原因不一致"],
  ["change", false, "沒有列出要修正的項目"],
] as const)("必要環境不足或互相矛盾的判決不發布（%s）", async (blocker, passed, reason) => {
  const run = await autoScenario([ok, ok, ok], { review: { blocker, passed, findings: [], notes: [] } });
  await run.execution.execute(run.task.id);
  expect(run.counts()).toMatchObject({ published: 0, coded: 1 });
  expect((await run.reload()).last_error).toContain(reason);
});

it("審查未提供通過或退回判決時，即使問題清單空白仍保留候選且不發布", async () => {
  const run = await autoScenario([ok, ok, ok], { review: { findings: [] } });
  await run.execution.execute(run.task.id);
  expect(run.counts()).toMatchObject({ published: 0, coded: 1 });
  expect((await run.reload()).last_error).toContain("審查沒有回傳有效判決");
});

it("基底驗證失敗：看板與群組列出失敗的測試名稱與錯誤訊息，不再只有統計數字", async () => {
  // 第一次是專案驗證（通過），第二次是派工的基底驗證（失敗）。
  const s = await autoScenario([
    { exitCode: 0, stdout: "", stderr: "" },
    redBaseline,
  ]);
  await s.execution.execute(s.task.id);
  const task = await s.reload();
  expect(task.status).toBe("failed");
  expect(s.counts().coded).toBe(0);
  const parsed = parseFailure(task.last_error)!;
  expect(parsed.plain).toBe("還沒修改前，目標分支本身就建置或測試失敗");
  expect(parsed.detail.split("\n").slice(0, 3)).toEqual([
    "失敗的測試（共 2 個）：",
    "1. Demo.Shop.Tests.StockTests.Reserve_ShouldLock(rush: True)：Assert.Equal() Failure: Values differ",
    "2. Demo.Shop.Tests.StockTests.Release_ShouldUnlock：System.InvalidOperationException : 找不到虛構庫存 B-002",
  ]);
  expect(parsed.detail).not.toContain("file:///");
  const group = await db.one<{ text: string }>(
    "SELECT text FROM notifications WHERE task_id=$1 AND kind='group_failed'",
    [s.task.id],
  );
  expect(group!.text).toContain(
    "Demo.Shop.Tests.StockTests.Release_ShouldUnlock",
  );
  expect(group!.text).toContain("請 AI 修好目標分支");
});

it("Node 基底失敗時，看板、群組與待核准的修復任務沿用同一份測試清單", async () => {
  const s = await autoScenario([ok, {
    exitCode: 1, stdout: "TAP version 13\nnot ok 1 - 計算示範票數\n  ---\n  error: '票數應為五張'\n  ...\n1..1", stderr: "",
  }]);
  await s.execution.execute(s.task.id);
  const detail = parseFailure((await s.reload()).last_error)!.detail;
  expect(detail.split("\n").slice(0, 2)).toEqual(["失敗的測試（共 1 個）：", "1. 計算示範票數：票數應為五張"]);
  const group = await db.one<{ text: string }>("SELECT text FROM notifications WHERE task_id=$1 AND kind='group_failed'", [s.task.id]);
  expect(group.text).toContain(detail);
  const repair = await createBaselineRepair(db, s.task.id, "示範管理者");
  expect(repair.status).toBe("awaiting_approval");
  expect(repair.summary).toContain(detail);
});

it("有上次通過的紀錄：說明上次通過的短 SHA、之後的新 commit 數與比較連結", async () => {
  const s = await autoScenario([
    { exitCode: 0, stdout: "", stderr: "" },
    redBaseline,
  ]);
  s.setSha("2222222bbbbbbbbb");
  const compared: string[] = [];
  s.github.compareCommits = async (_p, base, head) => {
    compared.push(`${base}...${head}`);
    return {
      aheadBy: 3,
      url: "https://github.com/test/repo/compare/1111111aaaaaaaaa...2222222bbbbbbbbb",
    };
  };
  await s.execution.execute(s.task.id);
  expect(compared).toEqual(["1111111aaaaaaaaa...2222222bbbbbbbbb"]);
  const detail = parseFailure((await s.reload()).last_error)!.detail;
  expect(detail.split("\n").at(-1)).toBe(
    "上次通過是 1111111，之後目標分支有 3 個新 commit：https://github.com/test/repo/compare/1111111aaaaaaaaa...2222222bbbbbbbbb",
  );
  const group = await db.one<{ text: string }>(
    "SELECT text FROM notifications WHERE task_id=$1 AND kind='group_failed'",
    [s.task.id],
  );
  expect(group!.text).toContain(
    "上次通過是 1111111，之後目標分支有 3 個新 commit",
  );
});

it("GitHub 比較失敗時仍說明上次通過的 commit 並附比較連結，只是不寫數量", async () => {
  const s = await autoScenario([
    { exitCode: 0, stdout: "", stderr: "" },
    redBaseline,
  ]);
  s.setSha("2222222bbbbbbbbb");
  s.github.compareCommits = async () => {
    throw new Error("HttpError: Not Found");
  };
  await s.execution.execute(s.task.id);
  const detail = parseFailure((await s.reload()).last_error)!.detail;
  expect(detail).toContain(
    "上次通過是 1111111，之後目標分支有新 commit：https://github.com/test/repo/compare/1111111aaaaaaaaa...2222222bbbbbbbbb",
  );
});

it("在同一個 commit 上次通過、這次失敗：提示可能是測試不穩定", async () => {
  const s = await autoScenario([
    { exitCode: 0, stdout: "", stderr: "" },
    redBaseline,
  ]);
  await s.execution.execute(s.task.id);
  expect(parseFailure((await s.reload()).last_error)!.detail).toContain(
    "上次在同一個 commit（1111111）通過",
  );
});

it("沒有上次通過的紀錄就不顯示這一段", async () => {
  const s = await autoScenario([
    { exitCode: 0, stdout: "", stderr: "" },
    redBaseline,
  ]);
  await db.query("DELETE FROM baseline_passes");
  await db.query(
    "UPDATE projects SET setup_plan=jsonb_set(setup_plan,'{branch}','\"release\"')",
  );
  s.setSha("2222222bbbbbbbbb");
  await s.execution.execute(s.task.id);
  const detail = parseFailure((await s.reload()).last_error)!.detail;
  expect(detail).toContain("失敗的測試（共 2 個）");
  expect(detail).not.toContain("上次");
});

it("派工前的基底驗證通過時記下這個 commit，之後的失敗以它為起點", async () => {
  const s = await autoScenario([]);
  s.setSha("2222222bbbbbbbbb");
  await s.execution.execute(s.task.id);
  expect((await s.reload()).status).toBe("ready");
  expect(await db.query("SELECT branch,sha FROM baseline_passes")).toEqual([
    { branch: "main", sha: "2222222bbbbbbbbb" },
  ]);
});

const ok: PhaseResult = { exitCode: 0, stdout: "", stderr: "" };
const redAfter: PhaseResult = {
  exitCode: 1,
  stdout:
    "[xUnit.net 00:00:02.10]     Demo.Shop.Tests.StockTests.Release_ShouldUnlock [FAIL]\n[xUnit.net 00:00:02.10]       仍找不到虛構庫存 B-002",
  stderr: "",
};

/** 一般任務先在紅基底失敗，再從它建立並核准修復任務；回傳修復任務。 */
async function repairFrom(s: Awaited<ReturnType<typeof autoScenario>>) {
  await s.execution.execute(s.task.id);
  expect((await s.reload()).status).toBe("failed");
  const repair = await createBaselineRepair(db, s.task.id, "小林");
  await dashboardAction(repair.id, "approve", repair.version);
  return repair;
}

it("一般任務在紅基底照舊被擋：不開發、不發布", async () => {
  const s = await autoScenario([ok, redBaseline]);
  await s.execution.execute(s.task.id);
  expect((await s.reload()).status).toBe("failed");
  expect(s.counts()).toMatchObject({ coded: 0, published: 0, testCalls: 2 });
});

it("目標分支修好後重試：改用最新的 commit 重新驗證基底，通過後照常開發與發布（#261）", async () => {
  const s = await autoScenario([ok, redBaseline]);
  await s.execution.execute(s.task.id);
  const failed = await s.reload();
  expect(failed.status).toBe("failed");
  expect(failed.last_error).toContain("目標分支本身就建置或測試失敗");
  // 修復 PR 合併後目標分支前進到新 commit，基底測試通過。
  s.setSha("3333333ccccccccc");
  await dashboardAction(s.task.id, "retry", failed.version);
  await s.execution.execute(s.task.id);
  const task = await s.reload();
  expect(task.status).toBe("ready");
  expect(task.base_sha).toBe("3333333ccccccccc");
  expect(s.counts()).toMatchObject({ coded: 1, published: 1, testCalls: 4 });
  const started = await db.query<{ detail: string }>(
    "SELECT detail FROM audit WHERE task_id=$1 AND kind='started' ORDER BY id",
    [s.task.id],
  );
  expect(started.map((a) => a.detail.slice(-8))).toEqual(["1111111a", "3333333c"]);
  expect(await db.query("SELECT branch,sha FROM baseline_passes")).toEqual([
    { branch: "main", sha: "3333333ccccccccc" },
  ]);
});

it.each(["修復", "撤回"])(
  "來源撤回與建立目標分支修復交錯，%s先開始",
  async (first) => {
    const s = await autoScenario([ok, redBaseline]);
    await s.execution.execute(s.task.id);
    const group = "discord:100";
    await db.query(
      "INSERT INTO groups(id,name,platform,enabled,reply_mode) VALUES($1,'範例頻道','discord',true,'off')",
      [group],
    );
    await db.query(
      "INSERT INTO group_projects(group_id,project_id) VALUES($1,$2)",
      [group, s.task.project_id],
    );
    await ingestDiscord(db, {
      type: "create",
      channel: "100",
      id: "101",
      name: "範例頻道",
      author: { id: "102", name: "小林" },
      botId: "103",
      images: [],
      text: "修復範例報表",
    });
    const prior = await db.one<Task>(
      "UPDATE tasks SET group_id=$2,source_ids=ARRAY['discord:101'] WHERE id=$1 RETURNING *",
      [s.task.id, group],
    );
    const app = await buildApp(db);
    try {
      const headers = await session();
      const repair = () =>
        app
          .inject({
            method: "POST",
            url: `/api/tasks/${s.task.id}/baseline-repair`,
            headers,
          })
          .then((r) => r.statusCode);
      const withdraw = () =>
        ingestDiscord(db, { type: "delete", id: "101", channel: "100" });
      const pair =
        first === "修復"
          ? ([repair, withdraw] as const)
          : ([withdraw, repair] as const);
      const results = await queuedAt(groupGate, group, pair[0], pair[1]);
      expect(results[first === "修復" ? 0 : 1]).toBe(
        first === "修復" ? 200 : 409,
      );
      expect(
        await db.one(
          "SELECT revoked,text FROM messages WHERE id='discord:101'",
        ),
      ).toEqual({ revoked: true, text: null });
      expect(
        await db.one(
          "SELECT status,version,approved_version FROM tasks WHERE id=$1",
          [prior.id],
        ),
      ).toEqual({
        status: "awaiting_approval",
        version: prior.version + 1,
        approved_version: null,
      });
      for (const table of ["notifications", "audit"])
        expect(
          await db.query(
            `SELECT id FROM ${table} WHERE task_id=$1 AND kind='unsend'`,
            [prior.id],
          ),
        ).toHaveLength(1);
      expect(
        await db.query(
          "SELECT status,approved_version FROM tasks WHERE baseline_repair",
        ),
      ).toEqual(
        first === "修復"
          ? [{ status: "awaiting_approval", approved_version: null }]
          : [],
      );
    } finally {
      await app.close();
    }
  },
);

it.each(["修復", "盤點"])(
  "建立目標分支修復與儲存庫盤點交錯，%s先開始",
  async (first) => {
    const s = await autoScenario([ok, redBaseline]);
    await s.execution.execute(s.task.id);
    const app = await buildApp(db);
    try {
      const headers = await session();
      const repair = () =>
        app
          .inject({
            method: "POST",
            url: `/api/tasks/${s.task.id}/baseline-repair`,
            headers,
          })
          .then((r) => r.statusCode);
      const inspect = () =>
        syncProjectRepos(db, { locateRepo: async () => null });
      const pair =
        first === "修復"
          ? ([repair, inspect] as const)
          : ([inspect, repair] as const);
      const result = await queuedAt(groupGate, "group-a", pair[0], pair[1]);
      expect(result[first === "修復" ? 0 : 1]).toBe(
        first === "修復" ? 200 : 409,
      );
      expect(
        await db.one(
          "SELECT enabled,validated_at,repo_missing_at IS NOT NULL AS missing FROM projects WHERE id=$1",
          [s.task.project_id],
        ),
      ).toEqual({ enabled: false, validated_at: null, missing: true });
      expect(
        await db.query(
          "SELECT status,project_id,approved_version FROM tasks WHERE baseline_repair",
        ),
      ).toEqual(
        first === "修復"
          ? [
              {
                status: "awaiting_approval",
                project_id: null,
                approved_version: null,
              },
            ]
          : [],
      );
      expect(
        await db.query("SELECT kind FROM audit WHERE kind='baseline_repair'"),
      ).toHaveLength(first === "修復" ? 1 : 0);
      expect(
        await db.query(
          "SELECT id FROM notifications WHERE kind='repo_missing'",
        ),
      ).toHaveLength(1);
    } finally {
      await app.close();
    }
  },
);

it("從基底失敗的任務建立修復任務：帶入失敗的測試，等人工核准，重複按只會有一筆", async () => {
  const s = await autoScenario([ok, redBaseline]);
  await s.execution.execute(s.task.id);
  const app = await buildApp(db);
  try {
    const headers = await session();
    const created = await withTransactionOrder(() => app.inject({
      method: "POST",
      url: `/api/tasks/${s.task.id}/baseline-repair`,
      headers,
    }), /FROM groups g .*FOR SHARE OF g/i, /FROM projects p .*FOR SHARE OF p/i, /FROM tasks WHERE id=\$1 FOR UPDATE/i);
    expect(created.statusCode).toBe(200);
    const repair = created.json() as Task;
    expect(repair).toMatchObject({
      status: "awaiting_approval",
      mode: "change",
      baseline_repair: true,
      target_branch: "main",
      approved_version: null,
      title: "修復目標分支 main",
    });
    expect(repair.summary).toContain(
      "Demo.Shop.Tests.StockTests.Release_ShouldUnlock",
    );
    expect(repair.acceptance[0]).toBe(
      "完整測試全部通過，包含修改前就失敗的測試",
    );
    const again = await app.inject({
      method: "POST",
      url: `/api/tasks/${s.task.id}/baseline-repair`,
      headers,
    });
    expect(again.json().id).toBe(repair.id);
    expect(
      await db.query(
        "SELECT kind FROM notifications WHERE task_id=$1 AND kind='approval'",
        [repair.id],
      ),
    ).toHaveLength(1);
    // 未核准前執行不會開始。
    await s.execution.execute(repair.id);
    expect(s.counts().coded).toBe(0);
  } finally {
    await app.close();
  }
});

it("不是基底驗證失敗的任務不能建立修復任務", async () => {
  const s = await autoScenario([ok, redBaseline]);
  await db.query("UPDATE tasks SET status='failed',last_error=$2 WHERE id=$1", [
    s.task.id,
    "專案問題：建置或測試失敗。\n建議：到執行紀錄查看測試輸出，修好專案的建置或測試後重試。",
  ]);
  await expect(createBaselineRepair(db, s.task.id, "小林")).rejects.toThrow(
    "只有因目標分支基底驗證失敗而停下的修改",
  );
});

it.each(modes)("修復任務可在紅基底開始，記下已知失敗清單；完整測試全過才進審查並開 PR（%s）", async basis => {
  const s = await autoScenario([ok, redBaseline, redBaseline, ok], {review:{...reviewDecision(),evidenceBasis:basis}});
  const repair = await repairFrom(s);
  await s.execution.execute(repair.id);
  const done = await s.reload(repair.id);
  expect(done.status).toBe("ready");
  expect(s.counts()).toMatchObject({ coded: 1, published: 1 });
  expect(s.observations.at(-1)).toMatchObject({baselineStatus:"failed",baselineExitCode:1,conclusion:null});
  const prompt = JSON.parse(s.counts().prompt);
  expect(prompt.baselineRepair.knownFailures).toContain(
    "Demo.Shop.Tests.StockTests.Release_ShouldUnlock",
  );
  expect(prompt.baselineRepair.rule).toContain(
    "不可刪除、略過、停用或放寬測試",
  );
  const known = await db.one<{ detail: string }>(
    "SELECT detail FROM audit WHERE task_id=$1 AND kind='baseline_known_failures'",
    [repair.id],
  );
  expect(known!.detail).toContain("已記下已知失敗清單");
});

it("修復任務結束時仍有測試失敗（包含原本就失敗的）：自動修復一次後仍失敗，不發布", async () => {
  const s = await autoScenario([
    ok,
    redBaseline,
    redBaseline,
    redAfter,
    redAfter,
  ]);
  const repair = await repairFrom(s);
  await s.execution.execute(repair.id);
  const done = await s.reload(repair.id);
  expect(done.status).toBe("failed");
  expect(parseFailure(done.last_error)!.plain).toBe(
    "AI 修改後，測試或獨立審查仍沒有通過",
  );
  expect(s.counts()).toMatchObject({ coded: 2, published: 0 });
});

it("修復任務的獨立審查照常：審查不通過就不發布", async () => {
  const s = await autoScenario([ok, redBaseline, redBaseline], {
    review: reviewDecision(["刪除了失敗的測試，不是修好"]),
  });
  const repair = await repairFrom(s);
  await s.execution.execute(repair.id);
  const done = await s.reload(repair.id);
  expect(done.status).toBe("failed");
  expect(parseFailure(done.last_error)!.plain).toBe(
    "AI 修改後，測試或獨立審查仍沒有通過",
  );
  expect(s.counts()).toMatchObject({ coded: 2, published: 0 });
});

it("修復任務改到敏感路徑照常要人工核准", async () => {
  const s = await autoScenario([ok, redBaseline, redBaseline], {
    path: "server/auth.ts",
  });
  const repair = await repairFrom(s);
  await s.execution.execute(repair.id);
  const t = await s.reload(repair.id);
  expect(t.status).toBe("awaiting_approval");
  expect(t.pending_paths).toEqual(["server/auth.ts"]);
  expect(s.counts().published).toBe(0);
});

it("修復任務照常受每日執行次數限制", async () => {
  const s = await autoScenario([ok, redBaseline, redBaseline]);
  const repair = await repairFrom(s);
  await db.query(
    "UPDATE settings SET value=jsonb_set(value,'{daily_runs}',to_jsonb((SELECT count(*) FROM runs)::int))",
  );
  await s.execution.execute(repair.id);
  expect((await s.reload(repair.id)).status).toBe("budget_wait");
  expect(s.counts().coded).toBe(0);
});

// 虛構帳密，只用英數字。
const leakedPass = "demoPass123";
const leakyBaseline: PhaseResult = {
  exitCode: 1,
  stdout: [
    "[xUnit.net 00:00:02.10]     Demo.Shop.Tests.OrderTests.Save_ShouldPersist [FAIL]",
    `[xUnit.net 00:00:02.10]       Npgsql.NpgsqlException : 無法連線 Host=db.demo.test;Database=demo_shop;Username=demoUser;Password=${leakedPass}`,
    "[xUnit.net 00:00:02.10]       Stack Trace:",
    "Failed!  - Failed:     1, Passed:    40, Skipped:     0, Total:    41",
  ].join("\n"),
  stderr: `Error: connect ECONNREFUSED postgres://demoUser:${leakedPass}@db.demo.test:5432/demo_shop`,
};

/** 看板、群組通知、執行紀錄、稽核與執行結果裡都不能出現密碼。 */
async function expectNoLeak(taskId: string) {
  const app = await buildApp(db);
  try {
    const headers = await session();
    const detail = await app.inject({ url: `/api/tasks/${taskId}`, headers });
    expect(detail.statusCode).toBe(200);
    expect(detail.body).not.toContain(leakedPass);
    const list = await app.inject({ url: "/api/tasks", headers });
    expect(list.body).not.toContain(leakedPass);
  } finally {
    await app.close();
  }
  const rows = await db.query<{ text: string }>(
    `SELECT text FROM notifications
     UNION ALL SELECT detail FROM audit
     UNION ALL SELECT detail FROM run_events
     UNION ALL SELECT result::text FROM runs
     UNION ALL SELECT concat_ws(' ',last_error,summary,review_note,answer) FROM tasks`,
  );
  expect(rows.length).toBeGreaterThan(0);
  for (const r of rows) expect(r.text ?? "").not.toContain(leakedPass);
}

it("測試失敗訊息含連線字串：看板、群組、執行紀錄、稽核、修復任務需求與提示都不含密碼，主機與資料庫仍看得到", async () => {
  const s = await autoScenario([ok, leakyBaseline, leakyBaseline, ok]);
  await s.execution.execute(s.task.id);
  const task = await s.reload();
  expect(task.status).toBe("failed");
  const detail = parseFailure(task.last_error)!.detail;
  expect(detail).toContain("Demo.Shop.Tests.OrderTests.Save_ShouldPersist");
  expect(detail).toContain("Host=db.demo.test;Database=demo_shop");
  const group = await db.one<{ text: string }>(
    "SELECT text FROM notifications WHERE task_id=$1 AND kind='group_failed'",
    [s.task.id],
  );
  expect(group!.text).toContain("db.demo.test");
  await expectNoLeak(s.task.id);

  const repair = await createBaselineRepair(db, s.task.id, "小林");
  expect(repair.summary).toContain("Host=db.demo.test;Database=demo_shop");
  expect(repair.summary).not.toContain(leakedPass);
  await dashboardAction(repair.id, "approve", repair.version);
  await s.execution.execute(repair.id);
  expect(s.counts().coded).toBe(1);
  expect(s.counts().prompt).not.toContain(leakedPass);
  await expectNoLeak(repair.id);
});

it("舊版保存、未遮蔽的基底失敗說明，建立修復任務時一樣遮蔽", async () => {
  const s = await autoScenario([ok, redBaseline]);
  await s.execution.execute(s.task.id);
  const raw = (await s.reload()).last_error!.replace(
    "Demo.Shop.Tests.StockTests.Release_ShouldUnlock",
    `Demo.Shop.Tests.StockTests.Release_ShouldUnlock postgres://demoUser:${leakedPass}@db.demo.test/demo_shop`,
  );
  await db.query("UPDATE tasks SET last_error=$2 WHERE id=$1", [s.task.id, raw]);
  const repair = await createBaselineRepair(db, s.task.id, "小林");
  expect(repair.summary).toContain("postgres://demoUser:[已遮蔽]@db.demo.test/demo_shop");
  expect(repair.summary).not.toContain(leakedPass);
});

it("獨立審查意見引述連線字串：修復提示、候選的審查意見、稽核與失敗說明都不含密碼", async () => {
  const s = await autoScenario([], {
    review: {
      ...reviewDecision(["測試設定含有不應出現的憑證"]),
      findings: [`測試設定寫死了 postgres://demoUser:${leakedPass}@db.demo.test/demo_shop`],
    },
  });
  await s.execution.execute(s.task.id);
  expect((await s.reload()).status).toBe("failed");
  expect(s.counts().coded).toBe(2);
  expect(s.counts().feedback).toContain("postgres://demoUser:[已遮蔽]@db.demo.test/demo_shop");
  expect(s.counts().feedback).not.toContain(leakedPass);
  expect(s.counts().prompt).not.toContain(leakedPass);
  await expectNoLeak(s.task.id);
});

it("修復等待父任務時，專案允許外鍵讀取並阻擋設定變更", async () => {
  const s = await autoScenario([ok, redBaseline]);
  await s.execution.execute(s.task.id);
  await queuedOperations(
    "SELECT id FROM tasks WHERE id=$1 FOR UPDATE",
    s.task.id,
    [() => createBaselineRepair(db, s.task.id, "示範管理者")],
    async () => {
      expect(
        await db.query(
          "SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE SKIP LOCKED",
          [s.task.project_id],
        ),
      ).toEqual([]);
      expect(
        await db.query(
          "SELECT id FROM projects WHERE id=$1 FOR KEY SHARE SKIP LOCKED",
          [s.task.project_id],
        ),
      ).toHaveLength(1);
    },
  );
  expect(
    await db.query(
      "SELECT id FROM tasks WHERE baseline_repair AND project_id=$1 AND status='awaiting_approval'",
      [s.task.project_id],
    ),
  ).toHaveLength(1);
});
