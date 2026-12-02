// node .ci-probe/mutate.mjs <起點> <間隔>：每項先跑對照，再改壞檔案、確認指定案例因指定原因失敗，最後還原。
import crypto from "node:crypto";
import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
const rules = JSON.parse(fs.readFileSync(".ci-probe/mutations.json", "utf8"));
const [start, step] = process.argv.slice(2).map(Number);
const hash = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 12);
const run = (file, filter) => {
  const p = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", `tests/${file}.test.ts`, "-t", filter, "--reporter=verbose"],
    { encoding: "utf8", maxBuffer: 1 << 28, timeout: 10 * 60_000, env: { ...process.env, NO_COLOR: "1" } });
  const out = ((p.stdout ?? "") + (p.stderr ?? "")).replace(/\x1b\[[0-9;]*m/g, "");
  const summary = /^\s*Tests\s+(.*)$/m.exec(out)?.[1] ?? "沒有結果 " + out.slice(-600);
  return { out, summary, passed: Number(/(\d+) passed/.exec(summary)?.[1] ?? 0), failed: Number(/(\d+) failed/.exec(summary)?.[1] ?? 0) };
};
let bad = 0, done = 0;
for (let i = start; i < rules.length; i += step) {
  const [name, file, edits, tests, must, why] = rules[i];
  const source = fs.readFileSync(file, "utf8");
  let changed = source;
  for (const [a, b] of edits) {
    if (changed.split(a).length !== 2 || a === b) throw Error("改壞位置不符 " + name);
    changed = changed.replace(a, () => b);
  }
  console.log(`##[${i}] ${name} | ${file}`);
  for (const [testFile, filter] of tests) {
    const control = run(testFile, filter);
    let mutated;
    try {
      fs.writeFileSync(file, changed);
      console.log(`##   套用 ${hash(source)} -> ${hash(fs.readFileSync(file, "utf8"))}`);
      mutated = run(testFile, filter);
    } finally {
      fs.writeFileSync(file, source);
    }
    const fails = [...new Set([...mutated.out.matchAll(/^ FAIL  (.*)$/gm)].map((m) => m[1].split(" > ").pop()))];
    const reasons = mutated.out.slice(mutated.out.indexOf("Failed Tests"));
    const ok = control.passed > 0 && control.failed === 0 && mutated.failed > 0 && fails.some((f) => f.includes(must)) && reasons.includes(why);
    if (!ok) bad++;
    console.log(`##   ${testFile} -t ${filter}\n##   對照：${control.summary}\n##   改壞：${mutated.summary}\n##   指定「${must}」／原因「${why}」：${ok ? "抓到" : "不符"}`);
    for (const f of fails) console.log("##     - " + f);
    console.log(reasons.split("\n").filter((l) => /rror:|^[-+] |deadlock/.test(l)).slice(0, 24).map((l) => "##       " + l.slice(0, 200)).join("\n"));
  }
  const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim();
  if (dirty) throw Error("沒有還原 " + dirty);
  console.log("##   已還原");
  done++;
}
console.log(`## 改壞結束 ${start}/${step}，完成 ${done}，不符 ${bad}`);
if (bad) process.exitCode = 1;
