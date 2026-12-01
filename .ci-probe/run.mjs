import fs from "node:fs"; import { spawnSync, execSync } from "node:child_process";
const rules = JSON.parse(fs.readFileSync(".ci-probe/mutations.json", "utf8"));
const [shard, total] = process.argv.slice(2).map(Number);
const run = (rule, env) => {
  const p = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", ".ci-probe/vitest.mut.cjs", `tests/${rule[4]}.test.ts`, "-t", rule[5]], { encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, NO_COLOR: "1", ...env } });
  return (p.stdout + p.stderr).replace(/\x1b\[[0-9;]*m/g, "");
};
const tests = (o) => /^\s*Tests\s+(.*)$/m.exec(o)?.[1] ?? "NO RESULT " + o.slice(-400);
for (let i = shard; i < rules.length; i += total) {
  const r = rules[i];
  const control = tests(run(r, {}));
  fs.rmSync(".ci-probe/applied.txt", { force: true });
  const o = run(r, { MUT: String(i) });
  const applied = fs.existsSync(".ci-probe/applied.txt") ? fs.readFileSync(".ci-probe/applied.txt", "utf8") : "NOT APPLIED";
  const fails = [...new Set([...o.matchAll(/^ FAIL  (.*)$/gm)].map((m) => m[1].split(" > ").pop()))];
  const why = [...new Set([...o.matchAll(/^((?:AssertionError|AppError|Error|error|TypeError)[^\n]*)$/gm)].map((m) => m[1].slice(0, 220)))];
  console.log(`##[${i}] ${r[0]} | ${r[4]} -t ${r[5]}\n##  control: ${control}\n##  applied: ${applied}\n##  mutated: ${tests(o)}`);
  for (const f of fails) console.log("##   - " + f);
  console.log("##  why: " + why.slice(0, 3).join(" | "));
  const dirty = execSync("git status --porcelain --untracked-files=no", { encoding: "utf8" }).trim();
  if (dirty) throw new Error("DIRTY " + dirty);
}
console.log("## SHARD DONE " + shard);
