import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Detail } from "../src/app/shared";
import {
  defaultState, detail, mockDashboard, mockInboxReview, reviewWorkbenchFixture, unsentImageBlockers,
} from "./dashboard-fixture";

const reason = "有 1 張圖片沒有交給 AI。";
const next =
  "請先結束這題，再請成員重新送出完整文字和最多 6 張圖片（合計 30 MB 以內）；需要更多圖片時，請拆成獨立需求。";
const approveName = /確認專案與分支並核准修改/;

test.use({ reducedMotion: "reduce" });

function watchWrites(page: Page) {
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.startsWith("/api/tasks/"))
      writes.push(request.url());
  });
  return writes;
}

async function reply(page: Page, task: Detail["task"], change: Partial<Detail>) {
  const base = reviewWorkbenchFixture().details.get(task.id)!;
  await page.route(`**/api/tasks/${task.id}`, (route) => route.fulfill({ json: { ...base, task, ...change } }));
}

/** 畫面上只有「結束任務」是實心主按鈕。 */
async function expectEndIsOnlyPrimary(scope: Locator) {
  const primary = scope.locator("[data-slot=button][data-variant=default]");
  await expect(primary).toHaveText(["結束任務"]);
}

/** 停用時仍能用鍵盤聚焦並讀到原因，但按了不會送出。 */
async function expectBlocked(button: Locator) {
  await expect(button).toHaveAttribute("aria-disabled", "true");
  await expect(button).toHaveAccessibleDescription(new RegExp(`${reason}.*${next}`));
  await button.focus();
  await expect(button).toBeFocused();
  for (const key of ["Enter", "Space", "Alt+Enter"]) await button.press(key);
}

for (const width of [1440, 375]) {
  test(`圖片沒有交給 AI 時核准停用，說明原因與下一步，仍可結束任務（${width}px）`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    const { tasks: [task] } = await mockInboxReview(page);
    await reply(page, task, { imageBlockers: unsentImageBlockers });
    const writes = watchWrites(page);
    await page.goto(`/?review=${task.id}`);
    const review = width === 375 ? page.getByRole("dialog") : page.getByRole("region", { name: "審核面板" });
    const notice = review.getByRole("region", { name: "圖片問題" });
    await expect(notice).toContainText(reason);
    await expect(notice).toContainText(next);
    await expect(notice).not.toContainText(/重試|修改這|不是給 AI|還沒定案/);
    await expect(review.getByText("結束這題並重新送出", { exact: true })).toBeVisible();

    const approve = review.getByRole("button", { name: approveName });
    await expectBlocked(approve);
    await approve.click({ force: true });

    const end = review.getByRole("button", { name: /^結束任務/ });
    await expect(end).toBeEnabled();
    await expectEndIsOnlyPrimary(review);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (width === 375)
      for (const button of [approve, end]) {
        const size = await button.evaluate((node: HTMLElement) => [node.offsetWidth, node.offsetHeight]);
        expect(Math.min(...size)).toBeGreaterThanOrEqual(44);
      }
    await page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)));
    const { violations } = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    expect(violations).toEqual([]);

    await end.press("Enter");
    await expect(page.getByRole("dialog", { name: "結束任務？" })).toBeVisible();
    expect(writes).toEqual([]);
  });
}

