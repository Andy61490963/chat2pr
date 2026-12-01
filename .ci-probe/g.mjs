import { spawnSync, execSync } from "node:child_process";
export function acquire() {}
export function mustBeClean(tag) {
  const s = execSync("git status --porcelain --untracked-files=no -- server shared scripts tests", { encoding: "utf8" }).trim();
  if (s) throw new Error("NOT CLEAN (" + tag + "): " + s);
}
export function vitest(args) {
  const p = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", ...args], { encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, NO_COLOR: "1" } });
  return (p.stdout + p.stderr).replace(/\x1b\[[0-9;]*m/g, "");
}
