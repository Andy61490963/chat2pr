import { changedSourceHashes } from "./task-context.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Database, DbClient } from "./db.js";
import { AppError } from "./policy.js";
import type { ImageBlocker, Message, Task } from "../shared/types.js";
import { imageBlockedText } from "../shared/status-glossary.js";
import { modelImageContent } from "./image-content.js";

export const ImageObservation = z
  .object({
    sourceId: z.string(),
    summary: z.string().max(3000),
    text: z.string().max(8000),
    uncertainties: z.array(z.string().max(500)).max(12),
    intent: z.enum(["reference", "change_request", "uncertain"]),
  })
  .strict();
export type ImageObservationDraft = z.infer<typeof ImageObservation>;
export const imageHash = (data: Buffer) =>
  createHash("sha256").update(data).digest("hex");
export const imageLimits = { count: 6, bytes: 30 * 1024 * 1024 };
export interface TaskImage {
  id: string;
  mime: string;
  originalMime: string;
  data: string;
  sha256: string;
  modelSha256: string;
  origin: "direct" | "rag";
  observationId: string | null;
}

export async function saveImageObservations(
  c: DbClient,
  messages: Message[],
  drafts: ImageObservationDraft[],
) {
  for (const raw of drafts) {
    const d = ImageObservation.parse(raw);
    const source = messages.find(
      (m) => m.id === d.sourceId && m.type === "image" && m.image,
    );
    if (!source || source.contextOrigin === "rag")
      throw new AppError(422, "圖片觀察來源不屬於本次新辨識圖片");
    const saved = await c.query(
      `INSERT INTO image_observations(message_id,group_id,source_hash,summary,recognized_text,uncertainties,intent,source_at)
      SELECT id,group_id,$2,$3,$4,$5,$6,received_at FROM messages WHERE id=$1 AND group_id=$7 AND NOT revoked
      AND received_at>message_retention_cutoff() AND encode(sha256(image),'hex')=$2
      ON CONFLICT(message_id) DO UPDATE SET source_hash=excluded.source_hash,summary=excluded.summary,recognized_text=excluded.recognized_text,
        id=gen_random_uuid(),uncertainties=excluded.uncertainties,intent=excluded.intent,source_at=excluded.source_at,updated_at=now() RETURNING message_id`,
      [
        source.id,
        imageHash(source.image!),
        d.summary,
        d.text,
        JSON.stringify(d.uncertainties),
        d.intent,
        source.group_id,
      ],
    );
    if (!saved.rowCount)
      throw new AppError(409, "圖片觀察來源已改變，請重新辨識");
  }
}

export async function saveTaskImageRefs(
  c: DbClient,
  task: Pick<Task, "id" | "version" | "group_id" | "source_ids">,
  messages: Message[],
) {
  for (const m of messages.filter(
    (m) => task.source_ids.includes(m.id) && m.type === "image" && m.image,
  )) {
    const saved = await c.query(
      `INSERT INTO task_image_refs(task_id,task_version,message_id,source_hash,mime,origin,observation_id)
      SELECT $1,$2,m.id,$4,m.image_mime,$5,o.id FROM messages m LEFT JOIN image_observations o ON o.message_id=m.id AND o.source_hash=$4
      WHERE m.id=$3 AND m.group_id=$6 AND NOT m.revoked AND m.received_at>message_retention_cutoff() AND encode(sha256(m.image),'hex')=$4
      ON CONFLICT(task_id,task_version,message_id) DO NOTHING RETURNING message_id`,
      [
        task.id,
        task.version,
        m.id,
        imageHash(m.image!),
        m.contextOrigin ?? "direct",
        task.group_id,
      ],
    );
    if (
      !saved.rowCount &&
      !(
        await c.query(
          "SELECT 1 FROM task_image_refs WHERE task_id=$1 AND task_version=$2 AND message_id=$3 AND source_hash=$4",
          [task.id, task.version, m.id, imageHash(m.image!)],
        )
      ).rowCount
    )
      throw new AppError(409, "圖片來源已失效，請重新辨識");
  }
}

/** 群組啟用且專案仍綁定；和圖片本身能不能用分開判斷，恢復後不必重送圖片。 */
const groupReady = `(EXISTS(SELECT 1 FROM groups g WHERE g.id=t.group_id AND g.enabled)
      AND (t.project_id IS NULL OR EXISTS(SELECT 1 FROM group_projects gp WHERE gp.group_id=t.group_id AND gp.project_id=t.project_id)))`;

