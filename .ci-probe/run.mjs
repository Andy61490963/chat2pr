// node .ci-probe/run.mjs compare <e3339ca|7086bbb>；node .ci-probe/run.mjs mutants <0|1>
import fs from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { apply, mutants } from "./edits.mjs";

const head = "7086bbb";
const [mode, arg] = process.argv.slice(2);
const code = ["server", "shared", "worker"];
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const same = (ref, ...paths) => spawnSync("git", ["diff", "--quiet", ref, "--", ...paths]).status === 0;
const say = (text) => console.log("## " + text);
if (!same(head, ...code, "src", "tests")) throw Error("分支內容和 " + head + " 不同");

const target = "tests/zz-probe-327c.test.ts";
const probeText = fs.readFileSync(".ci-probe/probe.txt", "utf8");
function vitest(file, filter) {
  if (file === "probe") fs.writeFileSync(target, probeText);
  const p = spawnSync(
    process.execPath,
    ["node_modules/vitest/vitest.mjs", "run", file === "probe" ? target : file, ...(filter ? ["-t", filter] : []), "--reporter=verbose"],
    { encoding: "utf8", maxBuffer: 1 << 28, timeout: 15 * 60_000, env: { ...process.env, NO_COLOR: "1" } },
  );
  if (file === "probe") fs.rmSync(target, { force: true });
  const out = ((p.stdout ?? "") + (p.stderr ?? "")).replace(/\x1b\[[0-9;]*m/g, "");
  const summary = /^\s*Tests\s+(.*)$/m.exec(out)?.[1] ?? "沒有結果 " + out.slice(-800);
  const number = (word) => Number(new RegExp(`(\\d+) ${word}`).exec(summary)?.[1] ?? 0);
  return { out, summary, passed: number("passed"), failed: number("failed") };
}
const reasons = (out) => [...new Set(out.split("\n").filter((l) => /^\s*(→ |AssertionError|Error:|TypeError)/.test(l)).map((l) => l.trim().slice(0, 220)))];
let bad = 0;
const check = (ok, text) => {
  if (!ok) bad++;
  say(`${ok ? "符合" : "不符"}｜${text}`);
};

if (mode === "compare") {
  if (!["e3339ca", head].includes(arg)) throw Error("版本不符");
  const baseTest = "tests/zz-base-327c.test.ts";
  try {
    if (arg !== head) {
      git("restore", "--source", arg, "--staged", "--worktree", "--", ...code);
      if (!same(arg, ...code) || same(head, "server/pr-body.ts")) throw Error("沒有切換到 " + arg);
    }
    say(`${arg}：和 ${head} 的差異 ${git("diff", "--shortstat", head, "--", ...code) || "無"}`);
    for (const [group, expected] of [["T", 120], ["N", 14], ["R", 6], ["K", 3], ["I", 4], ["V", 5], ["X", 1]]) {
      const r = vitest("probe", `PROBE ${group} `);
      const lines = r.out.split("\n").filter((l) => l.startsWith(`PROBE|${group}|`));
      check(r.passed === expected && r.failed === 0 && lines.length === expected,
        `[${arg}] ${group}：${r.summary}；預期 ${expected}，輸出 ${lines.length} 行`);
      for (const line of lines) say("  " + line);
      for (const reason of r.failed ? reasons(r.out) : []) say("  失敗 " + reason);
    }
    const interruption = vitest("tests/review-interruption.test.ts");
    check(interruption.passed === 16 && interruption.failed === 0, `[${arg}] review-interruption：${interruption.summary}；預期 16`);
    for (const reason of interruption.failed ? reasons(interruption.out) : []) say("  失敗 " + reason);
    // main 沒有系統觀測欄位，所以只移除這三個檢查；次數與固定時鐘的檢查都保留。
    const source = fs.readFileSync("tests/baseline-repair.test.ts", "utf8").replace(/\r\n/g, "\n");
    const observed = /^ *expect\(run\.observations\[0\]\)\.toMatchObject\(\{baselineStatus:"not_run".*\n/gm;
    if (source.match(observed)?.length !== 3) throw Error("觀測檢查的數量不符");
    fs.writeFileSync(baseTest, source.replace(observed, ""));
    const timing = vitest(baseTest, "快取命中|修改後剩半秒");
    check(timing.passed === 7 && timing.failed === 0, `[${arg}] 快取與時間：${timing.summary}；預期 7`);
    for (const reason of timing.failed ? reasons(timing.out) : []) say("  失敗 " + reason);
  } finally {
    fs.rmSync(target, { force: true });
    fs.rmSync(baseTest, { force: true });
    git("restore", "--source", "HEAD", "--staged", "--worktree", "--", ...code);
  }
} else if (mode === "mutants") {
  const names = Object.keys(mutants);
  if (names.length !== 12) throw Error("改壞數量不符");
  const hash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  for (const name of names.filter((_, i) => i % 2 === Number(arg))) {
    const { edits, suites } = mutants[name];
    const files = [...new Set(edits.map(([file]) => file))];
    const before = files.map(hash).join();
    say(`==== ${name}`);
    for (const [file, filter, total] of suites) {
      const r = vitest(file, filter);
      check(r.passed === total && r.failed === 0, `改壞前 ${file} ${filter}：${r.summary}；預期 ${total} 項通過`);
      for (const reason of r.failed ? reasons(r.out) : []) say("  失敗 " + reason);
    }
    try {
      apply(name);
      if (files.map(hash).join() === before) throw Error("改壞沒有套用");
      say(`已套用：${git("diff", "--shortstat", head, "--", ...code)}`);
      for (const [file, filter, total, failures, reason] of suites) {
        const r = vitest(file, filter);
        const found = reasons(r.out);
        check(r.failed === failures && r.passed === total - failures && (!reason || found.some((l) => reason.test(l))),
          `改壞後 ${file} ${filter}：${r.summary}；預期 ${failures} 項失敗、${total - failures} 項通過`);
        for (const line of found.slice(0, 12)) say("  原因 " + line);
      }
    } finally {
      git("restore", "--source", "HEAD", "--staged", "--worktree", "--", ...code);
    }
    check(files.map(hash).join() === before && same(head, ...code, "src", "tests"), "已逐位元組還原");
  }
} else throw Error("模式不符");
const dirty = git("status", "--porcelain", "--untracked-files=no") || fs.existsSync(target);
if (dirty) throw Error("沒有還原 " + dirty);
say(`結束 ${mode} ${arg}，不符 ${bad} 項`);
if (bad) process.exitCode = 1;
