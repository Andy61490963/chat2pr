// 12 項改壞：[檔案, 原文, 改成]，suites：[測試檔, 篩選, 案例數, 預期失敗數, 失敗原因]
import fs from "node:fs";
const body = "server/pr-body.ts", exec = "server/execution.ts";
const clear = 'passed && blocker === "none" && findings.every((f) => noDefect.test(f));';
const decision = "tests/review-decision.test.ts", baseline = "tests/baseline-repair.test.ts", probe = "probe";
const mixed = "欄位矛盾但列出問題時";
const conclusions = "兩個欄位都通過，而且只寫沒有問題的結論";
export const mutants = {
  "M01 noDefect 改回 main 的開頭比對": {
    edits: [
      [body, "(?=$|[\\n。．.，,；;！!（(])|^no", "|^no"],
      [body, "(?:$|[.,;!]| (?:were )?(?:found|detected|identified)\\b)/i", "\\b/i"],
    ],
    suites: [[decision, mixed, 8, 5, /expected .* to (?:be|deeply equal)/]],
  },
  "M02 不保留結論原文": {
    edits: [[body, "notes: [...notes, ...findings] };", "notes };"]],
    suites: [[decision, conclusions, 6, 6, /to deeply equal/]],
  },
  "M03 結論排在備註前面": {
    edits: [[body, "notes: [...notes, ...findings] };", "notes: [...findings, ...notes] };"]],
    suites: [[decision, conclusions, 6, 6, /to deeply equal/]],
  },
  "M04 修復時拿掉結論": {
    edits: [[body, 'return { kind: "change", findings };', 'return { kind: "change", findings: findings.filter((f) => !noDefect.test(f)) };']],
    suites: [["tests/execution.test.ts", "審查須明確通過且沒有阻擋問題", 1, 1, /to deeply equal/], [decision, mixed, 8, 0, null]],
  },
  "M05 結論可以蓋過 passed=false": {
    edits: [[body, clear, clear.replace("passed && ", "")]],
    suites: [[decision, "沒有問題的結論不能讓退回或缺證的判決通過", 1, 1, /expected 'ready' to be 'failed'/]],
  },
  "M06 結論可以蓋過 blocker": {
    edits: [[body, clear, clear.replace('blocker === "none" && ', "")]],
    suites: [[decision, "內容矛盾或格式不符的判決不發布也不修復", 8, 1, /to deeply equal/]],
  },
  "M07 只要一項是結論就通過（預測既有測試抓不到）": {
    edits: [[body, clear, 'passed && blocker === "none" && (!findings.length || findings.some((f) => noDefect.test(f)));']],
    suites: [[decision, mixed, 8, 0, null], [decision, conclusions, 6, 0, null], [probe, "PROBE X", 1, 1, /expected 1 to be 2/]],
  },
  "M08 缺證也交給修復": {
    edits: [[body, 'if (blocker !== "evidence") {', 'if (blocker !== "evidence" || findings.length) {']],
    suites: [[decision, "evidence 的原因", 11, 8, /to deeply equal/]],
  },
  "M09 設定快取時多跑基底": {
    edits: [[exec, 'if (setup && !setup.cached && task.mode !== "query") {', 'if (setup && task.mode !== "query") {']],
    suites: [[baseline, "快取命中", 5, 5, /to match object/]],
  },
  "M10 沒跑基底卻標成通過": {
    edits: [[exec, 'baselineExitCode === null ? "not_run"', 'baselineExitCode === null ? "passed"']],
    suites: [[baseline, "快取命中", 5, 5, /to match object/]],
  },
  "M11 缺證的主要按鈕改成重試": {
    edits: [["shared/failure-text.ts", 'if (parsed.plain === reviewAmendPlain) return {kind:"amend", reviewEvidence:true};', ""]],
    suites: [[decision, "evidence 的原因", 11, 11, /to deeply equal/]],
  },
  "M12 服務不核對協定回執": {
    edits: [[exec, "requireReviewReceipt(result as PhaseResult);", "void result;"]],
    suites: [[decision, "不採用也不發布", 9, 4, /to deeply equal|to be '審查沒有回傳有效判決/]],
  },
};
export function apply(
  name,
  read = (f) => fs.readFileSync(f, "utf8").replace(/\r\n/g, "\n"),
  write = (f, t) => fs.writeFileSync(f, t),
) {
  for (const [file, from, to] of mutants[name].edits) {
    const text = read(file);
    if (text.split(from).length !== 2 || from === to) throw Error(`修改位置不符：${name} ${file}`);
    write(file, text.replace(from, () => to));
  }
}
