import { expect } from "vitest";
import { dashboardAlerts } from "../server/dashboard-alerts.js";
import { prepareDigest } from "../server/line-private.js";
import { dashboardAction, db } from "./helpers.js";

export async function checkMigratedApproval(taskId: string, version: number) {
  const notice = await db.one<{id:string}>("SELECT id FROM notifications WHERE task_id=$1 AND kind='approval' AND dedupe_key=$2", [taskId, `approval:${taskId}:${version}`]);
  expect(await dashboardAlerts(db,true)).toContainEqual(expect.objectContaining({id:notice.id,disposition:"inbox"}));
  expect((await prepareDigest(db,"action"))?.itemIds).toContain(notice.id);
  await dashboardAction(taskId,"reject",version);
  expect(await dashboardAlerts(db,true)).toContainEqual(expect.objectContaining({id:notice.id,disposition:"resolved"}));
  expect((await prepareDigest(db,"action"))?.itemIds ?? []).not.toContain(notice.id);
}
