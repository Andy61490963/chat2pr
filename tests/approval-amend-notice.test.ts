import { afterAll, beforeEach, expect, it } from "vitest";
import { dashboardAlerts } from "../server/dashboard-alerts.js";
import { approvalNotice } from "../server/project-routing.js";
import type { Task } from "../shared/types.js";
import { dashboardAction, db, fixture, reset } from "./helpers.js";

beforeEach(reset);
afterAll(() => db.close());

it("管理者儲存修改但尚未核准，新版本仍有一則待辦提醒", async () => {
  const project = await fixture();
  const pending = await db.one<Task>("INSERT INTO tasks(project_id,group_id,title,summary,acceptance,status,target_branch,dedupe_key) VALUES($1,'group-a','示範報表','匯出庫存',jsonb_build_array('有庫存欄'),'awaiting_approval','main','Examplereport') RETURNING *", [project]);
  await approvalNotice(db.pool, pending);
  const before = await dashboardAlerts(db, true);
  expect(before).toContainEqual(expect.objectContaining({task_id:pending.id,kind:"approval",disposition:"inbox"}));
  await dashboardAction(pending.id, "amend", pending.version, {summary:"匯出庫存與品名", acceptance:["有庫存和品名兩欄"]});
  const current = await db.one<Task>("SELECT * FROM tasks WHERE id=$1", [pending.id]);
  expect(current.status).toBe("awaiting_approval");
  expect(current.version).toBeGreaterThan(pending.version);
  const alerts = await dashboardAlerts(db,true);
  const live = alerts.filter(row => row.task_id === current.id && row.kind === "approval" && row.disposition === "inbox");
  expect(live).toHaveLength(1);
  expect(await db.one("SELECT dedupe_key FROM notifications WHERE id=$1",[live[0].id])).toEqual({dedupe_key:`approval:${current.id}:${current.version}`});
});
