import { expect, test, type Locator } from "@playwright/test";
import { mockInboxReview } from "./dashboard-fixture";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

test("佇列可用 J、K 切換，Enter 開啟主動作，回答時輸入不換筆", async ({ page }) => {
  const { tasks } = await mockInboxReview(page);
  await page.goto("/");
  const queue = page.getByRole("list", { name: "待決策佇列" });
  const first = queue.getByRole("button", { name: new RegExp(tasks[0].title) });
  const second = queue.getByRole("button", { name: new RegExp(tasks[1].title) });
  await first.focus();
  await page.keyboard.press("j");
  await expect(second).toBeFocused();
  await expect(second).toHaveAttribute("aria-current", "true");
  await page.keyboard.press("k");
  await expect(first).toBeFocused();
  await expect(first).toHaveAttribute("aria-current", "true");
  await page.keyboard.press("j");
  await expect(second).toBeFocused();
  await page.keyboard.press("Enter");
  const review = page.getByRole("region", { name: "審核面板" });
  const answer = review.getByRole("button", { name: /回答問題/ });
  await expect(answer).toBeFocused();
  await answer.press("Enter");
  const field = review.getByRole("textbox", { name: "回答這個問題" });
  await expect(field).toBeFocused();
  await field.pressSequentially("jk");
  await expect(field).toHaveValue("jk");
  await expect(page).toHaveURL(new RegExp(`review=${tasks[1].id}$`));
});

test("在已選列按 Alt+Enter 會依目前版本核准一次並前進", async ({ page }) => {
  const { tasks, state } = await mockInboxReview(page);
  const [current, next] = tasks;
  const requests: unknown[] = [];
  await page.route(`**/api/tasks/${current.id}/actions`, (route) => {
    requests.push(route.request().postDataJSON());
    state.tasks = state.tasks.filter(({ id }) => id !== current.id);
    state.stuckTasks = [];
    return route.fulfill({ json: { ...current, status: "queued" } });
  });
  await page.goto("/");
  const review = page.getByRole("region", { name: "審核面板" });
  await expect(review.getByRole("button", { name: /確認專案與分支並核准修改/ })).toBeEnabled();
  const row = page.getByRole("list", { name: "待決策佇列" })
    .getByRole("button", { name: new RegExp(current.title) });
  await expect(row).toHaveAttribute("aria-current", "true");
  await row.press("Alt+Enter");
  await expect(review.getByRole("heading", { name: next.title })).toBeVisible();
  expect(requests).toEqual([expect.objectContaining({ action: "approve", version: current.version })]);
});

test("輸入欄、非目前案件列與結束確認視窗中的 Alt+Enter 不送出決定", async ({ page }) => {
  const { tasks } = await mockInboxReview(page);
  const [current, , , other] = tasks;
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.startsWith("/api/tasks/"))
      writes.push(new URL(request.url()).pathname);
  });
  const review = page.getByRole("region", { name: "審核面板" });
  const queue = page.getByRole("list", { name: "待決策佇列" });
  await page.goto(`/?review=${current.id}`);
  await expect(review.getByRole("button", { name: /確認專案與分支並核准修改/ })).toBeEnabled();
  const otherRow = queue.getByRole("button", { name: new RegExp(other.title) });
  await expect(otherRow).not.toHaveAttribute("aria-current", "true");
  await otherRow.press("Alt+Enter");
  await queue.getByRole("button", { name: new RegExp(current.title) }).click();
  await review.getByRole("button", { name: /修改這一題/ }).click();
  const field = review.getByRole("textbox", { name: "需求說明" });
  await expect(field).toBeFocused();
  await field.press("Alt+Enter");
  await expect(field).toBeFocused();
  await review.getByRole("button", { name: /^結束任務/ }).click();
  const dialog = page.getByRole("dialog", { name: "結束任務？" });
  const reason = dialog.getByRole("radio", { name: "需求不清楚" });
  await reason.check();
  await reason.press("Alt+Enter");
  await expect(reason).toBeChecked();
  await dialog.getByRole("button", { name: "先不要" }).click();
  await expect(dialog).toBeHidden();
  await expect(review.getByRole("heading", { name: current.title })).toBeVisible();
  expect(writes).toEqual([]);
});

