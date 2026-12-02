// 改壞與修法候選：[檔案, 原文（必須唯一）, 改成]。suites：[測試檔, 篩選, 案例數, 預期失敗數, 失敗原因]；
// probe：[分組, 鍵, 改壞後預期不再符合的欄位]，用探針輸出檢查原本測試抓不到的改壞。
const rh = "tests/review-holds.test.ts";
const triage = "server/triage.ts", tasks = "server/tasks.ts", exec = "server/execution.ts", picks = "server/pick-lists.ts";
export const mutants = {
  "M01 併入不核對讀到的版本": {
    edits: [[triage, "WHERE id=$1 AND status='awaiting_approval' AND version=$14 RETURNING *", "WHERE id=$1 AND status='awaiting_approval' AND $14::int IS NOT NULL RETURNING *"]],
    suites: [[rh, "併入讀取任務後有人先回答", 1, 1, /instead of rejecting/]],
  },
  "M02 只檢查這次加入的來源": {
    edits: [[triage, "              ...(merging?.source_ids ?? []),\n", ""]],
    suites: [[rh, "等待期間來源到期", 1, 1, /to match object/]],
  },
  "M03 編輯撤回不記來源原因": {
    edits: [["server/message-sources.ts", "nextReviewHolds(task.review_holds, task.version + 1, { source: true })", "nextReviewHolds(task.review_holds, task.version + 1, {})"]],
    suites: [[rh, "聊天訊息編輯後沒有重新確認旗標", 1, 1, /to match object/]],
  },
  "M04 執行時分支消失不記分支原因": {
    edits: [[exec, "nextReviewHolds(current.review_holds, current.version + 1, { branch: true })", "nextReviewHolds(current.review_holds, current.version + 1, {})"]],
    suites: [[rh, "執行時分支消失", 1, 1, /deeply equal/]],
  },
  "M05 執行中補問接受不知道": {
    edits: [[exec, "if (current?.review_holds && await sourcesUnchanged(c, current)) {", "if (current && await sourcesUnchanged(c, current)) {"]],
    suites: [[rh, "舊任務補充後要等人確認", 1, 1, /not to be/]],
  },
  "M06 許可接受不知道": {
    edits: [["shared/review-holds.ts", ") => !!task.review_holds && task.auto_continue_version === task.version;", ") => task.auto_continue_version === task.version;"]],
    suites: [[rh, "舊任務的舊許可不能用", 3, 3, /to match object|to be null|toBeNull|expected \d+ to be null/]],
  },
  "M07 看板換類型不記類型原因": {
    edits: [[tasks, "nextReviewHolds(t.review_holds, version + 1, { mode: t.mode !== mode })", "nextReviewHolds(t.review_holds, version + 1, {})"]],
    suites: [[rh, "查詢改成修改再改回查詢（看板）", 1, 1, /deeply equal/]],
  },
  "M08 看板選分支清掉全部原因": {
    edits: [[tasks, "nextReviewHolds(t.review_holds, version + 1, {}, \"branch\")", "(t.review_holds && {})"]],
    suites: [[rh, "管理者選分支只解除分支", 1, 1, /deeply equal|to match object/]],
  },
  "M09 沒有專案時不記提到的分支": {
    edits: [["server/task-branch.ts", "unresolved: branchWords || parsed.data?.basis === \"explicit\",", "unresolved: false,"]],
    suites: [[rh, "沒有專案但提到分支時", 1, 1, /to match object/]],
  },
  "M10 沒有專案一律算分支不明": {
    edits: [["server/task-branch.ts", "unresolved: branchWords || parsed.data?.basis === \"explicit\",", "unresolved: true,"]],
    suites: [[rh, "的查詢補齊後自動執行", 16, 4, /deeply equal|to match object/]],
  },
  "M11 從清單建立任務時不帶原因": {
    edits: [[picks, "nextReviewHolds(item.review_holds, 1, { source: sourceChanged })", "nextReviewHolds({}, 1, { source: sourceChanged })"]],
    suites: [[rh, "從待挑選清單建立的任務", 1, 1, /deeply equal/]],
  },
  "M12 補充清單項目時丟掉舊原因（預測既有測試抓不到）": {
    edits: [[picks, "    review_holds: nextReviewHolds(\n      prior.review_holds,\n", "    review_holds: nextReviewHolds(\n      {},\n"]],
    suites: [[rh, "從待挑選清單建立的任務", 1, 0, null]],
    probe: [["PROBE P", "P|沿用預設", "holds"]],
  },
};
// 修法候選：不是改壞。套用後預期探針結果改變，其他測試仍通過。
export const fixes = {
  "F01 指定同一專案只在沒有未解決原因時保留許可": {
    edits: [
      [tasks, 'import { hasContinuePermit, nextReviewHolds } from "../shared/review-holds.js";', 'import { hasContinuePermit, nextReviewHolds, reviewHoldsClear } from "../shared/review-holds.js";'],
      [tasks, "!t.project_routing?.relatedProjects?.length && hasContinuePermit(t)],", "!t.project_routing?.relatedProjects?.length && hasContinuePermit(t) && reviewHoldsClear(t.review_holds)],"],
    ],
    suites: [[rh, "", 94, 0, null], ["tests/unsent-images.test.ts", "查詢執行中補問後", 8, 0, null]],
    probe: [["PROBE E 指定同一專案後回答", "E|指定同一專案後回答|", null]],
  },
};
