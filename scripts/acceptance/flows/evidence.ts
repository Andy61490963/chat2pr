import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Database } from "../../../server/db.js";
import { deliveryState, type DeliveryRow } from "../../../shared/group-delivery.js";
import { lineQuotaBlocked, staleNotification } from "../../../server/line-quota.js";
import { linePrivateDigestMinutes, lineServiceOutageMinutes } from "../../../shared/line-private.js";
import { redact } from "../../../server/policy.js";

export async function waitForWorkDisposal(read: () => Promise<string[]>, timeout = 25_000, interval = 500) {
  const deadline = performance.now() + timeout;
  for (;;) {
    const remaining = await read();
    const budget = deadline - performance.now();
    if (!remaining.length || budget <= 0) return remaining;
    await delay(Math.min(interval, budget));
  }
}

export type RetainedRun = { id: string; workspace: string | null; completed_at: Date | null };

export async function disposeRetainedWorkspaces(instance: string, rows: RetainedRun[], dispose: (id: string, workspace: string) => Promise<void>) {
  if (!/^verify-266-[a-z0-9-]+$/.test(instance)) throw new Error("只能回收本次驗收副本");
  for (const row of rows) {
    if (row.completed_at && /^[a-f0-9-]{36}$/.test(row.id) && row.workspace === `agentflow-${instance}-job-${row.id}`)
      await dispose(row.id, row.workspace);
  }
}

export interface FlowEvidence {
  stranded: number;
  stale: number;
  leaks: number;
  undelivered: readonly { id: string; kind: string; attempts: number; taskId: string | null; quota?: boolean; eligibleAt?: number; service?: string }[];
  resources: readonly string[];
  states: readonly string[];
  audit: readonly string[];
  events: readonly string[];
  messages: readonly string[];
}

export function queueDiagnosis(input: unknown) {
  const state = z.object({ queued: z.array(z.object({ code: z.string() })) }).safeParse(input);
  if (!state.success) return "派工診斷：查不到容量狀態";
  const reasons = new Map(Object.entries({ paused: "管理者暫停", disk: "磁碟不足", memory: "記憶體不足", parent: "等待上一題", retry: "等待重試", changing: "同專案正在修改", next: "即將開始", waiting: "等待空位" }));
  return "派工診斷：" + ([...new Set(state.data.queued.map(row => reasons.get(row.code) ?? "原因未辨識"))].join("、") || "容量頁沒有排隊項目");
}

export async function settleFlowEvidence(read: () => Promise<FlowEvidence>, timeout = 25_000, interval = 500, paired = false) {
  const start = Date.now();
  const deadline = start + timeout;
  const latest = start + (lineServiceOutageMinutes + linePrivateDigestMinutes) * 60_000;
  for (;;) {
    const evidence = await read();
    const pending = evidence.undelivered;
    if (evidence.leaks || pending.some(n => n.attempts >= 3) || !(evidence.stale || pending.length || evidence.resources.length)) return evidence;
    // 已配對的管理者私訊有中斷確認及摘要節流時間。服務健康每十秒更新一次；群組或未排程的漏送仍用原期限。
    const scheduled = paired && !evidence.stale && !evidence.stranded && !evidence.resources.length && pending.every(n => n.eligibleAt !== undefined);
    const eligibleAt = scheduled ? Math.min(latest, Math.max(...pending.map(n => n.eligibleAt! + (n.service ? 10_000 : 0)))) : start;
    const now = Date.now();
    const remaining = Math.max(deadline, eligibleAt + timeout) - now;
    if (remaining <= 0) return evidence;
    await delay(Math.min(remaining, Math.max(interval, Math.min(10_000, eligibleAt - now))));
  }
}

