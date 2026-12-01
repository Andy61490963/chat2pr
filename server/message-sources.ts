import type { Database, DbClient } from "./db.js";
import { nextDocumentStep, nextMessageStep } from "./task-context.js";
import { revokePickSource } from "./pick-lists.js";
import { nextReviewHolds, type ReviewHolds } from "../shared/review-holds.js";

/** 聊天室及任務來源共用同一份文件預覽；呼叫端先檢查來源可見性。 */
export function displayMessageText(alias: "m" | "q") {
  return `CASE WHEN ${alias}.type='document' THEN
    concat_ws(chr(10), coalesce(${alias}.document_name,'文件'),
      coalesce(${alias}.text,${alias}.document_error,'等待讀取文件'))
    ELSE ${alias}.text END`;
}

export async function invalidateMessageSources(
  db: Database,
  c: DbClient,
  group: string,
  ids: string[],
  eventId: string,
  change: "撤回" | "編輯",
) {
  for (const id of ids) await revokePickSource(c, group, id);
  const { rows: affected } = await c.query<{ id: string; status: string; version: number; review_holds: ReviewHolds | null; document: boolean }>(
    `SELECT t.id,t.status,t.version,t.review_holds,EXISTS (
       SELECT 1 FROM messages m WHERE m.group_id=t.group_id AND m.id=ANY(t.source_ids)
       AND m.id=ANY($2) AND m.type='document'
     ) AS document FROM tasks t WHERE t.group_id=$1 AND t.source_ids && $2::text[] ORDER BY t.id FOR UPDATE OF t`,
    [group, ids],
  );
  for (const task of affected) {
    const running = ["running", "reviewing"].includes(task.status);
    if (
      running ||
      ["queued", "budget_wait", "awaiting_approval", "failed"].includes(
        task.status,
      )
    )
      await c.query(
        `UPDATE tasks SET status='awaiting_approval',approved_version=NULL,version=version+1,
         base_sha=NULL,branch=NULL,pr_number=NULL,pr_url=NULL,approved_paths='{}',
         missing=missing || jsonb_build_array($2::text),review_holds=$4,
         last_error=CASE WHEN $3::text IS NOT NULL THEN $3 ELSE last_error END,updated_at=now() WHERE id=$1`,
        [
          task.id,
          change === "撤回"
            ? "來源訊息已撤回" + (task.document ? nextDocumentStep : nextMessageStep)
            : task.document ? "來源文件已編輯，請查看目前的來源原文與處理方式" : "來源訊息已編輯，請重新確認需求",
          running ? `來源已${change}，執行中止並待重新審核` : null,
          nextReviewHolds(task.review_holds, task.version + 1, { source: true }),
        ],
      );
    const kind = change === "編輯" ? "message_edit" : "unsend";
    await db.audit(
      task.id,
      kind,
      `來源訊息已${change}；請確認已整理需求及既有 PR`,
      c,
    );
    await c.query(
      "INSERT INTO notifications(task_id,kind,dedupe_key,text) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [
        task.id,
        kind,
        `${kind}:${eventId}:${task.id}`,
        `需求來源已${change}，請查看看板確認處理方式。`,
      ],
    );
  }
}
