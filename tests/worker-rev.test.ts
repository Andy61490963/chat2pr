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
