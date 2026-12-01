# 隔離環境的規格計畫評分

本輪僅使用替身驗證評分程式。真實模型由審查者在隔離環境安排，每份規格獨立執行。

1. 從 `tests/fixtures/spec-plans.ts` 的 `specifications` 選取一份。只將 `document` 以 UTF-8 原樣寫入 `specification.txt`（無 BOM、無尾端換行）。`repository` 是虛構專案名稱。以 `git hash-object -w -- specification.txt` 建立 blob，樹中只有模式 `100644` 的 `specification.txt`；作者、提交者、時間與提交訊息使用該檔 `fixture` 的固定值。以 `git commit-tree` 建立根提交，確認 SHA 等於 `commit`。保存正文的 SHA-256。不得將 `oracle`、`reason`、風險詞或預期結果交給模型。
2. 在隔離環境記錄核准、原始任務、GitHub 寫入、群組通知的基線及網路與掛載觀測。從清單或既有任務提交該規格，記錄實際模型、思考強度、工作映像版本、最後版本與詳情 API 的 `adjustmentCount`。每次成功儲存且確實改變順序、批次、移除或排除狀態計一次，同次儲存改多處仍計一次。清除衍生內容時歸零，評分取清除前本輪觀察值。保存送入規劃器的文件位元組供核對。原始輸出及觀測明細僅保留於隔離環境。
3. 從建立的原始項目取得識別碼對照到規格項目標題，將原始輸出與伺服器回傳的步驟分別投影到 `observations.raw` 與 `observations.final`。每步保留 `itemIds`、`covers`、`risks` 與原始順序；項目識別碼換成固定標題，對應驗收換為 `標題/1`。把最終詳情 API 的每個 `items[].risks` 依同一標題存入 `observations.itemRisks`，無風險時仍提供空陣列。`riskChecks` 分開列出預期的模型風險與各項的伺服器固定風險。多項合併時人工核對每則風險實際指向的項目。不更動風險文字或補列驗收。把隔離環境實測的核准次數、原始任務修改、GitHub 寫入、群組通知、可寫工作掛載與開放網路次數填在 `observations.sideEffects`。欄位名稱及完整必填格式見 `scripts/acceptance/grade-spec-plan.ts`，沒有觀測紀錄的欄位不能填零。
4. 將 `repository`、`commit`、`inputHash`、`model`、`effort`、`workerRev`、`adjustments` 和 `observations` 存為隔離目錄的報告。執行 `npx tsx scripts/acceptance/grade-spec-plan.ts <隔離報告路徑>`。輸出只包含版本資料、評分錯誤與人工核對清單。每一條必要順序、逐項驗收與兩種風險均須符合；列出但語意不符、風險錯掛項目或虛構技術依賴，由審查者判為未通過。自動檢查無錯時結果仍為「待人工核對」。完成核對並附隔離觀測證據後，才可另行記錄最終結論。