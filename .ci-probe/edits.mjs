// 改壞表：[檔案, 原文（必須唯一）, 改成]。filter 是 vitest -t；fails 每一項都要出現在失敗的案例名稱中；reason 比對失敗訊息。
const rh = "tests/review-holds.test.ts";
const H = "shared/review-holds.ts", T = "server/triage.ts", K = "server/tasks.ts", B = "server/task-branch.ts", P = "server/pick-lists.ts", X = "server/execution.ts";
const keep = "(hold === resolved ? undefined : previous[hold])";
const drop = (k) => `(hold === resolved || hold === "${k}" ? undefined : previous[hold])`;
const gate = 'branch: branch.unresolved && (routing.status === "clear" || branch.mentioned),';
const guard = " AND NOT EXISTS (SELECT 1 FROM unnest(source_ids||$9::text[]) AS src(id) WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.id=src.id AND m.group_id=tasks.group_id AND NOT m.needs_source_review))";
const words = "/分支(?!機構|單位|據點|公司|門市|辦公室|營業所)|\\bbranch\\b|refs\\/heads\\/|主線|主幹/iu.test(";
export const mutants = [
  // 實作者第一輪的 10 項
  { name: "I01 忘記保留類型原因", edits: [[H, keep, drop("mode")]], file: rh, filter: "類型改變後連續補充三次", fails: ["line：類型改變後連續補充三次", "discord：類型改變後連續補充三次"], reason: /to match object|deeply equal/ },
  { name: "I02 忘記保留來源原因", edits: [[H, keep, drop("source")]], file: rh, filter: "聊天訊息編輯後沒有重新確認旗標", fails: ["聊天訊息編輯後沒有重新確認旗標"], reason: /to match object|deeply equal/ },
  { name: "I03 忘記保留附件原因", edits: [[H, keep, drop("attachment")]], file: rh, filter: "附件讀不到後連續補充三次", fails: ["line：附件讀不到後連續補充三次", "discord：附件讀不到後連續補充三次"], reason: /to match object|deeply equal/ },
  { name: "I04 上一版沒有許可就一律等待", edits: [[T, "const retained = !reviewHoldsClear(holds) ||", "const retained = (!!merging && merging.auto_continue_version !== merging.version) || !reviewHoldsClear(holds) ||"]], file: rh, filter: "的查詢補齊後自動執行", fails: ["只缺驗收條件的查詢補齊後自動執行"], reason: /to match object|deeply equal/ },
  { name: "I05 任何補充都清掉分支原因", edits: [[T, 'branch.selection.basis === "explicit" ? "branch" : undefined', '"branch"']], file: rh, filter: "分支不明後連續補充三次", fails: ["line：分支不明後連續補充三次"], reason: /to match object|deeply equal/ },
  { name: "I06 只改 hold，permit 不看未解決原因", edits: [[T, "permit: !retained &&", "permit: branch.automatic && !(!merging && !!related && !isQuery) &&"]], file: rh, filter: "(類型改變|附件讀不到)後連續補充三次", fails: ["line：類型改變後連續補充三次", "line：附件讀不到後連續補充三次"], reason: /not to be/ },
  { name: "I07 把不知道當成沒有原因", edits: [[H, "if (!previous) return null;", "previous ??= {};"]], file: rh, filter: "舊任務補充後要等人確認", fails: ["舊任務補充後要等人確認"], reason: /.+/ },
  { name: "I08 人工核准清掉之後版本的原因", edits: [[K, "SET status='queued',approved_version=version,approved_paths=pending_paths", "SET status='queued',review_holds='{}',approved_version=version,approved_paths=pending_paths"]], file: rh, filter: "核准後(修改需求|結束後重新開啟)", fails: ["分支不明：核准後修改需求"], reason: /to match object|deeply equal/ },
  { name: "I09 重複補充遺失原因", edits: [[H, keep, "(hold === resolved || previous[hold] !== version - 1 ? undefined : previous[hold])"]], file: rh, filter: "分支不明後連續補充三次", fails: ["line：分支不明後連續補充三次"], reason: /to match object|deeply equal/ },
  { name: "I10 併入時丟掉原本的機密風險", edits: [[T, "const risks = [...kept, ...(risk ? [risk] : [])];", "const risks = [...(risk ? [risk] : [])];"]], file: rh, filter: "索取機密實際值的風險不會因補充而消失", fails: ["索取機密實際值的風險不會因補充而消失"], reason: /.+/ },
  // 審查者的 M01–M12（M09、M10 隨 B2 更新位置）
  { name: "M01 併入不核對讀到的版本", edits: [[T, "WHERE id=$1 AND status='awaiting_approval' AND version=$14 RETURNING *", "WHERE id=$1 AND status='awaiting_approval' AND $14::int IS NOT NULL RETURNING *"]], file: rh, filter: "併入讀取任務後有人先回答", fails: ["併入讀取任務後有人先回答"], reason: /instead of rejecting|rejects/ },
  { name: "M02 只檢查這次加入的來源", edits: [[T, "              ...(merging?.source_ids ?? []),\n", ""]], file: rh, filter: "等待期間來源到期", fails: ["等待期間來源到期"], reason: /to match object|deeply equal/ },
  { name: "M03 編輯撤回不記來源原因", edits: [["server/message-sources.ts", "nextReviewHolds(task.review_holds, task.version + 1, { source: true })", "nextReviewHolds(task.review_holds, task.version + 1, {})"]], file: rh, filter: "聊天訊息編輯後沒有重新確認旗標", fails: ["聊天訊息編輯後沒有重新確認旗標"], reason: /to match object/ },
  { name: "M04 執行時分支消失不記分支原因", edits: [[X, "nextReviewHolds(current.review_holds, current.version + 1, { branch: true })", "nextReviewHolds(current.review_holds, current.version + 1, {})"]], file: rh, filter: "執行時分支消失", fails: ["執行時分支消失"], reason: /deeply equal/ },
  { name: "M05 執行中補問接受不知道", edits: [[X, "if (current?.review_holds && await sourcesUnchanged(c, current)) {", "if (current && await sourcesUnchanged(c, current)) {"]], file: rh, filter: "舊任務補充後要等人確認", fails: ["舊任務補充後要等人確認"], reason: /not to be/ },
  { name: "M06 許可接受不知道", edits: [[H, ") => !!task.review_holds && task.auto_continue_version === task.version;", ") => task.auto_continue_version === task.version;"]], file: rh, filter: "舊任務的舊許可不能用", fails: ["舊任務的舊許可不能用：回答", "舊任務的舊許可不能用：改接"], reason: /.+/ },
  { name: "M07 看板換類型不記類型原因", edits: [[K, "nextReviewHolds(t.review_holds, version + 1, { mode: t.mode !== mode })", "nextReviewHolds(t.review_holds, version + 1, {})"]], file: rh, filter: "查詢改成修改再改回查詢（看板）", fails: ["查詢改成修改再改回查詢（看板）"], reason: /deeply equal/ },
  { name: "M08 看板選分支清掉全部原因", edits: [[K, 'nextReviewHolds(t.review_holds, version + 1, {}, "branch")', "(t.review_holds && {})"]], file: rh, filter: "管理者選分支只解除分支", fails: ["管理者選分支只解除分支"], reason: /deeply equal|to match object/ },
  { name: "M09 沒有專案時不記提到的分支", edits: [[B, "      unresolved: mentioned,\n", "      unresolved: false,\n"]], file: rh, filter: "沒有專案", fails: ["沒有專案但提到分支時", "沒有專案、需求是「請查 develop 分支的範例報表」", "沒有專案、需求是「請查這個分支的範例報表」"], reason: /to match object|deeply equal/ },
  { name: "M10 沒有專案一律算分支不明", edits: [[B, "      unresolved: mentioned,\n", "      unresolved: true,\n"], [T, gate, "branch: branch.unresolved,"]], file: rh, filter: "的查詢補齊後自動執行|沒有專案、需求是", fails: ["line：沒有專案的查詢補齊後自動執行", "discord：沒有專案且分支未判斷的查詢補齊後自動執行", "沒有專案、需求是「請查各分支機構的報表」"], reason: /deeply equal|to match object/ },
  { name: "M11 從清單建立任務時不帶原因", edits: [[P, "nextReviewHolds(item.review_holds, 1, { source: sourceChanged })", "nextReviewHolds({}, 1, { source: sourceChanged })"]], file: rh, filter: "從待挑選清單建立的任務", fails: ["從待挑選清單建立的任務"], reason: /deeply equal/ },
  { name: "M12 補充清單項目時丟掉舊原因", edits: [[P, "    review_holds: nextReviewHolds(\n      prior.review_holds,\n", "    review_holds: nextReviewHolds(\n      {},\n"]], file: rh, filter: "清單項目分支不明", fails: ["清單項目分支不明，補充沿用預設後建立的任務"], reason: /to match object/ },
  // 這次新增
  { name: "N1 指定專案不檢查未解決原因（B1）", edits: [[K, "hasContinuePermit(t) && reviewHoldsClear(t.review_holds)],", "hasContinuePermit(t)],"]], file: rh, filter: "補問後指定同一專案再回答", fails: ["類型改變：補問後指定同一專案", "來源需要確認：補問後指定同一專案", "分支不明：補問後指定同一專案", "附件讀不到：補問後指定同一專案"], reason: /to match object|not to be|to be 0|expected 1 to be 0/ },
  { name: "N2 所有情況都記分支原因（B2）", edits: [[T, gate, "branch: branch.unresolved,"]], file: rh, filter: "專案證據不足", fails: ["line：專案證據不足、建議分支 main，之後指名另一專案", "discord：專案證據不足、建議分支 null，之後指名另一專案", "專案證據不足、建議分支 main，之後確認同一專案"], reason: /deeply equal|to match object/ },
  { name: "N3 只看專案判斷、忽略文字證據（B2）", edits: [[T, gate, 'branch: branch.unresolved && routing.status === "clear",']], file: rh, filter: "專案不明但需求提到分支", fails: ["專案不明但需求提到分支（請查 develop 分支的範例報表）", "專案不明但需求提到分支（請查 develop 的範例報表）"], reason: /to match object|deeply equal/ },
  { name: "N4 不排除分支機構", edits: [[B, words, "/分支|\\bbranch\\b|refs\\/heads\\/|主線|主幹/iu.test("]], file: rh, filter: "沒有專案、需求是", fails: ["沒有專案、需求是「請查各分支機構的報表」", "沒有專案、需求是「請查各分支單位的報表」"], reason: /to match object|deeply equal/ },
  { name: "N5 拿掉併入 UPDATE 的防禦條件", edits: [[T, guard, ""]], file: rh, filter: "併入檢查來源之後", fails: ["併入檢查來源之後"], reason: /to be null|toBeNull/ },
  { name: "N6 資料庫檢查不用 strict", edits: [["server/schema.sql", "'strict $.* ? (@.type() != \"number\" || @ != @.floor() || @ < 1 || @ > $version)'", "'$.* ? (@.type() != \"number\" || @ < 1 || @ > $version)'"]], file: rh, filter: "升級不回填|舊資料不合格時遷移失敗", fails: ["升級不回填", "舊資料不合格時遷移失敗"], reason: /.+/ },
];
