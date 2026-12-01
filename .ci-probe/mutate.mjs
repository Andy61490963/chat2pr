// 六項新的改壞；每項先跑同一篩選的對照。只改 Vite 載入的內容，不改檔案。
import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
const rules = JSON.parse(fs.readFileSync(".ci-probe/mutations-c.json", "utf8"));
const check = process.argv[2] === "--check";
const applied = ".ci-probe/applied-c.txt";
const run = (file, filter, env = {}) => {
  const p = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", ".ci-probe/vitest.c.cjs", `tests/${file}.test.ts`, "-t", filter],
    { encoding: "utf8", maxBuffer: 1 << 28, timeout: 10 * 60_000, env: { ...process.env, NO_COLOR: "1", ...env } });
  return ((p.stdout ?? "") + (p.stderr ?? "")).replace(/\x1b\[[0-9;]*m/g, "");
};
const tests = (o) => /^\s*Tests\s+(.*)$/m.exec(o)?.[1] ?? "沒有結果 " + o.slice(-400);
for (const [i, r] of rules.entries()) {
  const source = fs.readFileSync(r.file, "utf8").replace(/\r\n/g, "\n");
  if (source.split(r.from).length !== 2 || r.from === r.to) throw Error("改壞位置不符 " + r.name);
  if (check) { console.log(`## 檢查 ${r.name}：剛好一處`); continue; }
  console.log(`##[C${i}] ${r.name} | ${r.file}`);
  for (const [file, filter] of r.tests) {
    const control = tests(run(file, filter));
    fs.rmSync(applied, { force: true });
    const o = run(file, filter, { MUT_C: String(i) });
    const proof = fs.existsSync(applied) ? fs.readFileSync(applied, "utf8") : "沒有套用";
    const fails = [...new Set([...o.matchAll(/^ FAIL  (.*)$/gm)].map((m) => m[1].split(" > ").pop()))];
    const why = [...new Set([...o.matchAll(/^((?:AssertionError|AppError|Error|error|TypeError|SyntaxError|ReferenceError)[^\n]*)$/gm)].map((m) => m[1].slice(0, 220)))];
    console.log(`##  ${file} -t ${filter}\n##    對照：${control}\n##    套用：${proof}\n##    改壞：${tests(o)}`);
    for (const f of fails.slice(0, 8)) console.log("##      - " + f);
    console.log("##    原因：" + why.slice(0, 3).join(" | "));
  }
}
const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim();
if (dirty) throw Error("工作區有變動 " + dirty);
console.log(check ? "## 檢查結束" : "## 改壞結束 " + rules.length);
