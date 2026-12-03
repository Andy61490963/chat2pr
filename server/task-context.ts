import type { Task } from "../shared/types.js";
import { AppError, canEndTask, canTransition } from "./policy.js";
import type { Database, DbClient } from "./db.js";
import type {
  ContextEvidence,
  ContextEvidenceInput,
} from "../shared/context-evidence.js";


const messageHash = "encode(sha256(convert_to(m.text,'UTF8')),'hex')";
const readableToken = `CASE WHEN NOT m.revoked AND m.received_at>message_retention_cutoff()
  AND nullif(btrim(m.text),'') IS NOT NULL AND m.document_error IS NULL
  THEN m.content_revision::text || ':' || ${messageHash} END`;
const selectedText = "e.phase='triage-selected' AND e.source_kind='message'";

const adoptedDocument = `EXISTS (SELECT 1 FROM task_context_evidence e WHERE e.task_id=$3 AND e.version=$4
  AND ${selectedText} AND e.mechanism='direct' AND e.source_id=m.id)`;
export const nextDocumentStep = "，請結束這題，從新版文件重新提出。";
export const nextMessageStep = "，請結束這題，從仍可查看的訊息重新提出。";
export const editedSourceStep = "來源已編輯，請到看板重新檢視來源後確認。";

// 只依政策選取固定文案；等待取件與永久失效都會擋住確認及執行。
export function sourceReviewHint(status: Task["status"]) {
  const canEnd = canEndTask(status);
  const waiting = canTransition(status, "amend")
    ? "系統正在讀取文件，請稍後重新開啟任務，再確認來源。"
    : "系統正在讀取文件。";
  return `CASE
  WHEN m.revoked OR m.received_at<=message_retention_cutoff() THEN
    (CASE WHEN m.revoked THEN '來源訊息已撤回' ELSE '來源訊息已到期' END) ||
    (CASE WHEN NOT ${canEnd} THEN '。' WHEN m.type='document' OR ${adoptedDocument}
     THEN '${nextDocumentStep}' ELSE '${nextMessageStep}' END)
  WHEN m.type='document' AND m.text IS NULL AND m.document_error IS NULL
    THEN '${waiting}'
  WHEN ${adoptedDocument} AND (nullif(btrim(m.text),'') IS NULL OR m.document_error IS NOT NULL)
    THEN '採用的來源正文無法讀取' || '${canEnd ? nextDocumentStep : "。"}'
  END`;
}

// 與畫面正文在同一列讀取。內容相同但已另行編輯也需要重新檢視。
export const pendingSourceReview = `CASE WHEN EXISTS (
  SELECT 1 FROM task_context_evidence e WHERE e.task_id=$3 AND e.version=$4 AND ${selectedText}
    AND e.source_id=m.id AND e.source_hash IS DISTINCT FROM ${messageHash})
  THEN ${readableToken} END`;

/** 執行前與人工確認都從任務的實際來源出發。只有人工升版需要鎖住正文。 */
export async function changedSourceHashes(
  c: DbClient,
  task: Task,
  lock: boolean,
) {
  const { rows } = await c.query<{
    id: string;
    review_hint: string | null;
    absent: boolean;
    old_hash: string | null;
    hash: string | null;
    token: string | null;
    selected: boolean;
  }>(
    `SELECT s.id, ${sourceReviewHint(task.status)} AS review_hint, m.id IS NULL AS absent, e.source_id IS NOT NULL AS selected, e.source_hash AS old_hash,
       CASE WHEN e.source_id IS NOT NULL THEN ${messageHash} END AS hash,
       CASE WHEN e.source_id IS NOT NULL THEN ${readableToken} END AS token
     FROM unnest($1::text[]) s(id)
     LEFT JOIN LATERAL (SELECT id,type,text,revoked,received_at,document_error,content_revision FROM messages
       WHERE id=s.id AND group_id=$2 ${lock ? "FOR SHARE" : ""}) m ON true
     LEFT JOIN task_context_evidence e ON e.task_id=$3 AND e.version=$4 AND e.source_id=s.id AND ${selectedText}
     ORDER BY s.id`,
    [task.source_ids, task.group_id, task.id, task.version],
  );
  const changed = new Map<string, { token: string; hash: string }>();
  for (const source of rows) {
    if (source.review_hint) throw new AppError(409, source.review_hint);
    if (source.absent)
      throw new AppError(409, "來源訊息不存在或不屬於此群組" + (canEndTask(task.status) ? nextMessageStep : "。"));
    if (!source.selected) continue;
    if (!source.hash || !source.token)
      throw new AppError(409, "採用的來源正文無法讀取，請重新檢視需求");
    if (source.hash !== source.old_hash)
      changed.set(source.id, { token: source.token, hash: source.hash });
  }
  return changed;
}

export async function sourceReviewReason(c: DbClient, task: Task) {
  try {
    return (await changedSourceHashes(c, task, false)).size
      ? editedSourceStep
      : null;
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 409) return error.message;
    throw error;
  }
}

/** 升版前檢查合併後的全部來源，不只看這次加入的訊息。執行前同樣會拒絕撤回、到期或不存在的來源。 */
export async function sourcesNeedReview(c: DbClient, groupId: string, ids: string[]) {
  return !!(
    await c.query(
      `SELECT 1 FROM unnest($2::text[]) s(id) LEFT JOIN messages m ON m.id=s.id AND m.group_id=$1
       WHERE m.id IS NULL OR m.needs_source_review OR m.revoked OR m.received_at<=message_retention_cutoff() LIMIT 1`,
      [groupId, ids],
    )
  ).rowCount;
}

