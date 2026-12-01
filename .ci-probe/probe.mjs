// node .ci-probe/probe.mjs <bc25c51|12ed5c0|8f84b38> <new|old1|old2>
// 測試基底固定用 8f84b38，只替換 server/。PROBE 案例只印出結果；案例數或版本不符就標成無效。
import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
const head = "8f84b38";
const [version, set] = process.argv.slice(2);
const suites = {
  new: [["r", "unsent-images", "PROBE R", 5], ["r", "unsent-images", "PROBE T", 4], ["q", "execution", "PROBE Q", 9]],
  old1: [["h", "unsent-images", "PROBE H", 14], ["k", "unsent-images", "PROBE", 17]],
  old2: [["s", "unsent-images", "PROBE S", 22], ["c", "unsent-images", "PROBE C", 11], ["efg", "unsent-images", "PROBE [EFG]", 16],
    ["bd", "execution", "PROBE", 24], ["g2", "execution", "PROBE G", 3], ["l", "execution", "PROBE L", 13]],
}[set];
if (!suites || !["bc25c51", "12ed5c0", head].includes(version)) throw Error("參數不符");
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const same = (ref, ...paths) => spawnSync("git", ["diff", "--quiet", ref, "--", ...paths]).status === 0;
if (!same(head, "server", "shared", "src", "tests")) throw Error("分支內容和 " + head + " 不同");
const target = "tests/zz-probe-329c.test.ts";
const say = (s) => console.log("## " + s);
let bad = 0;
try {
  if (version !== head) { git("checkout", "-q", version, "--", "server"); git("reset", "-q", "--", "server"); }
  if (!same(version, "server")) throw Error("server 沒有切換到 " + version);
  say(`版本 ${version}，server 內容相符，集合 ${set}`);
  for (const [name, base, filter, expected] of suites) {
    fs.writeFileSync(target, fs.readFileSync(`tests/${base}.test.ts`, "utf8") + "\n" + fs.readFileSync(`.ci-probe/probes/${name}.txt`, "utf8"));
    const p = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", target, "-t", filter, "--reporter=verbose"],
      { encoding: "utf8", maxBuffer: 1 << 28, timeout: 10 * 60_000, env: { ...process.env, NO_COLOR: "1" } });
    const out = ((p.stdout ?? "") + (p.stderr ?? "")).replace(/\x1b\[[0-9;]*m/g, "");
    const summary = /^\s*Tests\s+(.*)$/m.exec(out)?.[1] ?? "沒有結果 " + out.slice(-600);
    const passed = Number(/(\d+) passed/.exec(summary)?.[1] ?? 0), failed = Number(/(\d+) failed/.exec(summary)?.[1] ?? 0);
    const lines = out.split("\n").filter((l) => l.startsWith("PROBE"));
    const valid = passed === expected && failed === 0 && lines.length >= expected;
    if (!valid) bad++;
    say(`[${version}] ${name} -t ${filter}：${summary}；預期 ${expected}，輸出 ${lines.length} 行，${valid ? "有效" : "無效"}`);
    for (const l of lines) {
      const i = l.indexOf('{"results"');
      if (i < 0) { say("  " + l.slice(0, 1500)); continue; }
      let o;
      try { o = JSON.parse(l.slice(i)); } catch { say("  " + l.slice(0, 600)); continue; }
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
say(`集合結束 ${version} ${set}，無效 ${bad}`);
if (bad) process.exitCode = 1;