async function refs(
  c: DbClient,
  taskId: string,
  version: number,
  bytes: boolean,
) {
  const task = (
    await c.query<Task>("SELECT * FROM tasks WHERE id=$1", [taskId])
  ).rows[0];
  if (!task || task.version !== version)
    throw new AppError(409, "圖片需求版本已更新");
  const { rows } = await c.query<{
    id: string;
    mime: string;
    sha256: string;
    origin: "direct" | "rag";
    observationId: string | null;
    /** 圖片本身可用；不看群組或綁定。 */
    intact: boolean;
    ready: boolean;
    reason: string;
    image?: Buffer;
    size: number;
    observation: ImageObservationDraft | null;
  }>(
    `SELECT r.message_id AS id,r.mime,r.source_hash AS sha256,r.origin,r.observation_id AS "observationId",
    (${bytes ? "m.image" : "NULL::bytea"}) AS image,coalesce(octet_length(m.image),0) AS size,
    ${groupReady} AS ready,
    (t.version=$2 AND m.id IS NOT NULL AND m.group_id=t.group_id AND m.id=ANY(t.source_ids) AND NOT m.revoked AND m.received_at>message_retention_cutoff()
      AND m.image IS NOT NULL AND m.image_mime=r.mime AND encode(sha256(m.image),'hex')=r.source_hash) AS intact,
    CASE WHEN t.version<>$2 THEN '圖片需求版本已更新'
      WHEN m.id IS NULL OR m.group_id<>t.group_id OR NOT(m.id=ANY(t.source_ids)) THEN '來源不屬於此需求'
      WHEN m.revoked THEN '圖片已撤回' WHEN m.received_at<=message_retention_cutoff() THEN '圖片已到期'
      WHEN m.image IS NULL THEN '圖片尚未取得' WHEN encode(sha256(m.image),'hex')<>r.source_hash OR m.image_mime IS DISTINCT FROM r.mime THEN '圖片內容已變更' ELSE '' END AS reason,
    CASE WHEN o.id=r.observation_id AND NOT m.revoked AND m.received_at>message_retention_cutoff() AND o.source_hash=r.source_hash
      THEN jsonb_build_object('sourceId',m.id,'summary',o.summary,'text',o.recognized_text,'uncertainties',o.uncertainties,'intent',o.intent) END AS observation
    FROM task_image_refs r JOIN tasks t ON t.id=r.task_id LEFT JOIN messages m ON m.id=r.message_id
    LEFT JOIN image_observations o ON o.message_id=m.id
    WHERE r.task_id=$1 AND r.task_version=$2 ORDER BY r.message_id`,
    [taskId, version],
  );
  return { task, rows };
}

/** 圖片不能交給 AI。呼叫端依型別處理，不比對訊息文字。 */
export class ImagesBlocked extends AppError {
  constructor(public blockers: ImageBlocker[]) {
    super(409, imageBlockedText(blockers));
  }
}

/**
 * 核准、自動排程、看板與執行共用這一份判斷；只從目前資料計算，不另存狀態。
 * blockers 只看圖片本身；ready 只看群組與綁定，由派工與執行另外處理。
 */
async function inspect(
  c: DbClient,
  taskId: string,
  version: number,
  bytes: boolean,
) {
  const { task, rows } = await refs(c, taskId, version, bytes);
  const { rows: unbound } = await c.query<{ id: string }>(
    `SELECT m.id FROM messages m WHERE m.id=ANY($1) AND m.group_id=$2 AND m.type='image'
    AND NOT EXISTS(SELECT 1 FROM task_image_refs r WHERE r.task_id=$3 AND r.task_version=$4 AND r.message_id=m.id) ORDER BY m.id`,
    [task.source_ids, task.group_id, taskId, version],
  );
  const invalid = rows.filter((r) => !r.intact);
  const found = (images: { id: string }[]) => ({
    count: images.length,
    sourceIds: images.map(({ id }) => id),
  });
  const blockers: ImageBlocker[] = [];
  if (unbound.length) blockers.push({ kind: "unbound", ...found(unbound) });
  if (invalid.length)
    blockers.push({
      kind: "invalid",
      ...found(invalid),
      reasons: [...new Set(invalid.map((r) => r.reason))],
    });
  if (
    rows.length > imageLimits.count ||
    rows.reduce((n, r) => n + r.size, 0) > imageLimits.bytes
  )
    blockers.push({ kind: "limit", ...found(rows) });
  return { rows, blockers, ready: rows.every((r) => r.ready) };
}

type ImageTask = Pick<Task, "id" | "version">;

/**
 * 核准與自動排程前的檢查。在持有任務列鎖的交易內呼叫，而且只讀取，不另外鎖圖片或群組：
 * - 撤回與編輯要取得同一個任務列，才能撤銷核准。它們不是先完成，就是等這筆交易提交後再撤銷。
 * - 下載與到期清理不讀任務狀態，等同在這筆交易之後才發生，由派工與執行的檢查處理。
 * 收訊寫入訊息後會占住 chat_revision；若再等圖片列，會和已鎖圖片、正在等 chat_revision 的下載或清理互相等待。
 */
