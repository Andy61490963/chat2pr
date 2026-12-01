import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import type Docker from "dockerode";
import { Containers, WORKER_REV, readOnlyWorkspace, containerPolicy } from "../server/containers.js";

function withLabels(labels: Record<string, string>) {
  const c = new Containers("verify-worker-rev");
  vi.spyOn(c.docker, "getImage").mockReturnValue({
    inspect: async () => ({ Id: "sha256:fake", Config: { Labels: labels } }),
  } as unknown as Docker.Image);
  return c;
}

it("工作映像版本過舊或未標示時拒絕，避免專案默默使用舊的工作程式", async () => {
  await expect(
    withLabels({ "io.agentflow.worker": "v1" }).ready("old:image"),
  ).rejects.toThrow("版本過舊");
  await expect(
    withLabels({
      "io.agentflow.worker": "v1",
      "io.agentflow.worker-rev": "2026-11-01",
    }).ready("old:image"),
  ).rejects.toThrow("需要 " + WORKER_REV);
  await expect(
    withLabels({
      "io.agentflow.worker": "v1",
      "io.agentflow.worker-rev": WORKER_REV,
    }).ready("new:image"),
  ).resolves.toBe("sha256:fake");
});

it("判讀工作只有自己的期限訊號觸發後才回報逾時", async () => {
  // @ts-expect-error 工作容器以原生 ESM 執行。
  const { observeTriageTurn } = await import("../worker/observe.mjs");
  const abort = new AbortController();
  const failure = new Error("SyntheticFailure312");
  const thread = { runStreamed: async () => { throw failure; } };
  await expect(observeTriageTurn(thread, "", { signal: abort.signal })).rejects.toBe(failure);
  abort.abort(new DOMException("測試期限", "TimeoutError"));
  await expect(observeTriageTurn(thread, "", { signal: abort.signal })).resolves.toEqual({ timedOut: true });
});

it.each([
  ["判讀開啟", "triage", true, 124], ["舊版判讀", "triage", undefined, 1],
  ["判讀關閉", "triage", false, 1], ["開發誤帶旗標", "code", true, 1],
] as const)("%s 時工作入口依種類與診斷旗標決定逾時輸出", (_name, kind, diagnoseTriage, exitCode) => {
  // 以實際工作入口讀取標準輸入。模型替身只等待期限，檔案系統的建目錄操作留在記憶體。
  const bootstrap = `
    import { registerHooks, syncBuiltinESMExports } from "node:module";
    import fs from "node:fs/promises";
    fs.mkdir = async () => {};
    syncBuiltinESMExports();
    const sdk = "export class Codex { startThread() { return { async runStreamed(_, {signal}) {" +
      "await new Promise(r => setTimeout(r, 30)); signal.throwIfAborted(); } }; } }";
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === "@openai/codex-sdk") return { url: "data:text/javascript," + encodeURIComponent(sdk), shortCircuit: true };
      return next(specifier, context);
    } });
    await import("./worker/run.mjs");
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", bootstrap], {
    input: JSON.stringify({ kind, diagnoseTriage, prompt: "虛構工作", timeoutMs: 1, token: "SyntheticWorker312", proxyUrl: "http://example.invalid" }) + "\n",
    encoding: "utf8", timeout: 5000,
  });
  expect(result.status).toBe(exitCode);
  expect(result.stdout).toBe(exitCode === 124 ? '{"timedOut":true}' : "");
  if (exitCode === 1) expect(result.stderr).toContain("TimeoutError");
});

it("工作映像不存在或過舊時保留固定原因", async () => {
  const c = withLabels({ "io.agentflow.worker": "v1" });
  await expect(c.ready("old:image")).rejects.toMatchObject({ imageFailure: "worker_image_invalid", statusCode: 400 });
  vi.spyOn(c.docker, "getImage").mockReturnValue({ inspect: async () => {
    throw Object.assign(new Error("SyntheticError312"), { statusCode: 404 });
  } } as unknown as Docker.Image);
  await expect(c.ready("example:image")).rejects.toMatchObject({ imageFailure: "worker_image_missing", statusCode: 404 });
});

it("Dockerfile 的版本標記與執行器要求一致", () => {
  const dockerfile = readFileSync("worker/Dockerfile", "utf8");
  expect(dockerfile).toContain(`io.agentflow.worker-rev="${WORKER_REV}"`);
});

it("worker/ 的內容變了就必須升 WORKER_REV（指紋與版本號一致）", async () => {
  const { workerFingerprint, recordedFingerprint } = await import("../scripts/worker-fingerprint.mjs");
  const recorded = recordedFingerprint();
  expect(
    recorded.sha,
    "worker/ 有變更：請在 server/containers.ts 與 worker/Dockerfile 升 WORKER_REV，再執行 npm run worker:fingerprint",
  ).toBe(workerFingerprint());
  expect(recorded.rev, "worker/fingerprint.json 的版本號與 WORKER_REV 不一致").toBe(WORKER_REV);
});

it("規劃程式碼與審查都掛載唯讀工作區，一般開發照常可寫",()=>{
  const mounts=(phase:string,job:Record<string,unknown>)=>containerPolicy("fixture","none",readOnlyWorkspace(phase,job)).Binds;
  expect(mounts("code",{query:true,specPlan:true})).toContain("fixture:/workspace:ro");
  expect(mounts("review",{})).toContain("fixture:/workspace:ro");
  expect(mounts("code",{})).toContain("fixture:/workspace");
});
