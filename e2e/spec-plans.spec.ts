import { test, expect } from "@playwright/test";
import {
  mockDashboard,
  meetingPickList,
  project,
  group,
} from "./dashboard-fixture";
import type { SpecPlan } from "../shared/spec-plan";

for (const width of [1440, 375]) {
  test(`${width}px 從清單規劃、鍵盤調整、過期重試與捨棄`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const list = meetingPickList;
    const items = list.items
      .slice(0, 2)
      .map((i) => ({
        ...i,
        summary: i.title,
        sourceIds: ["範例文件"],
        risks: i.riskReasons,
        missing: [],
        acceptance: [{ id: i.id + "/1", text: "可核對" + i.title }],
      }));
    let plan: SpecPlan = {
      id: "exampleplan",
      version: 1,
      groupId: group.id,
      target: {
        projectId: project.id,
        branch: "main",
        configVersion: project.config_version,
        bindingVersion: group.binding_version!,
      },
      baseSha: "a".repeat(40),
      selection: { kind: "list", id: list.id, version: list.version },
      status: "planning",
      detail: "",
      items,
      steps: [],
      gaps: [],
      invalidItems: [],
      exclusions: {},
    };
    await mockDashboard(page, { state: { tasks: [], pickLists: [list] } });
    await page.route("**/api/spec-plans", async (r) => {
      expect(r.request().postDataJSON()).toEqual({
        groupId: group.id,
        source: plan.selection,
        target: plan.target,
      });
      await r.fulfill({ json: plan });
    });
    await page.route("**/api/spec-plans/exampleplan", async (r) => {
      if (r.request().method() === "POST") {
        const body = r.request().postDataJSON();
        expect(body.version).toBe(plan.version);
        if (body.action === "edit") {
          expect(body.order.map((s: { key: string }) => s.key)).toEqual([
            "s1",
            "s0",
          ]);
          plan = {
            ...plan,
            version: plan.version + 1,
            steps: plan.steps.toReversed(),
          };
        } else if (body.action === "retry") {
          expect(body.target).toEqual(plan.target);
          plan = {
            ...plan,
            version: plan.version + 1,
            status: "planning",
            steps: [],
            detail: "",
          };
        } else {
          expect(body.action).toBe("discard");
          plan = { ...plan, version: plan.version + 1, status: "discarded" };
        }
      }
      await r.fulfill({ json: plan });
    });
    await page.goto("/");
    await page
      .getByRole("list", { name: "待決策佇列" })
      .getByRole("button", { name: new RegExp(list.items[0].title) })
      .click();
    await page.getByRole("button", { name: "整理成計畫", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "規格計畫草稿" });
    await expect(dialog.getByLabel("目標分支")).toHaveValue("main");
    await dialog
      .getByRole("button", { name: "確認專案與分支，開始規劃" })
      .click();
    await expect(dialog.getByText("規劃中", { exact: true })).toBeVisible();
    plan = {
      ...plan,
      version: 2,
      status: "ready",
      steps: items.map((i, n) => ({
        key: "s" + n,
        title: i.title,
        summary: i.summary,
        reason: "獨立調整，依排程順序",
        batch: 1,
        itemIds: [i.id],
        covers: [i.acceptance[0].id],
        sourceIds: i.sourceIds,
        risks: i.risks,
      })),
    };
    await dialog.getByRole("button", { name: "重新整理草稿" }).click();
    await expect(dialog.getByText("可檢查", { exact: true })).toBeVisible();
    await expect(dialog.getByText("目前只能檢查，尚未開始修改")).toBeVisible();
    await expect(dialog.getByRole("button", { name: /核准|派工/ })).toHaveCount(
      0,
    );
    await page.evaluate(() =>
      Promise.all(
        document.getAnimations().map((a) => a.finished.catch(() => {})),
      ),
    );
    await page.screenshot({
      path: info.outputPath("規格計畫草稿-" + width + ".png"),
    });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    const up = dialog.getByRole("button", { name: "上移 " + items[1].title });
    expect(
      await up.evaluate((b) => (b instanceof HTMLElement ? b.offsetHeight : 0)),
    ).toBeGreaterThanOrEqual(44);
    await up.focus();
    await page.keyboard.press("Enter");
    await dialog.getByRole("button", { name: "儲存調整" }).click();
    await expect(
      dialog.getByRole("heading", { name: items[1].title, exact: true }),
    ).toBeVisible();
    plan = {
      ...plan,
      version: 4,
      status: "stale",
      detail: "來源已更新，請重新規劃。",
    };
    await dialog.getByRole("button", { name: "重新整理草稿" }).click();
    await expect(dialog.getByText("已過期", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "重新規劃", exact: true }).click();
    await dialog
      .getByRole("button", { name: "確認專案與分支，開始規劃" })
      .click();
    await expect(dialog.getByText("規劃中", { exact: true })).toBeVisible();
    plan = {
      ...plan,
      version: 6,
      status: "failed",
      detail: "規劃結果格式不完整，請重新規劃。",
    };
    await dialog.getByRole("button", { name: "重新整理草稿" }).click();
    await expect(dialog.getByText("規劃失敗", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "捨棄草稿", exact: true }).click();
    await page
      .getByRole("dialog", { name: "捨棄這份草稿？" })
      .getByRole("button", { name: "確認捨棄" })
      .click();
    await expect(dialog).toHaveCount(0);
    expect(plan.status).toBe("discarded");
  });
}
