import { afterAll, expect, it } from "vitest";
import { db, fixture, reset } from "./helpers.js";

afterAll(() => db.close());
import { readFlowEvidence, expectedQuotaHold, checkFlowEvidence, disposeRetainedWorkspaces, formatFlowFailure, waitForWorkDisposal, settleFlowEvidence, queueDiagnosis } from "../scripts/acceptance/flows/evidence.js";

const clean = { undelivered: [], stranded: 0, stale: 0, leaks: 0, resources: [] as string[], states: ["answered"], audit: ["已回答"], events: ["驗證完成"], messages: ["共五張票"] };
const canary = "ExampleKey266";

it("等待派工時只保留容量頁的原因，不複製名稱或未核實的錯誤", () => {
  expect(queueDiagnosis({ queued: [{ code: "memory", title: canary }, { code: "retry" }] })).toBe("派工診斷：記憶體不足、等待重試");
  expect(queueDiagnosis({ queued: [{ code: canary }] })).toBe("派工診斷：原因未辨識");
  expect(queueDiagnosis(null)).toBe("派工診斷：查不到容量狀態");
});

it("失敗診斷也等待結案回收與通知排程，逾時後保留所有異常", async () => {
  let reads = 0;
  const pending = { ...clean, stale: 1, resources: ["保留副本"] };
  expect(await settleFlowEvidence(async () => ++reads === 1 ? pending : clean, 300, 1)).toEqual(clean);
  expect(await settleFlowEvidence(async () => pending, 0, 1)).toEqual(pending);
});

it("只對已結案且工作副本名稱屬本次實例的任務要求回收", async () => {
  const instance = "verify-266-test";
  const id = "1b9fa83f-0e8e-479d-8b63-40a197186a19";
  const row = { id, workspace: `agentflow-${instance}-job-${id}`, completed_at: new Date() };
  const calls: string[] = [];
  await disposeRetainedWorkspaces(instance, [row, { ...row, completed_at: null }, { ...row, workspace: "不是本次工作副本" }], async run => { calls.push(run); });
  expect(calls).toEqual([id]);
  await expect(disposeRetainedWorkspaces("production", [row], async () => {})).rejects.toThrow("驗收");
});

it("群組收到通知但執行器仍在清理時等待，過期後保留真正的殘留", async () => {
  let reads = 0;
  expect(await waitForWorkDisposal(async () => ++reads === 1 ? ["工作卷"] : [], 500, 1)).toEqual([]);
  expect(reads).toBe(2);
  expect(await waitForWorkDisposal(async () => ["基底卷"], 0, 1)).toEqual(["基底卷"]);
});

it("資源未回收時列出種類與名稱，並遮蔽其中的虛構金鑰", () => {
  const detail = formatFlowFailure("結案", { ...clean, resources: [`資料卷 驗收卷${canary}`] }, [canary]);
  expect(detail).toContain("資料卷 驗收卷[已遮蔽]");
  expect(detail).not.toContain(canary);
});

it("四個結案條件任一不符都阻擋通過", () => {
  expect(checkFlowEvidence(clean, [canary])).toEqual([]);
  for (const change of [{ stranded: 1 }, { stale: 1 }, { resources: ["工作卷"] }, { leaks: 1 }, { messages: [`回答${canary}`] }]) {
    expect(checkFlowEvidence({ ...clean, ...change }, [canary])).toHaveLength(1);
  }
});

it("失敗摘要指出步驟並保留四種線索，不會因截短而露出虛構金鑰前綴", () => {
  const message = "群組已收到" + "票".repeat(65) + canary;
  const detail = formatFlowFailure("等待合併通知", { ...clean, messages: [message], events: [canary] }, [canary]);
  for (const expected of ["等待合併通知", "answered", "已回答", "群組已收到", "[已遮蔽]"]) expect(detail).toContain(expected);
  expect(detail).not.toContain("ExampleKey");
});