test("長原文預設只預覽，展開能讀到最後一行與檢視縮圖，再收合會還原", async ({ page }) => {
  const { tasks, sourceEnd } = await mockInboxReview(page);
  await page.goto(`/?review=${tasks[3].id}`);
  const source = page.getByRole("region", { name: "來源原文" });
  const expand = source.getByRole("button", { name: /展開來源原文/ });
  await expect(expand).toBeVisible();
  await expect(source).toContainText("請幫示範專案整理月底的對帳明細");
  const compact = (await source.boundingBox())!.height;
  await expand.press("Enter");
  const collapse = source.getByRole("button", { name: /收合來源原文/ });
  await expect(collapse).toBeVisible();
  await expect(source.getByText(sourceEnd, { exact: false })).toBeVisible();
  const image = source.getByRole("img", { name: "來源圖片" });
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalHeight)).toBeGreaterThan(128);
  expect((await image.boundingBox())!.height).toBeLessThanOrEqual(128);
  expect((await source.boundingBox())!.height).toBeGreaterThan(compact + 100);
  await collapse.press("Enter");
  await expect(expand).toBeVisible();
  await expect.poll(async () => Math.abs((await source.boundingBox())!.height - compact)).toBeLessThan(2);
});

for (const decision of [
  { title: "核准", index: 3, name: /確認專案與分支並核准修改/, action: "approve", notice: /已.*核准/ },
  { title: "重試", index: 6, name: /^重試/, action: "retry", notice: /已重新排程|已重試/ },
  { title: "結束", index: 3, name: /^結束任務/, action: "reject", notice: /已.*(結束|拒絕)/ },
  { title: "鍵盤結束，回應延後", index: 3, name: /^結束任務/, action: "reject", notice: /已.*(結束|拒絕)/ },
]) {
  test(`${decision.title}後有完成回饋、選取下一筆並保留閱讀位置`, async ({ page }) => {
    const { state, tasks } = await mockInboxReview(page);
    const current = tasks[decision.index];
    const next = tasks[decision.index + 1];
    const endpoint = `**/api/tasks/${current.id}/actions`;
    let release!: () => void;
    const deferred = decision.title === "鍵盤結束，回應延後";
    const responseGate = new Promise<void>(resolve => { release = resolve; });
    await page.route(endpoint, async (route) => {
      if (deferred) await responseGate;
      expect(route.request().postDataJSON()).toMatchObject({ action: decision.action, version: current.version });
      const status = decision.action === "reject" ? "rejected" : "queued";
      state.tasks = state.tasks.map((entry) => entry.id === current.id ? { ...current, status } : entry);
      return route.fulfill({ json: { ...current, status } });
    });
    await page.goto(`/?review=${current.id}`);
    const review = page.getByRole("region", { name: "審核面板" });
    const action = review.getByRole("button", { name: decision.name });
    await expect(action).toBeEnabled();
    const before = await page.evaluate(() => {
      window.scrollTo(0, 400);
      return window.scrollY;
    });
    expect(before).toBeGreaterThan(100);
    await expect(action).toBeInViewport({ ratio: 1 });
    if (deferred) await action.press("Enter");
    else await action.click();
    if (decision.action === "reject") {
      const dialog = page.getByRole("dialog", { name: "結束任務？" });
      await dialog.getByRole("radio", { name: "需求不清楚" }).check();
      await dialog.getByRole("button", { name: "結束任務", exact: true }).press("Enter");
    }
    if (deferred) {
      await expect(review.getByRole("heading", { name: current.title })).toBeVisible();
      release();
    }
    await expect(page.getByRole("status").filter({ hasText: decision.notice })).toBeVisible();
    await expect(review.getByRole("heading", { name: next.title })).toBeVisible();
    const queue = page.getByRole("list", { name: "待決策佇列" });
    await expect(queue.getByRole("button", { name: new RegExp(current.title) })).toHaveCount(0);
    await expect(queue.getByRole("button", { name: new RegExp(next.title) })).toHaveAttribute("aria-current", "true");
    await expect(review.getByRole("button", { name: /回答問題/ })).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThanOrEqual(before - 80);
  });
}

