import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { testUrl } from "./helpers.js";

// 僅在這張分支的推送驗證進行。PR 驗證和本機均不派送。
const active = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted" &&
  process.env.GITHUB_REPOSITORY === "Andy61490963/chat2pr" && process.env.GITHUB_EVENT_NAME === "push" &&
  process.env.GITHUB_REF === "refs/heads/stability-1" && process.platform === "linux";
const cases = [
  ["強制基底","server/execution.ts","if (setup && !setup.cached && task.mode","if (setup && task.mode","baseline-repair","快取命中，修改 8、測試 9"],
  ["未執行基底誤標通過","server/execution.ts","baselineExitCode === null ? \"not_run\"","baselineExitCode === null ? \"passed\"","baseline-repair","快取命中，修改 8、測試 9"],
  ["刪除基底提示","worker/review-prompt.mjs","candidateReplay 只能","複驗可以","worker-rev","第一次與補測後"],
  ["遺失首次意見","server/execution.ts","priorReview:items","priorReview:undefined","baseline-repair","補測重審逐項核對第一次意見：已排除"],
  ["重審允許漏項","server/pr-body.ts","if (result.checks.length!==items.length || items.some(item=>!byId.has(item.id))) return null;","if (false) return null;","baseline-repair","補測重審逐項核對第一次意見：漏項"],
  ["未確認仍發布","server/pr-body.ts","(unknown && (result.passed || result.blocker===\"none\"))","false","baseline-repair","補測重審逐項核對第一次意見：未確認"],
  ["缺陷仍存在也發布","server/pr-body.ts","const changes = items.filter(item=>byId.get(item.id)?.status===\"change\");","const changes = items.filter(()=>false);","baseline-repair","補測重審逐項核對第一次意見：判決矛盾"],
  ["意見未遮蔽","server/execution.ts","result.notes,value=>redact(scrub(value))","result.notes,value=>value","baseline-repair","補測重審逐項核對第一次意見：已排除"],
  ["錯誤按鈕","shared/failure-text.ts","if (parsed.plain === reviewAmendPlain) return {kind:\"amend\", reviewEvidence:true};","if (parsed.plain === reviewAmendPlain) return {kind:\"retry\"};","baseline-repair","證據原因在備註"],
  ["錯誤階段","server/execution.ts","if (cause instanceof ReviewBlocked) currentPhase=cause.phase;","if (cause instanceof ReviewBlocked) currentPhase=\"collect\";","baseline-repair","證據原因在備註"],
  ["所有階段一秒門檻","server/execution.ts","if (beforeDispatch && remainingMs < 1000)","if (remainingMs < 1000)","baseline-repair","修改後剩半秒，收集耗時 300"],
  ["漏掉命令","server/execution.ts","[legacyKey,testCommand,project.config_version]","[legacyKey,project.config_version]","baseline-repair","升級或重啟後依候選、命令與設定辨認補測：命令已改"],
  ["漏掉設定","server/execution.ts","[legacyKey,testCommand,project.config_version]","[legacyKey,testCommand]","baseline-repair","升級或重啟後依候選、命令與設定辨認補測：設定已改"],
  ["略過混版保護","worker/run.mjs","if (job.review && job.reviewProtocol !== \"review-checks-v1\")","if (false)","worker-rev","舊服務或退版"],
  ["系統限制歸審查者","server/pr-body.ts","\"## 系統觀測限制\"","\"## 待人工確認\"","baseline-repair","只有候選成功的結論"],
  ["02","server/execution.ts","if (replay.exitCode !== 0 || replay.imageId !== test.imageId)","if (replay.imageId !== test.imageId)","baseline-repair","補測命令失敗"],
  ["03","server/execution.ts","if (replay.exitCode !== 0 || replay.imageId !== test.imageId)","if (replay.exitCode !== 0)","baseline-repair","補測映像不同"],
  ["04","server/execution.ts","assertTestsFound(setup?.plan, replay.stdout + replay.stderr);","void replay.stdout;","baseline-repair","補測找不到測試"],
  ["12","server/test-comparison.ts","baselineExit !== 0 ||","false ||","candidate-comparison","工作區新增"],
  ["15","server/test-comparison.ts","entry.after?.mode === \"100644\" &&\n      file.mode === \"100644\" &&","true &&","candidate-comparison","工作區新增"],
  ["16","server/test-comparison.ts","manifest.length !== files.length ||","false ||","candidate-comparison","工作區新增"],
  ["17","server/execution.ts","result.evidenceBasis === \"selectionReviewed\" && reviewInput.job.testObservation?.conclusion","result.evidenceBasis === \"selectionReviewed\"","baseline-repair","只有候選成功的結論"],
  ["22","server/execution.ts","const kept = timedOut && !(cause instanceof ReviewBlocked) ? pending : undefined;","const kept = timedOut ? pending : undefined;","baseline-repair","證據原因在備註"],
  ["舊映像回執","server/execution.ts","if (protocol !== reviewProtocol)","if (false)","worker-rev","部署期間服務以工作程式"],
  ["等價10","server/execution.ts","if (deadline - Date.now() < 1000) throw new AppError(408, `任務超過 ${s.task_minutes} 分鐘限制`);","void deadline;","baseline-repair","核對候選後不足一秒|補證登記提交"],
  ["等價23","server/execution.ts","cause instanceof ReviewBlocked ? undefined : taskRetryDelays","taskRetryDelays","baseline-repair","證據原因在備註|補測重審逐項核對第一次意見：補測後重複要求"],
] as const;

