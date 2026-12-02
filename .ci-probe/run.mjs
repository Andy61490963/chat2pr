// node .ci-probe/run.mjs compare <e3339ca|0ecaf4e> | upgrade | mutants <0|1> | fixes
import fs from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mutants, fixes } from "./edits.mjs";
import { expected, fixed, upgrade, counts } from "./expected.mjs";

const head = "0ecaf4e", base = "e3339ca";
const [mode, arg] = process.argv.slice(2);
const code = ["server", "shared", "scripts"];
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const same = (ref, ...paths) => spawnSync("git", ["diff", "--quiet", ref, "--", ...paths]).status === 0;
const say = (text) => console.log("## " + text);
if (!same(head, ...code, "src", "tests")) throw Error("分支內容和 " + head + " 不同");
if (same(base, "server/triage.ts")) throw Error("目前不是 " + head);

const target = "tests/zz-probe-341.test.ts";
const probeText = fs.readFileSync(".ci-probe/probe.txt", "utf8");
function vitest(file, filter, env = {}) {
  if (file === "probe") fs.writeFileSync(target, probeText);
  const p = spawnSync(process.execPath,
    ["node_modules/vitest/vitest.mjs", "run", file === "probe" ? target : file, ...(filter ? ["-t", filter] : []), "--reporter=verbose"],
    { encoding: "utf8", maxBuffer: 1 << 28, timeout: 20 * 60_000, env: { ...process.env, NO_COLOR: "1", ...env } });
  if (file === "probe") fs.rmSync(target, { force: true });
  const out = ((p.stdout ?? "") + (p.stderr ?? "")).replace(/\x1b\[[0-9;]*m/g, "");
  const summary = /^\s*Tests\s+(.*)$/m.exec(out)?.[1] ?? "沒有結果 " + out.slice(-800);
  const number = (word) => Number(new RegExp(`(\\d+) ${word}`).exec(summary)?.[1] ?? 0);
  const lines = new Map(out.split("\n").filter((l) => l.startsWith("PROBE|")).map((l) => {
    const parts = l.split("|"); const json = parts.pop(); parts.shift();
    return [parts.join("|"), JSON.parse(json)];
  }));
  return { out, summary, passed: number("passed"), failed: number("failed"), lines };
}
const reasons = (out) => [...new Set(out.split("\n").filter((l) => /^\s*(→ |AssertionError|Error:|TypeError|FAIL )/.test(l)).map((l) => l.trim().slice(0, 240)))];
const partial = (actual, want) => want === null || typeof want !== "object" || Array.isArray(want)
  ? JSON.stringify(actual) === JSON.stringify(want)
  : actual !== null && typeof actual === "object" && Object.entries(want).every(([k, v]) =>
      k === "holds" && v && typeof v === "object" ? JSON.stringify(actual.holds) === JSON.stringify(v) : partial(actual[k], v));
let bad = 0;
const check = (ok, text) => { if (!ok) bad++; say(`${ok ? "符合" : "不符"}｜${text}`); };
const restore = () => git("restore", "--source", "HEAD", "--staged", "--worktree", "--", ...code);
const useBase = () => {
  git("restore", "--source", base, "--staged", "--worktree", "--", "server", "shared");
  if (!same(base, "server", "shared") || same(head, "server/triage.ts")) throw Error("沒有切換到 " + base);
};
function compareLines(r, table, which, prefix) {
  for (const [key, value] of r.lines) say(`  ${key} ${JSON.stringify(value)}`);
  for (const [key, want] of Object.entries(table).filter(([k]) => k.startsWith(prefix))) {
    const value = r.lines.get(key);
    const w = which ? want[which] : want;
    check(value !== undefined && partial(value, w), `[${which ?? "fix"}] ${key}：預期 ${JSON.stringify(w)}`);
  }
}

if (mode === "compare") {
  const which = arg === base ? "main" : arg === head ? "head" : null;
  if (!which) throw Error("版本不符");
  try {
    if (which === "main") useBase();
    say(`${arg}：和 ${head} 的差異 ${git("diff", "--shortstat", head, "--", ...code) || "無"}`);
    for (const [group, total] of Object.entries(counts)) {
      const r = vitest("probe", group + " ");
      check(r.passed + r.failed === total, `[${which}] ${group}：${r.summary}；預期 ${total} 項都執行`);
      for (const reason of r.failed ? reasons(r.out).slice(0, 30) : []) say("  失敗 " + reason);
      compareLines(r, expected, which, group.slice(6, 7) + "|");
    }
  } finally { fs.rmSync(target, { force: true }); restore(); }
} else if (mode === "upgrade") {
  try {
    useBase();
    const old = vitest("probe", "PROBE U1 ");
    check(old.passed === 1, `舊程式寫入：${old.summary}`);
    for (const [key, value] of old.lines) say(`  ${key} ${JSON.stringify(value)}`);
    for (const reason of old.failed ? reasons(old.out) : []) say("  失敗 " + reason);
    restore();
    const now = vitest("probe", "PROBE U2 ", { PROBE_KEEP: "1" });
    check(now.passed === 1, `新程式處理：${now.summary}`);
    for (const reason of now.failed ? reasons(now.out) : []) say("  失敗 " + reason);
    compareLines(now, upgrade, null, "U2");
  } finally { fs.rmSync(target, { force: true }); restore(); }
} else if (mode === "mutants" || mode === "fixes") {
  const table = mode === "mutants" ? mutants : fixes;
  const names = Object.keys(table).filter((_, i) => mode === "fixes" || i % 2 === Number(arg));
  const hash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const apply = (edits) => {
    for (const [file, a, b] of edits) {
      const text = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
      if (text.split(a).length !== 2) throw Error("改壞位置不唯一 " + file);
      fs.writeFileSync(file, text.replace(a, () => b));
    }
  };
  for (const name of names) {
    const { edits, suites, probe = [] } = table[name];
    const files = [...new Set(edits.map(([file]) => file))];
    const before = files.map(hash).join();
    say(`==== ${name}`);
    const control = new Map();
    for (const [file, filter, total] of suites) {
      const r = vitest(file, filter);
      check(r.passed === total && r.failed === 0, `改壞前 ${file} ${filter || "全部"}：${r.summary}；預期 ${total} 項通過`);
    }
    for (const [group, key] of probe) {
      const r = vitest("probe", group);
      for (const [k, v] of r.lines) if (k.startsWith(key)) { control.set(k, v); say(`  改壞前 ${k} ${JSON.stringify(v)}`); }
      if (mode === "mutants") check([...control].every(([k, v]) => partial(v, expected[k].head)), `改壞前 ${key} 符合 0ecaf4e 的預期`);
    }
    try {
      apply(edits);
      if (files.map(hash).join() === before) throw Error("改壞沒有套用");
      say(`已套用：${git("diff", "--shortstat", head, "--", ...code)}`);
      for (const [file, filter, total, failures, reason] of suites) {
        const r = vitest(file, filter);
        const found = reasons(r.out);
        check(r.failed === failures && r.passed === total - failures && (!reason || found.some((l) => reason.test(l))),
          `套用後 ${file} ${filter || "全部"}：${r.summary}；預期 ${failures} 項失敗、${total - failures} 項通過`);
        for (const line of found.slice(0, 12)) say("  原因 " + line);
      }
      for (const [group, key, field] of probe) {
        const r = vitest("probe", group);
        for (const [k, v] of r.lines) if (k.startsWith(key)) say(`  套用後 ${k} ${JSON.stringify(v)}`);
        if (mode === "mutants")
          for (const [k] of control) check(!partial(r.lines.get(k), { [field]: expected[k].head[field] }), `探針抓到 ${k} 的 ${field} 改變`);
        else compareLines(r, fixed, null, key);
      }
    } finally { restore(); }
    check(files.map(hash).join() === before && same(head, ...code, "src", "tests"), "已逐位元組還原");
  }
} else throw Error("模式不符");
const dirty = git("status", "--porcelain", "--untracked-files=no") || fs.existsSync(target);
if (dirty) throw Error("沒有還原 " + dirty);
say(`結束 ${mode} ${arg ?? ""}，不符 ${bad} 項`);
if (bad) process.exitCode = 1;