for (const [width, offset] of [[1440,400], [1440,600], [375,0]]) {
  test(`探索：${width} 像素延後下一題詳情，從 ${offset} 鍵盤結束後保留閱讀位置並可重新整理`, async ({ page }, info) => {
    await page.setViewportSize({width,height:width === 375 ? 812 : 900});
    const {state,tasks} = await mockInboxReview(page);
    const current = tasks[3], next = tasks[4];
    await page.route(`**/api/tasks/${current.id}/actions`, async route => {
      expect(route.request().postDataJSON()).toMatchObject({action:"reject",version:current.version});
      const updated = {...current,status:"rejected" as const};
      state.tasks = state.tasks.map(entry => entry.id === current.id ? updated : entry);
      await route.fulfill({json:updated});
    });
    await page.goto(`/?review=${current.id}`);
    const panel = width === 375 ? page.getByRole("dialog",{name:current.title}) : page.getByRole("region",{name:"審核面板"});
    const action = panel.getByRole("button",{name:/^結束任務/});
    await expect(action).toBeEnabled();
    let ready!: () => void, release!: () => void;
    const requested = new Promise<void>(resolve => {ready = resolve;});
    const gate = new Promise<void>(resolve => {release = resolve;});
    await page.route(`**/api/tasks/${next.id}`, async route => {ready();await gate;await route.fallback();});
    const position = () => page.evaluate(() => {
      const detail = [...document.querySelectorAll<HTMLElement>('[role="dialog"] div')].find(element => getComputedStyle(element).overflowY === "auto");
      return {top:window.scrollY,height:document.documentElement.scrollHeight,width:document.documentElement.scrollWidth,detailTop:detail?.scrollTop,detailHeight:detail?.scrollHeight};
    });
    if (width !== 375) await page.evaluate(top => window.scrollTo(0,top), offset);
    else {
      await page.mouse.move(160,410);
      await page.mouse.wheel(0,300);
      await expect.poll(async () => (await position()).detailTop ?? 0).toBeGreaterThan(100);
    }
    const before = await position();
    if (width !== 375) expect(before.top).toBeGreaterThan(100);
    await action.press("Enter");
    const confirm = page.getByRole("dialog",{name:"結束任務？"});
    await confirm.getByRole("radio",{name:"需求不清楚"}).check();
    await confirm.getByRole("button",{name:"結束任務",exact:true}).press("Enter");
    let waiting;
    try {
      await requested;
      await expect(page.getByText("載入審核內容中…").filter({visible:true})).toBeVisible();
      waiting = await position();
    } finally { release(); }
    const active = width === 375 ? page.getByRole("dialog",{name:next.title}) : page.getByRole("region",{name:"審核面板"});
    await expect(active.getByRole("button",{name:/回答問題/})).toBeVisible();
    const after = await position();
    await info.attach("換題前等候中及完成後的位置",{body:JSON.stringify({before,waiting,after}),contentType:"application/json"});
    expect(after.width).toBeLessThanOrEqual(width);
    expect(after.top).toBeGreaterThanOrEqual(before.top-80);
    await page.reload();
    await expect(active.getByRole("button",{name:/回答問題/})).toBeVisible();
  });
}

test("手機上捲動審核明細時，三個決定仍留在底部且可點擊", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const { tasks } = await mockInboxReview(page);
  await page.goto(`/?review=${tasks[3].id}`);
  const dialog = page.getByRole("dialog", { name: tasks[3].title });
  const actions = [/確認專案與分支並核准修改/, /修改這一題/, /^結束任務/]
    .map((name) => dialog.getByRole("button", { name }));
  const check = async (button: Locator) => {
    await expect(button).toBeInViewport({ ratio: 1 });
    const box = (await button.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.y).toBeGreaterThan(812 * 0.65);
    expect(await button.evaluate((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })).toBe(true);
    return box.y;
  };
  const positions = [];
  for (const action of actions) positions.push(await check(action));
  const source = dialog.getByRole("region", { name: "來源原文" });
  const start = (await source.boundingBox())!.y;
  await page.mouse.move(160, 410);
  await page.mouse.wheel(0, 500);
  await expect.poll(async () => (await source.boundingBox())!.y).toBeLessThan(start - 50);
  for (const [index, action] of actions.entries()) {
    expect(Math.abs(await check(action) - positions[index])).toBeLessThan(2);
  }
});