const failureText: Record<string,string> = {
  "強制基底": "testCalls: 3",
  "未執行基底誤標通過": "baselineStatus: 'not_run'",
  "刪除基底提示": "candidateReplay 只能",
  "遺失首次意見": "expected undefined to match object",
  "重審允許漏項": "published: +0",
  "未確認仍發布": "published: +0",
  "缺陷仍存在也發布": "published: +0",
  "意見未遮蔽": "not to contain",
  "錯誤按鈕": "kind: 'retry'",
  "錯誤階段": "收集差異階段",
  "所有階段一秒門檻": "expected 'failed' to be 'queued'",
  "漏掉命令": "testCalls: 2",
  "漏掉設定": "testCalls: 2",
  "略過混版保護": "promise resolved",
  "系統限制歸審查者": "系統觀測限制",
  "02": "published: +0",
  "03": "published: +0",
  "04": "published: +0",
  "12": "to be null",
  "15": "to be null",
  "16": "to be null",
  "17": "not to contain '沒有觀察到既有測試由通過變成失敗'",
  "22": "expected 'queued' to be 'failed'",
  "舊映像回執": "promise resolved",
  "等價10": "",
  "等價23": "",
};

interface CaseResult {
  fullName: string;
  status: string;
  failureMessages: string[];
}

describe.skipIf(!active)("隔離執行器逐項改壞並還原，僅供本次審查", () => {
  let directory: string;
  let database: string;
  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "review-327-"));
    const url = new URL(testUrl);
    if (!["localhost","127.0.0.1"].includes(url.hostname) || url.port !== "5439")
      throw new Error("測試服務不在隔離執行器的本機測試埠");
    url.pathname = "/postgres";
    const admin = new pg.Client({ connectionString: url.href });
    await admin.connect();
    try {
      await admin.query("CREATE DATABASE agentflow_e_test");
    } finally {
      await admin.end();
    }
    url.pathname = "/agentflow_e_test";
    database = url.href;
  });

  for (const [name, file, original, mutated, suite, filter] of cases) {
    it(`套用並還原改壞：${name}`, () => {
      const saved = readFileSync(file);
      const source = saved.toString("utf8");
      expect(source.split(original).length, "應只有一個改壞位置").toBe(2);
      const changed = source.replace(original, () => mutated);
      expect(changed).not.toBe(source);
      const report = join(directory, name + ".json");
      writeFileSync(file, changed);
      try {
        expect(readFileSync(file,"utf8")).toBe(changed);
        const run = spawnSync(process.execPath,[
          "node_modules/vitest/vitest.mjs","run",`tests/${suite}.test.ts`,"-t",filter,
          "--reporter=json","--outputFile",report,
        ], { encoding:"utf8", maxBuffer:8000000, env:{...process.env, TEST_DATABASE_URL:database, TEST_SCRATCH_DIR:directory} });
        if (run.error) throw run.error;
        const result = JSON.parse(readFileSync(report,"utf8"));
        const executed: CaseResult[] = result.testResults.flatMap((item:{assertionResults:CaseResult[]})=>item.assertionResults)
          .filter((item:CaseResult)=>["passed","failed"].includes(item.status));
        expect(executed.length, "必須真的執行指定測試").toBeGreaterThan(0);
        expect(executed.every(item=>new RegExp(filter).test(item.fullName))).toBe(true);
        const failures = executed.filter(item=>item.status === "failed");
        const evidence = failures.map(item => {
          const message = item.failureMessages.join("\n").replace(/\x1b\[[0-9;]*m/g,"")
            .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi,"（已遮蔽）").replaceAll("ExamplePassword","（已遮蔽）");
          const lines = message.split("\n");
          return {案例:item.fullName,斷言:lines[0].slice(0,280),位置:lines.find(line=>line.includes("/tests/"+suite+".test.ts:"))?.trim()};
        });
        console.log("改壞實測 " + JSON.stringify({項目:name,已跑:executed.length,失敗:failures.length,證據:evidence}));
        if (name.startsWith("等價")) {
          expect(run.status).toBe(0);
          expect(failures).toHaveLength(0);
        } else {
          expect(run.status).toBe(1);
          expect(failures.length).toBeGreaterThan(0);
          expect(evidence.every(item=>item.斷言.includes(failureText[name])), "須命中本項預期的行為斷言").toBe(true);
        }
      } finally {
        expect(readFileSync(file,"utf8")).toBe(changed);
        writeFileSync(file,saved);
        expect(readFileSync(file).equals(saved)).toBe(true);
        console.log("改壞已還原 " + name);
      }
    });
  }
});
