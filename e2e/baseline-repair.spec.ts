import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Task } from "../shared/types";
import { detail, mockDashboard, task } from "./dashboard-fixture";

// 失敗說明照 server/failure.ts 的 failureNotice 格式；專案與測試名稱都是虛構的。
const failed: Task = {
  ...task,
  id: "66666666-6666-4666-8666-666666666666",
  title: "修正範例庫存數量",
  mode: "change",
  status: "failed",
  target_branch: "main",
  last_error: [
    "專案問題（執行測試階段）：還沒修改前，目標分支本身就建置或測試失敗。",
    "錯誤重點：失敗的測試（共 2 個）：",
    "1. Demo.Shop.Tests.StockTests.Reserve_ShouldLock：Assert.Equal() Failure: Values differ",
    "2. Demo.Shop.Tests.StockTests.Release_ShouldUnlock：找不到虛構庫存 B-002",
    "上次通過是 1111111，之後目標分支有 3 個新 commit：https://github.com/demo/shop/compare/1111111...2222222",
    "建議：在看板按「請 AI 修好目標分支」建立修復任務（仍要人工核准），或自行修好目標分支的建置與測試（或改用其他分支）後再到看板重試。",
  ].join("\n"),
};
const repair: Task = {
  ...task,
  id: "77777777-7777-4777-8777-777777777777",
  title: "修復目標分支 main",
  mode: "change",
  status: "awaiting_approval",
  target_branch: "main",
  baseline_repair: true,
  last_error: null,
  summary: "目標分支「main」在修改前就有建置或測試沒有通過，請找出原因並修好。",
};

for (const width of [1280, 375]) {
  test(`基底失敗顯示失敗的測試，並可請 AI 修好目標分支（${width}px）`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 900 });
    await mockDashboard(page, {
      state: { tasks: [failed] },
      routes: {
        [`/api/tasks/${failed.id}`]: { ...detail, task: failed, queue: null },
        [`/api/tasks/${repair.id}`]: { ...detail, task: repair, queue: null },
      },
    });
    let posted = 0;
    await page.route(`**/api/tasks/${failed.id}/baseline-repair`, (route) => {
      posted++;
      return route.fulfill({ json: repair });
    });
    await page.goto(`/tasks?task=${failed.id}`);
    const drawer = page.getByRole("dialog", { name: failed.title });
    await expect(
      drawer.getByText(
        /Demo\.Shop\.Tests\.StockTests\.Release_ShouldUnlock：找不到虛構庫存 B-002/,
      ),
    ).toBeVisible();
    await expect(
      drawer.getByRole("link", { name: /compare\/1111111/ }),
    ).toBeVisible();
    const fix = drawer.getByRole("button", { name: "請 AI 修好目標分支" });
    await expect(fix).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
    const { violations } = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .analyze();
    expect(violations).toEqual([]);
    await fix.click();
    expect(posted).toBe(1);
    const opened = page.getByRole("dialog", { name: repair.title });
    await expect(
      opened.getByText("修復目標分支", { exact: true }),
    ).toBeVisible();
    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
    const repaired = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .analyze();
    expect(repaired.violations).toEqual([]);
  });
}

test("審查缺少證據時主要操作是補充需求，重試是次要操作", async ({page}) => {
  const evidence = {...failed, last_error:[
    "系統問題（獨立審查階段）：缺少必要的系統證據，未發布。",
    "錯誤重點：目前沒有逐項報告",
    "建議：目前系統無法提供逐項報告；請補充需求並調整這項驗收條件，或自行驗收。也可以按「重試」重新測試並審查。",
  ].join("\n")};
  await mockDashboard(page, {state:{tasks:[evidence]},routes:{
    [`/api/tasks/${evidence.id}`]:{...detail,task:evidence,queue:null},
  }});
  await page.goto(`/tasks?task=${evidence.id}`);
  const drawer=page.getByRole("dialog",{name:evidence.title});
  const retry=drawer.getByRole("button",{name:"重試",exact:true});
  const amend=drawer.getByRole("button",{name:"補充需求",exact:true});
  await expect(amend).toHaveAttribute("data-variant","default");
  await expect(retry).toHaveAttribute("data-variant","outline");
  await expect(retry).toBeEnabled();
  let action:unknown;
  await page.route(`**/api/tasks/${evidence.id}/actions`,route=>{
    action=route.request().postDataJSON();
    return route.fulfill({json:{...evidence,status:"queued"}});
  });
  await amend.click();
  await expect(drawer.locator("#amend-summary")).toBeVisible();
  await retry.click();
  await expect.poll(()=>action).toMatchObject({action:"retry",version:evidence.version});
});

test("有等待原因時，審查缺證仍以補充需求為主；補充後的版本列出原因", async ({page}) => {
  const evidence = {...failed, review_holds:{branch:1}, last_error:[
    "系統問題（獨立審查階段）：缺少必要的系統證據，未發布。",
    "錯誤重點：目前沒有逐項報告",
    "建議：目前系統無法提供逐項報告；請補充需求並調整這項驗收條件，或自行驗收。也可以按「重試」重新測試並審查。",
  ].join("\n")};
  const amended = {...evidence, id:"88888888-8888-4888-8888-888888888888", status:"awaiting_approval" as const, version:2, last_error:null};
  await mockDashboard(page, {state:{tasks:[evidence, amended]},routes:{
    [`/api/tasks/${evidence.id}`]:{...detail,task:evidence,queue:null},
    [`/api/tasks/${amended.id}`]:{...detail,task:amended,queue:null},
  }});
  await page.goto(`/tasks?task=${evidence.id}`);
  const drawer=page.getByRole("dialog",{name:evidence.title});
  await expect(drawer.getByRole("button",{name:"補充需求",exact:true})).toHaveAttribute("data-variant","default");
  await expect(drawer.getByRole("button",{name:"重試",exact:true})).toHaveAttribute("data-variant","outline");
  await page.goto(`/tasks?task=${amended.id}`);
  const review=page.getByRole("dialog",{name:amended.title});
  await expect(review.getByRole("list",{name:"風險與待確認事項"})).toContainText("目標分支尚未明確指定（第 1 版起）");
});