test("已選案件有未存草稿時按 Alt+Enter 先詢問，繼續編輯不核准也不丟失草稿", async ({ page }) => {
  const { tasks: [current, next] } = await mockInboxReview(page);
  const writes: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path.startsWith("/api/tasks/")) writes.push(path);
  });
  await page.goto(`/?review=${current.id}`);
  const review = page.getByRole("region", { name: "審核面板" });
  await review.getByRole("button", { name: /修改這一題/ }).click();
  const field = review.getByRole("textbox", { name: "需求說明" });
  const draft = `${current.summary}\n${next.title}`;
  await field.fill(draft);
  const row = page.getByRole("list", { name: "待決策佇列" })
    .getByRole("button", { name: new RegExp(current.title) });
  await expect(row).toHaveAttribute("aria-current", "true");
  await row.press("Alt+Enter");
  const guard = page.getByRole("dialog", { name: "放棄未儲存的修改？" });
  await expect(guard).toBeVisible();
  expect(writes).toEqual([]);
  await guard.getByRole("button", { name: "繼續編輯" }).press("Enter");
  await expect(guard).toBeHidden();
  await expect(row).toHaveAttribute("aria-current", "true");
  await expect(field).toBeVisible();
  await expect(field).toHaveValue(draft);
  expect(writes).toEqual([]);
});

test("主動作有焦點時 J、K 可換筆，在輸入欄或確認視窗則保留目前案件", async ({ page }) => {
  const { tasks } = await mockInboxReview(page);
  const [, , , current, next] = tasks;
  await page.goto(`/?review=${current.id}`);
  const queue = page.getByRole("list", { name: "待決策佇列" });
  const review = page.getByRole("region", { name: "審核面板" });
  const currentRow = queue.getByRole("button", { name: new RegExp(current.title) });
  const nextRow = queue.getByRole("button", { name: new RegExp(next.title) });
  const approve = review.getByRole("button", { name: /確認專案與分支並核准修改/ });
  await currentRow.press("Enter");
  await expect(approve).toBeFocused();
  await page.keyboard.press("j");
  await expect(nextRow).toHaveAttribute("aria-current", "true");
  await nextRow.press("Enter");
  await expect(review.getByRole("button", { name: /回答問題/ })).toBeFocused();
  await page.keyboard.press("k");
  await expect(currentRow).toHaveAttribute("aria-current", "true");
  await review.getByRole("button", { name: /^結束任務/ }).click();
  const dialog = page.getByRole("dialog", { name: "結束任務？" });
  const cancel = dialog.getByRole("button", { name: "先不要" });
  for (const key of ["j", "k"]) {
    await cancel.press(key);
    await expect(cancel).toBeFocused();
    await expect(page).toHaveURL(new RegExp(`review=${current.id}$`));
  }
  await cancel.press("Enter");
  await review.getByRole("button", { name: /修改這一題/ }).click();
  const field = review.getByRole("textbox", { name: "需求說明" });
  await field.fill("");
  await field.pressSequentially("jk");
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("jk");
  await expect(currentRow).toHaveAttribute("aria-current", "true");
});

test("手機核准後下一筆尚未讀回時，底部顯示進度且不可再次送出舊決定", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const { tasks: [current, next], state } = await mockInboxReview(page);
  const endpoint = `/api/tasks/${current.id}/actions`;
  const writes: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path.startsWith("/api/tasks/")) writes.push(path);
  });
  await page.route(`**${endpoint}`, (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ action: "approve", version: current.version });
    state.tasks = state.tasks.map((entry) => entry.id === current.id ? { ...entry, status: "queued" } : entry);
    state.stuckTasks = [];
    return route.fulfill({ json: { ...current, status: "queued" } });
  });
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**/api/tasks/${next.id}`, async (route) => {
    await pending;
    await route.fallback();
  });
  const review = page.getByRole("dialog");
  const approveName = /確認專案與分支並核准修改/;
  const loading = review.getByText(/^正在讀取下一筆[.…]*$/);
  try {
    await page.goto(`/?review=${current.id}`);
    const approve = review.getByRole("button", { name: approveName });
    await expect(approve).toBeInViewport({ ratio: 1 });
    const box = (await approve.boundingBox())!;
    await approve.click();
    await expect(page).toHaveURL(new RegExp(`review=${next.id}$`));
    await expect(loading).toBeInViewport({ ratio: 1 });
    expect((await loading.boundingBox())!.y).toBeGreaterThan(812 * 0.65);
    await expect(review.getByRole("button", { name: approveName, disabled: false })).toHaveCount(0);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  } finally {
    release();
  }
  await expect(review.getByRole("button", { name: /回答問題/ })).toBeEnabled();
  await expect(loading).toBeHidden();
  expect(writes).toEqual([endpoint]);
});
