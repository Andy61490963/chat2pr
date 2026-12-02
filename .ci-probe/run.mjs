// node .ci-probe/run.mjs mutants <shard> <count> | compare <ref>
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mutants } from "./edits.mjs";

const [mode, a1, a2] = process.argv.slice(2);
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const say = (text) => console.log("## " + text);
const code = ["server", "shared", "scripts", "src", "tests"];
const clean = () => spawnSync("git", ["diff", "--quiet", "HEAD", "--", ...code]).status === 0;
if (!clean()) throw Error("工作區不乾淨");
say(`HEAD ${git("rev-parse", "HEAD")}，受測程式 ${git("rev-parse", "HEAD^")}`);

function vitest(file, filter) {
  const out = path.join(os.tmpdir(), `vitest-${process.pid}-${Date.now()}.json`);
  const p = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", file, ...(filter ? ["-t", filter] : []),
    "--reporter=verbose", "--reporter=json", `--outputFile.json=${out}`],
    { encoding: "utf8", maxBuffer: 1 << 28, timeout: 25 * 60_000, env: { ...process.env, NO_COLOR: "1" } });
  const text = ((p.stdout ?? "") + (p.stderr ?? "")).replace(/\x1b\[[0-9;]*m/g, "");
  let tests = [];
  try {
    const json = JSON.parse(fs.readFileSync(out, "utf8"));
    tests = json.testResults.flatMap((r) => r.assertionResults.map((t) => ({ name: t.fullName, status: t.status, messages: t.failureMessages ?? [] })));
  } catch (error) { say("沒有 JSON 結果：" + error + "\n" + text.slice(-1500)); }
  fs.rmSync(out, { force: true });
  const passed = tests.filter((t) => t.status === "passed");
  const failed = tests.filter((t) => t.status === "failed");
  return { text, passed, failed, summary: `${passed.length} 通過、${failed.length} 失敗` };
}
let bad = 0;
const check = (ok, text) => { if (!ok) bad++; say(`${ok ? "符合" : "不符"}｜${text}`); };
const hash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 12);

if (mode === "mutants") {
  const list = mutants.filter((_, i) => i % Number(a2) === Number(a1));
  for (const m of list) {
    const files = [...new Set(m.edits.map(([file]) => file))];
    const before = files.map(hash).join(",");
    say(`==== ${m.name}｜${m.file} -t ${m.filter}`);
    const control = vitest(m.file, m.filter);
    check(control.passed.length > 0 && control.failed.length === 0, `改壞前：${control.summary}`);
    for (const t of control.failed) say(`  改壞前失敗 ${t.name}｜${t.messages[0]?.split("\n")[0]}`);
    try {
      for (const [file, from, to] of m.edits) {
        const text = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
        if (text.split(from).length !== 2) throw Error("改壞位置不唯一 " + file);
        fs.writeFileSync(file, text.replace(from, () => to));
      }
      const after = files.map(hash).join(",");
      check(after !== before, `已套用：${before} → ${after}；${git("diff", "--shortstat", "HEAD", "--", ...code)}`);
      const r = vitest(m.file, m.filter);
      say(`  改壞後：${r.summary}（共 ${r.passed.length + r.failed.length} 項）`);
      for (const t of r.failed) say(`  失敗 ${t.name}｜${t.messages[0]?.split("\n")[0]?.slice(0, 220)}`);
      for (const want of m.fails)
        check(r.failed.some((t) => t.name.includes(want)), `指定案例失敗：${want}`);
      check(r.failed.some((t) => t.messages.some((msg) => m.reason.test(msg))), `失敗原因符合 ${m.reason}`);
    } finally {
      git("checkout", "HEAD", "--", ...files);
    }
    check(files.map(hash).join(",") === before && clean(), "已逐位元組還原");
  }
} else if (mode === "compare") {
  const target = "tests/zz-probe-341b.test.ts";
  try {
    if (a1 !== "HEAD") git("restore", "--source", a1, "--staged", "--worktree", "--", "server", "shared");
    say(`受測 server、shared：${a1}；和 HEAD 的差異 ${git("diff", "--shortstat", "HEAD", "--", "server", "shared") || "無"}`);
    fs.writeFileSync(target, fs.readFileSync(".ci-probe/probe.txt", "utf8"));
    const r = vitest(target, "PROBE (E|W|P|C) ");
    say(`探針：${r.summary}`);
    for (const t of r.failed) say(`  失敗 ${t.name}｜${t.messages[0]?.split("\n")[0]?.slice(0, 220)}`);
    for (const line of r.text.split("\n").filter((l) => l.startsWith("PROBE|"))) say("  " + line);
    check(r.failed.length === 0 && r.passed.length > 0, "探針全部執行完成");
  } finally {
    fs.rmSync(target, { force: true });
    git("checkout", "HEAD", "--", "server", "shared");
  }
} else throw Error("模式不符");
if (!clean()) throw Error("沒有還原");
say(`結束 ${mode} ${a1 ?? ""}，不符 ${bad} 項`);
if (bad) process.exitCode = 1;
