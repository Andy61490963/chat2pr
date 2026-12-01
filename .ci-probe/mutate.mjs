import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, rmSync } from "node:fs";

const body = "server/pr-body.ts", run = "server/execution.ts";
const decision = "tests/review-decision.test.ts", baseline = "tests/baseline-repair.test.ts", worker = "tests/worker-rev.test.ts";
const passed = "    return { kind: \"passed\", basis, notes };";
const evidence = "    return { kind: \"evidence\", reasons: [...findings, ...notes], individualCases: false };";
// tests：要跑的檔案與案例；reason：每項都必須出現在失敗訊息的文字。
const items = [
  { name: "1 evidence 仍啟動修復", edits: [[body, evidence, "    return { kind: \"change\", findings: [...findings, ...notes, \"缺少證據\"] };"]],
    files: [decision], only: "evidence 的原因只在 findings", reason: [/\+ +"coded": 2/] },
  { name: "2 evidence 仍可發布", edits: [[body, evidence, "    return { kind: \"passed\", basis, notes };"]],
    files: [decision], only: "evidence 的原因只在 findings", reason: [/\+ +"published": 1/] },
  { name: "3 change 少傳一項 findings", edits: [[body, "? { kind: \"change\", findings }", "? { kind: \"change\", findings: findings.length > 1 ? findings.slice(0, -1) : findings }"]],
    files: [decision], only: "change 有多項缺陷又缺證據時", reason: [/to contain '按鈕對比不足/] },
  { name: "4 人工備註擋發布", edits: [[body, passed, "    if (notes.length) return { kind: \"evidence\", reasons: notes, individualCases: false };\n" + passed]],
    files: [decision, baseline], only: "人工備註超過顯示上限|隔離環境無法確認IIS", reason: [/expected 'failed' to be 'ready'/, /\+ +"published": 0/] },
  { name: "5 恢復強制基底", edits: [[run, "if (setup && !setup.cached && task.mode !== \"query\") {\n        const baseline", "if (setup && task.mode !== \"query\") {\n        const baseline"]],
    files: [baseline], only: "快取命中時基底命令本會失敗|快取命中，修改 8、測試 9", reason: [/\+ +"coded": 0/] },
  { name: "6 未執行誤標為通過", edits: [[run, "baselineExitCode === null ? \"not_run\"", "baselineExitCode === null ? \"passed\""]],
    files: [baseline], only: "快取命中時基底命令本會失敗", reason: [/\+ +"baselineStatus": "passed"/] },
  { name: "7 信任工作區測試檔", edits: [[run, "const conclusion = comparisonConclusion(", "const conclusion = changes.comparison?.content ?? comparisonConclusion("]],
    files: [baseline], only: "候選自行提供obj/comparison.json", reason: [/not to contain '示範測試逐項相同'/] },
  { name: "8 錯誤按鈕", edits: [["shared/failure-text.ts", "  if (parsed.plain === reviewAmendPlain) return {kind:\"amend\", reviewEvidence:true};\n", ""]],
    files: [decision], only: "evidence 的原因含逾時、已保留與重試文字", reason: [/\+ +"kind": "retry"/] },
  { name: "9 混版檢查失效（兩個方向）", edits: [
      ["worker/run.mjs", "if (job.review && job.reviewProtocol !== reviewProtocol) {", "if (false) {"],
      [run, "  if (receipt === reviewProtocol) return;", "  return;"]],
    files: [worker], only: "main 的服務呼叫新映像|bca1d95 的服務呼叫新映像|main 映像沒有回執|bca1d95 映像的協定", count: 4,
    reason: [/promise resolved/] },
  { name: "10 審查失敗改成通過", edits: [[body, ": invalid(\"審查要求修改，卻沒有列出要修正的項目\")", ": { kind: \"passed\", basis: \"none\", notes }"]],
    files: [decision], only: "要求修改卻沒有項目", reason: [/\+ +"published": 1/] },
];
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
function vitest(item) {
  rmSync("probe-result.json", { force: true });
  const output = spawnSync("npx", ["vitest", "run", "--reporter=json", "--reporter=default", "--outputFile.json=probe-result.json", "-t", item.only, ...item.files], { encoding: "utf8" });
  const all = JSON.parse(readFileSync("probe-result.json", "utf8")).testResults.flatMap((f) => {
    if (!f.assertionResults.length) throw new Error(`測試檔沒有載入：${f.name} ${f.message}`);
    return f.assertionResults;
  }).filter((t) => t.status === "passed" || t.status === "failed");
  const text = `${output.stdout}\n${output.stderr}`.replace(/\x1b\[[0-9;]*m/g, "");
  return { all, text, failed: all.filter((t) => t.status === "failed") };
}
let bad = 0;
const check = (ok, text) => { if (!ok) bad++; console.log(`${ok ? "符合" : "不符"}：${text}`); };
for (const item of items) {
  console.log(`\n=== ${item.name}`);
  const before = vitest(item);
  check(before.all.length > 0 && !before.failed.length, `改壞前 ${before.all.length} 項通過，${before.failed.length} 項失敗`);
  const originals = new Map(item.edits.map(([file]) => [file, readFileSync(file)]));
  const hashes = new Map(item.edits.map(([file]) => [file, hash(file)]));
  try {
    for (const [file, from, to] of item.edits) {
      const text = readFileSync(file, "utf8");
      const count = text.split(from).length - 1;
      if (count === 1) writeFileSync(file, text.replace(from, () => to));
      check(count === 1 && hash(file) !== hashes.get(file), `${file} 套用 ${count} 處，內容已改變`);
    }
    const after = vitest(item);
    const messages = after.failed.map((t) => (t.failureMessages ?? []).join("\n").replace(/\x1b\[[0-9;]*m/g, ""));
    for (const [i, t] of after.failed.entries()) console.log(`失敗：${t.title}\n  ${messages[i].split("\n").slice(0, 3).join(" ").slice(0, 300)}`);
    check(after.failed.length === (item.count ?? before.all.length), `改壞後 ${after.all.length} 項中有 ${after.failed.length} 項失敗`);
    for (const r of item.reason) check(r.test(after.text), `失敗原因包含 ${r}`);
    for (const line of after.text.split("\n")) if (/^ *[-+] +"/.test(line)) console.log(`  差異 ${line.trim()}`);
    if (!item.reason.every((r) => r.test(after.text))) console.log(after.text.slice(-4000));
    check(messages.every((m) => !/SyntaxError|ReferenceError|Transform failed|Cannot find/.test(m)), "不是語法或載入錯誤");
  } finally {
    for (const [file, content] of originals) writeFileSync(file, content);
    for (const [file, value] of hashes) check(hash(file) === value, `${file} 已還原`);
  }
}
check(!spawnSync("git", ["status", "--porcelain", "--", "server", "shared", "worker", "tests"], { encoding: "utf8" }).stdout, "程式與測試和提交內容相同");
console.log(`\n共 ${items.length} 項，${bad} 個檢查不符`);
process.exitCode = bad ? 1 : 0;