for (const width of [1440, 375])
  test(`有圖片問題又有補問時，只有結束任務是主按鈕，回答改為次要（${width}px）`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    const { tasks } = await mockInboxReview(page);
    const task = tasks[1];
    expect(task.question).not.toBeNull();
    await reply(page, task, { imageBlockers: unsentImageBlockers });
    const writes = watchWrites(page);
    await page.goto(`/?review=${task.id}`);
    const review = width === 375 ? page.getByRole("dialog") : page.getByRole("region", { name: "審核面板" });
    await expect(review.getByRole("region", { name: "圖片問題" })).toContainText(next);
    await expect(review.getByText("結束這題並重新送出", { exact: true })).toBeVisible();
    await expectEndIsOnlyPrimary(review);

    const question = review.getByRole("region", { name: "需要你補充" });
    await expect(question).toContainText("回答會保存在這題，但圖片問題還在，這題不會開始執行。");
    await expect(question).not.toContainText("直接繼續");
    const answer = review.getByRole("button", { name: "回答問題" });
    await answer.press("Enter");
    const field = review.getByRole("textbox", { name: "回答這個問題" });
    await expect(field).toBeFocused();
    await field.fill("十月");
    await expect(review.getByRole("button", { name: "送出回答" })).toBeEnabled();
    await field.fill("");

    const end = review.getByRole("button", { name: "結束任務" });
    if (width === 375)
      for (const button of [end, answer]) {
        const size = await button.evaluate((node: HTMLElement) => [node.offsetWidth, node.offsetHeight]);
        expect(Math.min(...size)).toBeGreaterThanOrEqual(44);
      }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)));
    const { violations } = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    expect(violations).toEqual([]);
    // 鍵盤的主要決定也會開啟結束任務的確認，不會送出回答或核准。
    await end.press("Alt+Enter");
    await expect(page.getByRole("dialog", { name: "結束任務？" })).toBeVisible();
    expect(writes).toEqual([]);
  });

test("任務抽屜的採用方案、重試與提高預算後再試都停用", async ({ page }) => {
  const [task] = reviewWorkbenchFixture().tasks;
  const base = reviewWorkbenchFixture().details.get(task.id)!;
  const states: [Partial<Detail["task"]>, RegExp][] = [
    [{ suggestions: [{ label: "方案一", summary: "改寬", acceptance: ["欄寬為 360px"] }] }, /採用方案 1/],
    [{ status: "failed", last_error: `需求問題（準備環境階段）：${reason}\n建議：${next}` }, /^重試/],
    [{ status: "budget_wait", last_error: "API 模式預估額度不足" }, /立即再試/],
  ];
  const writes = watchWrites(page);
  for (const [change, name] of states) {
    const current = { ...task, ...change };
    await mockDashboard(page, {
      state: { tasks: [current], settings: { ...defaultState.settings, ai_mode: "api" } },
      routes: { [`/api/tasks/${task.id}`]: { ...detail, ...base, task: current, imageBlockers: unsentImageBlockers } },
    });
    await page.goto(`/tasks?task=${task.id}`);
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByRole("region", { name: "圖片問題" })).toContainText(reason);
    await expectBlocked(drawer.getByRole("button", { name }));
    await expect(drawer.getByRole("button", { name: /^結束任務/ })).toBeEnabled();
    await expectEndIsOnlyPrimary(drawer);
  }
  expect(writes).toEqual([]);
});

test("列上快速核准重讀到圖片問題時，開啟面板說明，不送出核准", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { tasks } = await mockInboxReview(page);
  const current = tasks[3];
  await reply(page, current, { imageBlockers: unsentImageBlockers });
  const writes = watchWrites(page);
  await page.goto("/");
  const row = page.getByRole("list", { name: "待決策佇列" }).getByRole("listitem")
    .filter({ has: page.getByText(current.title, { exact: true }) });
  await row.getByRole("button", { name: "核准修改", exact: true }).click();
  const review = page.getByRole("region", { name: "審核面板" });
  await expect(review.getByRole("heading", { name: current.title })).toBeVisible();
  await expect(review.getByRole("alert")).toHaveText(`尚未核准。${reason}${next}`);
  await expect(row.getByRole("button", { name: "查看", exact: true })).toBeVisible();
  expect(writes).toEqual([]);
});

test("載入後圖片才失效時，原樣顯示伺服器的 409 原因", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const { tasks: [task] } = await mockInboxReview(page);
  const error = `有 1 張圖片不能使用（圖片已到期）。${next}`;
  await page.route(`**/api/tasks/${task.id}/actions`, (route) => route.fulfill({ status: 409, json: { error } }));
  await page.goto(`/?review=${task.id}`);
  const review = page.getByRole("dialog");
  const approve = review.getByRole("button", { name: approveName });
  await expect(approve).toBeEnabled();
  await approve.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: error }).first()).toHaveText(error);
  await expect(page.getByRole("status").filter({ hasText: /已.*核准/ })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});
