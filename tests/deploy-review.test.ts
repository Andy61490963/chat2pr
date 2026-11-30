import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildApp } from "../server/app.js";
import { Database } from "../server/db.js";

vi.mock("../server/config.js", async (original) => ({
  ...await original<typeof import("../server/config.js")>(),
  secrets: () => ({ runnerSecret: "sampleRunner123" }),
}));

const revision = "a".repeat(40);
const db = new Database("postgres://invalid.invalid/agentflow_298_test");
let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  vi.stubEnv("APP_REVISION", revision);
  vi.spyOn(db, "query").mockResolvedValue([]);
  app = await buildApp(db);
});
afterAll(async () => {
  await app.close();
  await db.close();
  vi.unstubAllEnvs();
});

it("公開健康檢查即使由本機通道轉送也不揭露版本", async () => {
  const result = await app.inject({ url: "/health", remoteAddress: "127.0.0.1" });
  expect(result.statusCode).toBe(200);
  expect(result.json()).toEqual({ ok: true });
});

it("本機也須出示正確執行器金鑰才能讀取部署版本", async () => {
  for (const key of ["", "wrongRunner123", "sampleRunner123"]) {
    const result = await app.inject({ url: "/internal/deploy/revision", remoteAddress: "127.0.0.1",
      headers: { "x-runner-key": key, "x-forwarded-for": "127.0.0.1" } });
    if (key === "sampleRunner123") {
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual({ ok: true, revision });
      expect(result.headers["cache-control"]).toBe("no-store");
    } else {
      expect(result.statusCode).toBe(401);
      expect(result.body).not.toContain(revision);
    }
  }
});

it.each(["Dockerfile", "infra/check/Dockerfile", "scripts/deploy.mjs"])("%s 安裝套件時保留有限次網路重試，建置映像另掛載快取", (file) => {
  const source = readFileSync(file, "utf8");
  const install = source.split("\n").find(line => line.includes("npm ci") || line.includes('run("npm", ["ci"')) ?? "";
  if (file.endsWith("Dockerfile")) expect(install).toMatch(/RUN --mount=type=cache,target=\/root\/\.npm\s+npm ci/);
  for (const option of ["--fetch-retries=4", "--fetch-retry-maxtimeout=120000", "--fetch-timeout=600000"])
    expect(install).toContain(option);
});