export async function imageBlockersFor(c: DbClient, task: ImageTask) {
  return (await inspect(c, task.id, task.version, false)).blockers;
}

/** 核准、採用方案與重試前呼叫；有問題就整筆交易退回。 */
export async function requireUsableImages(c: DbClient, task: ImageTask) {
  const blockers = await imageBlockersFor(c, task);
  if (blockers.length) throw new ImagesBlocked(blockers);
}

/**
 * 判讀專用：這次新增的圖片引用要等任務存好才能寫入，所以先存成待確認，寫好引用再呼叫。
 * 沒有圖片問題就核准目前版本並排程；回傳 blockers，空陣列代表已排程。
 * 同一交易第二次更新任務會重查外鍵並鎖群組；判讀已持有群組鎖才能這樣做，其他入口要用一次更新完成。
 */
export async function queueIfImagesUsable(c: DbClient, task: ImageTask) {
  const blockers = await imageBlockersFor(c, task);
  if (blockers.length) return blockers;
  const queued = await c.query(
    "UPDATE tasks SET status='queued',approved_version=version WHERE id=$1 AND version=$2 AND status='awaiting_approval' RETURNING id",
    [task.id, task.version],
  );
  if (!queued.rowCount) throw new AppError(409, "關聯任務狀態已改變，重新彙整");
  return blockers;
}

/**
 * 建立執行紀錄前檢查：圖片有問題就丟出 ImagesBlocked；
 * 只有群組或綁定還沒恢復時回傳 false，任務留在佇列，恢復後再派工。
 */
export async function imagesReadyToStart(
  db: Database,
  taskId: string,
  version: number,
) {
  const { blockers, ready } = await inspect(db.pool, taskId, version, false);
  if (blockers.length) throw new ImagesBlocked(blockers);
  return ready;
}

/** 任務詳情一次取得圖片參考與擋下原因，不重複計算雜湊。 */
export async function taskImageReview(
  db: Database,
  taskId: string,
  version: number,
) {
  const { rows, blockers } = await inspect(db.pool, taskId, version, false);
  return {
    // 群組停用或解除綁定時仍不提供圖片觀察；兩者都有問題時先說明圖片原因。
    images: rows.map(({ image: _image, size: _size, intact, ready, ...row }) => {
      const valid = !!intact && ready;
      return {
        ...row,
        valid,
        reason: intact && !ready ? "群組或專案綁定已停用" : row.reason,
        observation: valid ? row.observation : null,
      };
    }),
    blockers,
  };
}

export async function taskImageEvidence(
  db: Database,
  taskId: string,
  version: number,
) {
  return (await taskImageReview(db, taskId, version)).images;
}

async function validRefs(
  c: DbClient,
  taskId: string,
  version: number,
  bytes: boolean,
) {
  const { rows, blockers, ready } = await inspect(c, taskId, version, bytes);
  if (blockers.length) throw new ImagesBlocked(blockers);
  // 執行與發布期間，群組和綁定也必須有效；failure.ts 會把這段說明歸為設定問題。
  if (!ready)
    throw new AppError(409, "群組已停用或已不再綁定這個專案，已停止這次執行");
  return rows;
}
export async function validateTaskImages(
  db: Database,
  taskId: string,
  version: number,
): Promise<void> {
  await validRefs(db.pool, taskId, version, false);
}
/** 實際採用的文字來源跟隨需求版本，候選命中不會自動成為核准來源。 */
export async function validateTaskSources(
  db: Database,
  taskId: string,
  version: number,
): Promise<void> {
  const task = await db.one<Task>("SELECT * FROM tasks WHERE id=$1", [taskId]);
  if (!task || task.version !== version)
    throw new AppError(409, "需求來源版本已更新");
  if ((await changedSourceHashes(db.pool, task, false)).size)
    throw new AppError(409, "採用的歷史文字內容已變更，請重新確認需求");
}
export async function getTaskImages(
  db: Database,
  taskId: string,
  version: number,
  c: DbClient = db.pool,
): Promise<TaskImage[]> {
  return Promise.all(
    (await validRefs(c, taskId, version, true)).map(async (r) => {
      const model = await modelImageContent(r.image!, r.mime);
      return {
        id: r.id,
        mime: model.mime,
        originalMime: r.mime,
        data: model.data.toString("base64"),
        sha256: r.sha256,
        modelSha256: imageHash(model.data),
        origin: r.origin,
        observationId: r.observationId,
      };
    }),
  );
}
