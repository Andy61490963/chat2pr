// node .ci-probe/probe2.mjs <版本或修改> <集合>；測試基底固定 8f84b38，server/ 另行切換或修改，結束後還原。
import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { apply, edits } from "./edits.mjs";
const head = "8f84b38", [variant, set] = process.argv.slice(2);
const R2 = [["r2", "unsent-images", "PROBE V", 2], ["r2", "unsent-images", "PROBE X", 2]], Q = [["q2", "execution", "PROBE Q", 13]];
const suites = {
  extra: [...R2, ...Q],
  fix: [["r", "unsent-images", "PROBE R", 5], ["r", "unsent-images", "PROBE T", 4], ...R2, ...Q],
  locks: [["k", "unsent-images", "PROBE", 17], ["s", "unsent-images", "PROBE S", 22], ["c", "unsent-images", "PROBE C", 11], ["efg", "unsent-images", "PROBE [EFG]", 16]],
  x: [["r2", "unsent-images", "PROBE X", 2]],
  requeue: [["q2", "execution", "PROBE Q[34] ", 2]],
  reason: [["q2", "execution", "PROBE Q9 ", 1]],
  full: [["repo-missing", 56], ["unsent-images", 266], ["validation-queue", 8], ["validation-queue-pgboss", 22], ["execution", 197], ["retrieval", 21]],
}[set];
if (!suites || !(variant in edits || ["bc25c51", head].includes(variant))) throw Error("參數不符");
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const same = (ref, ...p) => spawnSync("git", ["diff", "--quiet", ref, "--", ...p]).status === 0;
const say = (s) => console.log("## " + s);
if (!same(head, "server", "shared", "src", "tests")) throw Error("分支內容和 " + head + " 不同");
const target = "tests/zz-probe-329c.test.ts";
const vitest = (file, filter) => {
  const p = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", file, ...(filter ? ["-t", filter] : []), "--reporter=verbose"],
    { encoding: "utf8", maxBuffer: 1 << 28, timeout: 12 * 60_000, env: { ...process.env, NO_COLOR: "1" } });
  return ((p.stdout ?? "") + (p.stderr ?? "")).replace(/\x1b\[[0-9;]*m/g, "");
};
const count = (out) => {
  const summary = /^\s*Tests\s+(.*)$/m.exec(out)?.[1] ?? "沒有結果 " + out.slice(-600);
  return { summary, passed: Number(/(\d+) passed/.exec(summary)?.[1] ?? 0), failed: Number(/(\d+) failed/.exec(summary)?.[1] ?? 0) };
};
let bad = 0;
try {
  if (variant === "bc25c51") {
    git("checkout", "-q", variant, "--", "server"); git("reset", "-q", "--", "server");
    if (!same(variant, "server")) throw Error("server 沒有切換");
  } else if (variant in edits) {
    apply(variant);
    if (same(head, "server")) throw Error("修改沒有套用");
  }
  say(`${variant} ${set}，和 ${head} 的差異：${git("diff", "--shortstat", head, "--", "server") || "無"}`);
  if (set === "full") {
    const tsc = spawnSync("npx", ["tsc", "--noEmit", "-p", "."], { encoding: "utf8" });
    say(`型別檢查結束碼 ${tsc.status} ${(tsc.stdout ?? "").slice(0, 600)}`);
    if (tsc.status !== 0) bad++;
    for (const [file, expected] of suites) {
      const out = vitest(`tests/${file}.test.ts`), r = count(out);
      const ok = r.passed === expected && r.failed === 0;
      if (!ok) bad++;
      say(`[${variant}] 完整 ${file}：${r.summary}；預期 ${expected}，${ok ? "符合" : "不符"}`);
      for (const l of new Set(out.split("\n").filter((x) => /^\s+(×|→) /.test(x)))) say("  失敗 " + l.trim().slice(0, 300));
    }
  } else for (const [name, base, filter, expected] of suites) {
    fs.writeFileSync(target, fs.readFileSync(`tests/${base}.test.ts`, "utf8") + "\n" + fs.readFileSync(`.ci-probe/probes/${name}.txt`, "utf8"));
    const out = vitest(target, filter), r = count(out);
    const lines = out.split("\n").filter((l) => l.startsWith("PROBE"));
    const valid = r.passed === expected && r.failed === 0 && lines.length >= expected;
    if (!valid) bad++;
    say(`[${variant}] ${name} -t ${filter}：${r.summary}；預期 ${expected}，輸出 ${lines.length} 行，${valid ? "有效" : "無效"}`);
    for (const l of lines) {
      const i = l.indexOf('{"results"');
      let o = null;
      if (i >= 0) try { o = JSON.parse(l.slice(i)); } catch { /* 照原文印出 */ }
      if (!o) { say("  " + l.slice(0, 1500)); continue; }
      say("  " + l.slice(0, i) + "=> " + o.results.join(" | "));
      for (const e of o.errs) say(`      錯誤 ${e.pid} ${e.code} ${e.where.replace(/\s+/g, " ").slice(0, 180)} ／ ${e.detail.replace(/\n/g, " ／ ").slice(0, 300)}`);
      say("      等待 " + o.waits.map((w) => typeof w === "string" ? w : w.map((x) => `${x.pid}<-${x.by.join(",")} ${x.q.slice(0, 60)}`).join(" ; ")).join(" ; ").slice(0, 700));
    }
    for (const l of new Set(out.split("\n").filter((x) => /^\s+(×|→) /.test(x)))) say("  失敗 " + l.trim().slice(0, 300));
    fs.rmSync(target, { force: true });
  }
} finally {
  fs.rmSync(target, { force: true });
  git("checkout", "-q", "HEAD", "--", "server");
}
const dirty = git("status", "--porcelain", "--untracked-files=no");
if (dirty) throw Error("沒有還原 " + dirty);
say(`集合結束 ${variant} ${set}，無效或不符 ${bad}`);
if (bad) process.exitCode = 1;