export async function readFlowEvidence(db: Database, messages: readonly string[], resources: readonly string[], canaries: readonly string[], publications: readonly string[] = []): Promise<FlowEvidence> {
  const counts = await db.one<Pick<FlowEvidence, "stranded" | "stale" | "leaks">>(`
    SELECT (SELECT count(*)::int FROM tasks t WHERE status IN ('queued','running','reviewing')
              AND (retry_at IS NULL OR retry_at <= now())
              AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.task_id=t.id AND r.completed_at IS NULL)) AS stranded,
           (SELECT count(*)::int FROM notifications n LEFT JOIN tasks t ON t.id=n.task_id
              WHERE n.sent_at IS NULL AND n.attempts<3 AND ${staleNotification}) AS stale,
           (SELECT count(*)::int FROM (SELECT last_error AS text FROM tasks UNION ALL SELECT answer FROM tasks UNION ALL SELECT result::text FROM runs UNION ALL SELECT detail FROM audit
              UNION ALL SELECT detail FROM run_events UNION ALL SELECT text FROM notifications UNION ALL SELECT last_error FROM notifications) output
              WHERE EXISTS (SELECT 1 FROM unnest($1::text[]) AS needle WHERE needle<>'' AND strpos(output.text,needle)>0)) AS leaks`, [[...canaries]]);
  const tail = async (sql: string) => (await db.query<{ text: string }>(sql)).map(row => row.text);
  const pending = await db.query<DeliveryRow & { id: string; kind: string; taskId: string | null; platform: "line" | "discord" | null; eligible_at: Date | null; service: string | null }>(
    `SELECT n.id,n.kind,n.attempts,n.task_id AS "taskId",n.sent_at,n.last_error,n.line_reply_policy,g.platform,
            CASE WHEN n.group_id IS NULL THEN greatest(
              (SELECT max(sent_at) FROM notifications WHERE group_id IS NULL AND line_digest_id IS NOT NULL
                 AND last_error IS NULL) + $1::int * interval '1 minute',
              CASE WHEN n.kind='service_down' THEN h.outage_started_at + $2::int * interval '1 minute' END
            ) END AS eligible_at, h.name AS service
       FROM notifications n LEFT JOIN groups g ON g.id=n.group_id
       LEFT JOIN service_health h ON n.kind='service_down' AND h.name=split_part(n.dedupe_key,':',2)
         AND h.outage_started_at=n.line_outage_started_at
       WHERE n.sent_at IS NULL ORDER BY n.created_at,n.id`, [linePrivateDigestMinutes, lineServiceOutageMinutes]);
  const quotaBlocked = pending.some(n => n.platform === "line") && await lineQuotaBlocked(db);
  const undelivered = pending.map(n => ({
    id: n.id, kind: n.kind, taskId: n.taskId, attempts: n.attempts,
    eligibleAt: n.eligible_at?.getTime(),
    service: n.service && ["line", "github", "codex", "codex_inference", "openai", "runner", "tunnel", "host_resources"].includes(n.service) ? n.service : undefined,
    quota: n.platform === "line" && deliveryState(n, { quotaBlocked, platform: n.platform }).reason === "quota",
  }));
  return { ...counts, leaks: counts.leaks + Number(publications.some(text => canaries.some(key => key && text.includes(key)))),
    undelivered, messages, resources,
    states: await tail("SELECT id::text || ' ' || status AS text FROM tasks ORDER BY updated_at DESC,id LIMIT 5"),
    audit: await tail("SELECT kind AS text FROM audit ORDER BY id DESC LIMIT 5"),
    events: await tail("SELECT phase || ' ' || kind AS text FROM run_events ORDER BY id DESC LIMIT 5"),
  };
}

export function expectedQuotaHold(number: number, taskId: string | undefined, n: FlowEvidence["undelivered"][number]) {
  return number === 20 && n.taskId === taskId && n.kind === "group_answered" && n.quota === true && n.attempts < 3;
}

export function checkFlowEvidence(evidence: FlowEvidence, canaries: readonly string[]) {
  const violations: string[] = [];
  if (evidence.stranded) violations.push(`有 ${evidence.stranded} 個任務沒有執行或排定重試`);
  for (const n of evidence.undelivered) violations.push((n.attempts >= 3 ? "已放棄" : "未送出") + "通知 " + n.kind + (n.service ? "（" + n.service + "）" : "") + " " + n.id + "（已嘗試 " + n.attempts + " 次）");
  if (evidence.stale) violations.push(`有 ${evidence.stale} 則過期通知仍可補送`);
  if (evidence.resources.length) violations.push(`有 ${evidence.resources.length} 個工作資源未釋放`);
  if (evidence.leaks || evidence.messages.some(text => canaries.some(key => key && text.includes(key)))) violations.push("輸出含虛構憑證");
  return violations;
}

export function formatFlowFailure(step: string, evidence: FlowEvidence, canaries: readonly string[]) {
  const safe = (input: string) => redact(canaries.filter(Boolean).reduce((text, key) => text.replaceAll(key, "[已遮蔽]"), input)).slice(0, 320);
  const format = (rows: readonly string[]) => rows.map(safe).join("；") || "尚無紀錄";
  return [`步驟：${safe(step)}`, `任務：${format(evidence.states)}`, `最近稽核：${format(evidence.audit)}`, `最近執行事件：${format(evidence.events)}`, `最近群組訊息：${format(evidence.messages.slice(-5))}`, ...checkFlowEvidence(evidence, canaries), ...(evidence.resources.length ? [`未釋放：${format(evidence.resources.slice(0, 10))}`] : [])].join("\n");
}
