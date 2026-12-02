// node .ci-probe/regress.mjs <集合,...> [比較的 server 提交]：重跑舊探針；案例數、死結與 HTTP 500 都要符合，並比較結果行。
import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
const all = { h: ["PROBE H", 14], k: ["PROBE", 17], s: ["PROBE S", 22], c: ["PROBE C", 11], efg: ["PROBE [EFG]", 16] };
const names = process.argv[2].split(","), ref = process.argv[3];
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const say = (s) => console.log("## " + s);
const target = "tests/zz-probe-329d.test.ts";
let bad = 0;
const normal = (l) => l.replace(/agentflow[/][0-9a-f]{8}/g, "agentflow/<id>").replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>").replace(/\d{2,}/g, "#");
function run(label, name) {
  const [filter, expected] = all[name];
  fs.writeFileSync(target, fs.readFileSync("tests/unsent-images.test.ts", "utf8") + "\n" + fs.readFileSync(`.ci-probe/probes/${name}.txt`, "utf8"));
  const p = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", target, "-t", filter, "--reporter=verbose"],
    { encoding: "utf8", maxBuffer: 1 << 28, timeout: 10 * 60_000, env: { ...process.env, NO_COLOR: "1" } });
  fs.rmSync(target, { force: true });
  const out = ((p.stdout ?? "") + (p.stderr ?? "")).replace(/\x1b\[[0-9;]*m/g, "");
  const summary = /^\s*Tests\s+(.*)$/m.exec(out)?.[1] ?? "沒有結果 " + out.slice(-800);
  const passed = Number(/(\d+) passed/.exec(summary)?.[1] ?? 0), failed = Number(/(\d+) failed/.exec(summary)?.[1] ?? 0);
  const lines = out.split("\n").filter((l) => l.startsWith("PROBE"));
  const result = [], waits = [];
  for (const l of lines) {
    const i = l.indexOf('{"results"');
    if (i < 0) { result.push(normal(l)); continue; }
    const o = JSON.parse(l.slice(i));
    result.push(normal(l.slice(0, i)) + "=> " + o.results.join(" | ") + (o.errs.length ? " 錯誤 " + o.errs.map((e) => e.code).join(",") : ""));
    waits.push(l.slice(0, i) + JSON.stringify(o.waits).slice(0, 500));
  }
  const dead = result.filter((l) => /40P01|HTTP 500/.test(l));
  const ok = passed === expected && !failed && lines.length >= expected && !dead.length;
  if (!ok) bad++;
  say(`[${label}] ${name}：${summary}；預期 ${expected}，輸出 ${lines.length} 行，死結或 500 ${dead.length}，${ok ? "有效" : "不符"}`);
  for (const l of out.split("\n").filter((x) => /^\s+(×|→) /.test(x)).slice(0, 20)) say("  失敗 " + l.trim().slice(0, 300));
  return { result, waits };
}
const now = {};
for (const n of names) now[n] = run("本版", n);
let base = fs.existsSync(".ci-probe/baseline.json") ? JSON.parse(fs.readFileSync(".ci-probe/baseline.json", "utf8")) : undefined;
if (ref) {
  base = {};
  try {
    fs.rmSync("server", { recursive: true });
    git("checkout", "-q", ref, "--", "server"); git("reset", "-q", "--", "server");
    if (spawnSync("git", ["diff", "--quiet", ref, "--", "server"]).status !== 0) throw Error("server 沒有切換");
    for (const n of names) base[n] = run(ref, n).result;
  } finally {
    fs.rmSync("server", { recursive: true, force: true });
    git("checkout", "-q", "HEAD", "--", "server");
  }
}
for (const n of names) {
  for (const w of now[n].waits) say("等待 " + w);
  for (const l of now[n].result) say("結果 " + n + "\t" + l.slice(0, 1800));
  if (base?.[n]) {
    const a = [...base[n]].map((l) => l.slice(0, 1800)).sort(), b = now[n].result.map((l) => l.slice(0, 1800)).sort();
    const left = [...a], extra = [];
    for (const l of b) { const i = left.indexOf(l); if (i >= 0) left.splice(i, 1); else extra.push(l); }
    say(`比較 ${n}：對照 ${a.length} 行、本版 ${b.length} 行，不同 ${left.length}/${extra.length}`);
    for (const l of left) say("  - " + l);
    for (const l of extra) say("  + " + l);
  }
}
const dirty = git("status", "--porcelain", "--untracked-files=no");
if (dirty) throw Error("沒有還原 " + dirty);
say(`回歸結束，已還原，不符 ${bad}`);
if (bad) process.exitCode = 1;
