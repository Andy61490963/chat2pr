import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import type Docker from "dockerode";
import { Containers, WORKER_REV } from "../server/containers.js";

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
