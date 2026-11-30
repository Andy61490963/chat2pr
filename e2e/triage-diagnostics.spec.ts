import { expect, test } from "@playwright/test";
import { group, mockDashboard } from "./dashboard-fixture";

const failure = {
  sourceImagesWithBytes: 11, sourceImageBytes: 3300000,
  at: "2026-11-30T04:09:00Z", batchId: "12345678-1234-4123-8123-123456789abc",
  elapsedMs: 120300, stage: "validate", code: "missing_sources",
  sources: { text: 9, image: 11, document: 4, other: 0 }, suppliedImages: 6, imageBytes: 1800000,
  documentTexts: 0, omittedByCount: 5, omittedByBytes: 0,
  missing: { text: 1, image: 1, document: 1, other: 0 },
  raw: "虛構需求春季印表機 虛構機台藍圖 虛構模型輸出松果 ExampleToken310",
};
const stopped = { ...group, triage_failures: 3, triage_error: "需求辨識失敗", triage_pending: 24,
  triage_recent: [failure], triage_last_stop: failure };
const reading = { name: "triage", ok: false,
  detail: "判讀額度暫停（429）。1 個群組停止判讀，共 24 則訊息等待。模型漏判來源訊息。請查看漏判的來源類型與數量。手動重新辨識可能成功，也可能再次漏判。",
  checked_at: failure.at };

for (const width of [375, 1440]) {
  test(`鍵盤檢視群組停止原因、等待數與批次，系統頁並列額度暫停（${width}px）`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mockDashboard(page, { state: { groups: [stopped], health: [reading] } });
    let retries = 0;
    await page.route("**/api/groups/*/retry", route => { retries++; return route.fulfill({ json: { ok: true } }); });
    await page.goto("/groups");
    await page.getByRole("button", { name: new RegExp(group.name) }).press("Enter");
    const sheet = page.getByRole("dialog");
    await expect(sheet.getByText("模型漏判來源訊息", { exact: true }).first()).toBeVisible();
    await expect(sheet.getByText(/24 則訊息等待/)).toBeVisible();
    await expect(sheet.getByText(/手動重新辨識可能成功，也可能再次漏判/)).toBeVisible();
    const history = sheet.getByText("最近失敗紀錄", { exact: true });
    await history.press("Enter");
    await expect(sheet.getByText(failure.batchId, { exact: true }).last()).toBeVisible();
    await expect(sheet.locator("details[open]").getByText(/文字 1、圖片 1、文件 1/)).toBeVisible();
    await expect(sheet).not.toContainText(/虛構需求春季印表機|虛構機台藍圖|虛構模型輸出松果|ExampleToken310/);
    await expect(sheet.locator("details[open]")).toContainText("3,300,000 位元組");
    expect(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const retry = sheet.getByRole("button", { name: "重新辨識", exact: true });
    if (width === 375) expect(await retry.evaluate(el => (el as HTMLElement).offsetHeight)).toBeGreaterThanOrEqual(44);
    await history.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`群組停止原因-${width}.png`) });
    expect(retries).toBe(0);
    await retry.press("Enter");
    await expect.poll(() => retries).toBe(1);
    await page.goto("/system?tab=execution");
    const panel = page.getByRole("region", { name: "群組停止判讀" });
    await expect(panel).toContainText("1 個群組");
    await expect(panel).toContainText("24 則");
    await expect(panel).toContainText("模型漏判來源訊息");
    await expect(panel).toContainText("429");
    await panel.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`系統停止判讀-${width}.png`) });
    await expect(page.locator("body")).not.toContainText(/虛構需求春季印表機|虛構機台藍圖|虛構模型輸出松果|ExampleToken310/);
  });
}

for (const width of [375, 1440]) {
  test(`鍵盤檢視訂閱拒絕、圖片差異與輸出欄位（${width}px）`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const { missing, ...batch } = failure;
    const upstream = { ...batch, stage: "model", code: "upstream_failure", upstreamKind: "upstream_invalid_request",
      upstreamStatus: 400, exitCode: 1, oomKilled: false };
    const observations = { ...batch, code: "image_observations", observations: { missing: 0, extra: 5, duplicate: 0 }, retrievalOmittedByCount: 3 };
    const invalid = { ...batch, code: "invalid_output", outputProblem: "fields", schemaIssues: [{ field: "decisions", code: "too_big" }],
      decisionCount: 24, decisionLimit: 20 };
    await mockDashboard(page, { state: { groups: [{ ...stopped, triage_last_stop: upstream, triage_recent: [upstream,
      { ...observations, batchId: "example2" }, { ...invalid, batchId: "example3" }] }] } });
    await page.goto("/groups");
    await page.getByRole("button", { name: new RegExp(group.name) }).press("Enter");
    const sheet = page.getByRole("dialog");
    await expect(sheet.getByText(/訂閱上游不接受.*上游 HTTP 400/).first()).toBeVisible();
    await sheet.getByText("最近失敗紀錄", { exact: true }).press("Enter");
    const details = sheet.locator("details[open]");
    for (const item of ["工作結束碼 1", "記憶體不足終止：否",
      "圖片觀察漏掉 0 筆、多出 5 筆、重複 0 筆", "來源圖片受張數上限省略 5 張", "檢索圖片受張數上限省略 3 張",
      "判讀決定：超過上限", "共 24 個決定，上限 20 個"]) await expect(details).toContainText(item);
    await expect(sheet).not.toContainText(/ExampleToken310|虛構模型輸出/);
    expect(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await details.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`判讀失敗明細-${width}.png`) });
  });
}

test("群組判讀遇到訂閱額度上限時說明何時手動重新辨識", async ({ page }) => {
  const quota = { ...failure, stage: "model", code: "upstream_failure", upstreamKind: "quota" };
  await mockDashboard(page, { state: { groups: [{ ...stopped, triage_last_stop: quota, triage_recent: [quota] }] } });
  await page.goto("/groups");
  await page.getByRole("button", { name: new RegExp(group.name) }).press("Enter");
  await expect(page.getByRole("dialog").getByText(/額度恢復後再手動重新辨識/)).toBeVisible();
});

test("引擎離線時顯示執行器狀態與連線代碼", async ({ page }) => {
  const { missing, ...batch } = failure;
  const engine = { ...batch, stage: "model", code: "service_unavailable", runnerStatus: 500, connectionCode: "ENOENT" };
  await mockDashboard(page, { state: { groups: [{ ...stopped, triage_last_stop: engine, triage_recent: [engine] }] } });
  await page.goto("/groups");
  await page.getByRole("button", { name: new RegExp(group.name) }).press("Enter");
  await expect(page.getByRole("dialog").getByText(/執行器 HTTP 500，連線代碼 ENOENT/).first()).toBeVisible();
});

test("舊群組停止時說明當時沒有保留原因，不顯示猜測", async ({ page }) => {
  await mockDashboard(page, { state: { groups: [{ ...stopped, triage_recent: [], triage_last_stop: null }] } });
  await page.goto("/groups");
  await page.getByRole("button", { name: new RegExp(group.name) }).press("Enter");
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText("當時沒有保留原因", { exact: true })).toBeVisible();
  await expect(sheet.getByText(/模型漏判|圖片過多|服務逾時/)).toHaveCount(0);
  await expect(sheet.getByRole("button", { name: "重新辨識" })).toBeEnabled();
});
