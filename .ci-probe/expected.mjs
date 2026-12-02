// 預期結果。main（e3339ca）沒有 review_holds 欄位，所以 holds 一律是「沒有欄位」。
// 只比對列出的欄位；code=1 代表沒有再核准就執行了一次。
const run = { code: 1, after: "answered" }, wait = { code: 0, after: "awaiting_approval" };
const reasons = ["類型改變", "分支不明", "附件讀不到", "來源需要確認"];
const both = (value) => ({ main: value, head: value });
export const expected = {};
const add = (key, main, head = main) => { expected[key] = { main, head }; };
for (const r of [...reasons, "沒有原因"]) add(`E|直接回答|${r}`, run);
add("E|直接回答|不知道", run, wait);
// 補問例外：指定同一專案升版後仍能沿用許可；main 也一樣，這裡確認 0ecaf4e 是否擋住。
for (const r of [...reasons, "沒有原因"]) add(`E|指定同一專案後回答|${r}`, run);
add("E|指定同一專案後回答|不知道", run, wait);
for (const c of ["改接", "修改假設", "換類型兩次", "選分支", "換專案", "專案設定變更", "來源撤回", "兩個問題"]) add(`E|${c}後回答|分支不明`, wait);
add("E|第二次補問後的一般補充|分支不明", run, wait);
// 核准次數
add("W|建議專案證據不足，沒有分支名稱，換專案", run, wait);
add("W|建議專案證據不足，建議預設分支，換專案", run, wait);
add("W|建議專案證據不足，沒有分支名稱，同專案", wait);
add("W|建議專案證據不足，建議預設分支，同專案", run, wait);
add("W|建議專案證據不足，預設分支，換專案", run);
add("W|沒有專案，分支機構", run, wait);
add("W|沒有專案，模型聲稱明確", run, wait);
add("W|沒有專案，只寫分支名稱", run);
add("W|否定分支但模型聲稱明確", { ...run, target: "develop" });
add("W|看板改成查詢後補充", run, wait);
add("W|語音被列為來源", run, wait);
add("W|明確指定後補齊，沒有引用", wait);
add("W|明確指定後補齊，明確引用", { ...run, target: "develop" });
add("W|沒有原因，成員換專案", run);
add("W|既有問題，明確分支因換專案遺失", { ...run, target: "main" });
add("W|既有問題，明確分支因儲存庫接回遺失", { ...run, target: "main" });
add("P|沿用預設", { holds: "沒有欄位" }, { holds: { branch: 1 } });
add("P|明確指定", { holds: "沒有欄位" }, { holds: {} });
// 兩個連線
for (const [where, change] of [["discord", "編輯"], ["discord", "撤回"], ["line", "撤回"]])
  for (const which of ["新來源", "舊來源"])
    add(`R|${where}|${change}|${which}`, { blocked: true, merged: "true", ...wait }, { blocked: true, merged: "true", ...wait, holds: { source: 3 } });
add("R|discord|直接改旗標（對照）|新來源", { blocked: true, merged: "true", ...run }, { blocked: true, merged: "true", ...run, holds: {} });
add("R|discord|直接改旗標（對照）|舊來源", { blocked: false, finishedFirst: true, ...run, permit: false }, { blocked: false, finishedFirst: true, ...run, permit: true, holds: {} });
// 看板操作被群組鎖擋住，併入後版本已變，操作得到 409。main 的分支不明會被補充解除，所以最後會執行。
const blockedBy = { blocked: true, merged: "true", operated: "409", tasks: 1, duplicate: 0, failures: 0 };
add("R|看板核准", { ...blockedBy, final: run }, { ...blockedBy, final: wait });
for (const c of ["換類型", "選分支"]) add(`R|看板${c}`, { ...blockedBy, final: run });
// 不拿群組鎖的看板操作先完成：main 直接覆寫，0ecaf4e 回 409 後重新判讀一次。
const first = { finishedFirst: true, operated: "200", tasks: 1, duplicate: 0, failures: 0 };
add("R|看板看板回答", { ...first, merged: "true", first: { answerKept: false }, retries: 0, merges: 1, final: run },
  { ...first, merged: "409", first: { answerKept: true }, retries: 1, merges: 1, final: run });
add("R|看板改成新話題", { ...first, merged: "true", retries: 0, merges: 1, final: run },
  { ...first, merged: "409", retries: 1, merges: 1, final: wait });
add("R|兩個併入", { second: "undefined", calls: 1, ...run }, { second: "undefined", calls: 1, ...wait });
add("C|約束", { '{"branch":1.5}': "42703" }, { '{"branch":null}': "23514", '{"branch":true}': "23514" });
// 修法候選 F01 套用後的預期
export const fixed = {
  ...Object.fromEntries(reasons.map((r) => [`E|指定同一專案後回答|${r}`, wait])),
  "E|指定同一專案後回答|沒有原因": run,
  "E|指定同一專案後回答|不知道": wait,
};
export const upgrade = {
  U2: { 全部不知道: true, 已核准排隊: run, 缺驗收: wait, 有許可的補問: wait, 執行中補問: wait,
    "缺驗收，核准後": "answered", "有許可的補問，核准後": "answered", "執行中補問，核准後": "answered", 舊清單: { code: 200, holds: null } },
};
export const counts = { "PROBE E": 21, "PROBE W": 16, "PROBE P": 2, "PROBE R": 14, "PROBE C": 1 };