export async function sourcesUnchanged(c: DbClient, task: Task) {
  return (await sourceReviewReason(c, task)) === null;
}

export async function confirmedSourceHashes(
  c: DbClient,
  task: Task,
  seen: { id: string; token: string }[],
) {
  const changed = await changedSourceHashes(c, task, true);
  const reviewed = new Map(seen.map((s) => [s.id, s.token]));
  if (
    reviewed.size !== seen.length ||
    changed.size !== reviewed.size ||
    [...changed].some(([id, source]) => reviewed.get(id) !== source.token)
  )
    throw new AppError(409, "來源版本已變更，請重新檢視正文並確認");
  return changed;
}

/** 只保存來源及量測，不複製原文、片段或提示詞。 */
export async function recordContextEvidence(
  c: DbClient,
  taskId: string,
  phase: string,
  items: ContextEvidenceInput[],
  version?: number,
) {
  if (!items.length) return;
  await c.query(
    `INSERT INTO task_context_evidence(task_id,version,phase,mechanism,source_kind,source_id,project_id,source_time,score,path,line_start,line_end,index_sha,source_hash)
    SELECT t.id,t.version,$2,e.mechanism,e.source_kind,e.source_id,e.project_id,e.source_time,e.score,e.path,e.line_start,e.line_end,e.index_sha,e.source_hash
    FROM tasks t CROSS JOIN jsonb_to_recordset($3::jsonb) e(mechanism text,source_kind text,source_id text,project_id uuid,source_time timestamptz,score double precision,path text,line_start int,line_end int,index_sha text,source_hash text)
    WHERE t.id=$1 AND ($4::int IS NULL OR t.version=$4)`,
    [taskId, phase, JSON.stringify(items), version ?? null],
  );
}

export async function readTaskContextEvidence(db: Database, taskId: string) {
  return db.query<ContextEvidence>(
    `SELECT e.id::text,e.version,e.phase,e.mechanism,e.source_kind,e.source_id,e.project_id,e.source_time,e.score,e.path,e.line_start,e.line_end,e.index_sha,e.source_hash,e.observed_at,
    (EXISTS(SELECT 1 FROM groups g WHERE g.id=t.group_id AND g.enabled)
      AND (e.project_id IS NULL OR EXISTS(SELECT 1 FROM group_projects gp WHERE gp.group_id=t.group_id AND gp.project_id=e.project_id))
      AND CASE e.source_kind
        WHEN 'message' THEN EXISTS(SELECT 1 FROM messages m WHERE m.id=e.source_id AND m.group_id=t.group_id AND NOT m.revoked AND m.received_at>message_retention_cutoff() AND m.text IS NOT NULL AND (e.source_hash IS NULL OR e.source_hash=encode(sha256(convert_to(m.text,'UTF8')),'hex')))
        WHEN 'image' THEN EXISTS(SELECT 1 FROM messages m JOIN image_observations o ON o.message_id=m.id WHERE m.id=e.source_id AND m.group_id=t.group_id AND NOT m.revoked AND m.received_at>message_retention_cutoff() AND m.image IS NOT NULL AND (e.source_hash IS NULL OR o.source_hash=e.source_hash) AND encode(sha256(m.image),'hex')=o.source_hash)
        WHEN 'memory' THEN EXISTS(SELECT 1 FROM group_memories m WHERE m.id::text=e.source_id AND m.group_id=t.group_id)
        WHEN 'knowledge' THEN EXISTS(SELECT 1 FROM project_knowledge k JOIN group_projects gp ON gp.project_id=k.project_id AND gp.group_id=t.group_id WHERE k.id::text=e.source_id AND k.status<>'closed')
        WHEN 'project_context' THEN EXISTS(SELECT 1 FROM projects p WHERE p.id=e.project_id AND p.config_version::text=e.source_id)
        WHEN 'task' THEN EXISTS(SELECT 1 FROM tasks s WHERE s.id::text=e.source_id AND s.group_id=t.group_id)
        WHEN 'outcome' THEN EXISTS(SELECT 1 FROM tasks s JOIN group_projects gp ON gp.project_id=s.project_id AND gp.group_id=s.group_id WHERE s.id::text=e.source_id AND s.project_id=t.project_id AND s.status IN ('failed','ready','merged'))
        WHEN 'repo' THEN (e.phase='routing' AND e.mechanism='direct' AND e.version=t.version AND EXISTS(SELECT 1 FROM jsonb_array_elements(t.project_routing->'evidence') ref WHERE ref->>'sourceId'=e.source_id)) OR EXISTS(SELECT 1 FROM repo_indexes r WHERE r.project_id=e.project_id AND r.active_sha=e.index_sha AND (t.base_sha IS NULL OR t.project_id<>e.project_id OR t.base_sha=e.index_sha))
        ELSE false END) AS valid
    FROM task_context_evidence e JOIN tasks t ON t.id=e.task_id WHERE e.task_id=$1
    ORDER BY e.version DESC,e.observed_at DESC,e.id LIMIT 800`,
    [taskId],
  );
}
