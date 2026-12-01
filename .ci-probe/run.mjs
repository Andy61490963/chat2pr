// node .ci-probe/run.mjs <HEAD|提交> <集合>：測試固定用本分支，只替換 server/，結束後還原並核對。
import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
const [ref, set] = process.argv.slice(2);
const sets = JSON.parse(fs.readFileSync(".ci-probe/sets.json", "utf8"));
if (!sets[set]) throw Error("參數不符");
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const say = (s) => console.log("## " + s);
let failed = 0;
try {
  if (ref !== "HEAD") {
    fs.rmSync("server", { recursive: true });
    git("checkout", "-q", ref, "--", "server");
    git("reset", "-q", "--", "server");
    if (spawnSync("git", ["diff", "--quiet", ref, "--", "server"]).status !== 0) throw Error("server 沒有切換");
  }
  say(`server=${ref} 集合=${set} 差異=${git("diff", "--shortstat", "HEAD", "--", "server") || "無"}`);
  if (set === "full") {
    const tsc = spawnSync("npx", ["tsc", "--noEmit"], { encoding: "utf8" });
    say(`型別檢查結束碼 ${tsc.status}`);
    console.log(tsc.stdout);
    if (tsc.status !== 0) failed++;
  }
  for (const [file, filter] of sets[set]) {
    const p = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", `tests/${file}.test.ts`, ...(filter ? ["-t", filter] : []), "--reporter=verbose"],
      { encoding: "utf8", maxBuffer: 1 << 28, timeout: 14 * 60_000, env: { ...process.env, NO_COLOR: "1" } });
    const out = ((p.stdout ?? "") + (p.stderr ?? "")).replace(/\x1b\[[0-9;]*m/g, "");
    say(`${file} ${filter ?? "全部"} 結束碼=${p.status}`);
    console.log(out.split("\n").filter((l) => !/^\s+↓ /.test(l)).join("\n").slice(-60000));
    if (p.status !== 0) failed++;
  }
} finally {
  fs.rmSync("server", { recursive: true, force: true });
  git("checkout", "-q", "HEAD", "--", "server");
}
const dirty = git("status", "--porcelain", "--untracked-files=no");
if (dirty) throw Error("沒有還原 " + dirty);
say(`集合結束，已還原，失敗的檔案數 ${failed}`);