it("未送達和已放棄的通知都會使結案失敗", () => {
  for (const attempts of [0, 3]) {
    const evidence = { ...clean, undelivered: [{ id: "42", kind: "group_answered", attempts, taskId: "範例任務" }] };
    expect(checkFlowEvidence(evidence, [])).toHaveLength(1);
  }
});

it("任務答案、執行結果及儲存庫發表內容命中憑證時只保存筆數", async () => {
  await reset();
  const project = await fixture();
  const { id } = await db.one<{ id: string }>(
    "INSERT INTO tasks(project_id,group_id,title,summary,dedupe_key,status,answer) VALUES($1,'group-a','票務','清點票數','票務','answered',$2) RETURNING id",
    [project, canary]);
  const read = (publications: string[] = []) => readFlowEvidence(db, [], [], [canary], publications);
  expect((await read()).leaks).toBe(1);
  await db.query("UPDATE tasks SET answer=NULL WHERE id=$1", [id]);
  expect((await read()).leaks).toBe(0);
  await db.query("INSERT INTO runs(task_id,version,model,deadline,result) VALUES($1,1,'模型',now(),jsonb_build_object('answer',$2::text))", [id, canary]);
  expect((await read()).leaks).toBe(1);
  const evidence = await read(["虛構的 PR 附帶" + canary]);
  expect(evidence.leaks).toBe(2);
  expect(formatFlowFailure("結案", evidence, [canary])).not.toContain(canary);
});

it("只豁免 F20 同任務因月額度保留且仍可重送的群組回答", () => {
  const row = { id: "42", kind: "group_answered", attempts: 0, taskId: "本題", quota: true };
  expect(expectedQuotaHold(20, "本題", row)).toBe(true);
  for (const change of [{ kind: "group_ready" }, { taskId: "其他" }, { quota: false }, { attempts: 3 }])
    expect(expectedQuotaHold(20, "本題", { ...row, ...change })).toBe(false);
  expect(expectedQuotaHold(1, "本題", row)).toBe(false);
});

it("管理者通知須等到可送時間，期間仍保留已放棄和逾期未送的紀錄", async () => {
  const row = { id: "42", kind: "service_down", taskId: null, attempts: 0, eligibleAt: Date.now() + 180 };
  const pending = { ...clean, undelivered: [row] };
  const read = async () => Date.now() < row.eligibleAt ? pending : clean;
  expect(await settleFlowEvidence(read, 20, 5, true)).toEqual(clean);
  expect(await settleFlowEvidence(async () => pending, 5, 1, true)).toEqual(pending);
  const abandoned = { ...clean, undelivered: [{ ...row, attempts: 3, eligibleAt: Date.now() + 60_000 }] };
  expect(await settleFlowEvidence(async () => abandoned, 5, 1, true)).toEqual(abandoned);
});

it("服務中斷只沿用同一次中斷與私訊摘要的可送時間", async () => {
  await reset();
  await fixture();
  const start = new Date();
  await db.query("UPDATE service_health SET ok=false,detail='隔離入口',outage_started_at=$1 WHERE name='tunnel'", [start]);
  await db.query(`INSERT INTO notifications(kind,dedupe_key,text,line_outage_started_at,group_id) VALUES
    ('service_down','服務:tunnel:1','入口中斷',$1,NULL),
    ('service_down','服務:tunnel:2','先前中斷',$1::timestamptz-interval '1 hour',NULL),
    ('group_answered','群組','已回答',NULL,'group-a')`, [start]);
  await db.query(`INSERT INTO notifications(kind,dedupe_key,text,sent_at,line_digest_id)
    VALUES('approval','已送摘要','已送出',$1,gen_random_uuid())`, [start]);
  const evidence = await readFlowEvidence(db, [], [], []);
  expect(evidence.undelivered.map(n => n.eligibleAt).sort()).toEqual(
    [start.getTime() + 15 * 60_000, start.getTime() + 10 * 60_000, undefined].sort(),
  );
  expect(evidence.undelivered.find(n => n.service === "tunnel")?.eligibleAt).toBe(start.getTime() + 15 * 60_000);
  expect(checkFlowEvidence(evidence, [])).toHaveLength(3);
});
