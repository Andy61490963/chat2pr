import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { PickList } from "../shared/pick-list.js";
import type { ContextEvidenceInput } from "../shared/context-evidence.js";
import type { Group, Message, Task, TriageDecision } from "../shared/types.js";
import { requireAdmin } from "./auth.js";
import { hasDocumentText } from "./chat-document.js";
import type { Database, DbClient } from "./db.js";
import { notifyGroupDirect } from "./group-replies.js";
import { imageHash, saveTaskImageRefs } from "./image-context.js";
import { AppError, redact } from "./policy.js";
import { approvalNotice } from "./project-routing.js";
import { recordContextEvidence } from "./task-context.js";

export type PickItem = Pick<
  Task,
  | "id"
  | "title"
  | "summary"
  | "acceptance"
  | "missing"
  | "risk_reasons"
  | "source_ids"
  | "project_id"
  | "project_routing"
  | "target_branch"
  | "branch_selection"
  | "question"
  | "assumptions"
  | "suggestions"
  | "discord_thread_id"
> & {
  configVersion: number | null;
  images: { id: string; hash: string; origin: Message["contextOrigin"] }[];
  evidence: ContextEvidenceInput[];
  routingEvidence: ContextEvidenceInput[];
};

type StoredList = {
  id: string;
  group_id: string;
  version: number;
  items: PickItem[];
};

// 根訊息只用於分組；每個項目採用的證據另按自身引用保存。
function sourceUnits(messages: Message[]) {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const documentOwners = new Set(
    messages.filter(hasDocumentText).map((m) => m.discord_message_id ?? m.id),
  );
  const parents = new Map<string, string>();
  for (const m of messages) {
    if (
      m.discord_message_id &&
      m.discord_message_id !== m.id &&
      documentOwners.has(m.discord_message_id)
    ) {
      parents.set(m.id, m.discord_message_id);
    } else if (m.type === "text" && m.quoted_id) {
      const quoted = byId.get(m.quoted_id);
      if (
        documentOwners.has(m.quoted_id) ||
        (quoted &&
          (hasDocumentText(quoted) ||
            (!quoted.contextOnly && quoted.type === "text")))
      )
        parents.set(m.id, m.quoted_id);
    }
  }
  return new Map(
    messages.map(({ id }) => {
      let root = id;
      const visited = new Set([id]);
      for (
        let parent = parents.get(root);
        parent && !visited.has(parent);
        parent = parents.get(root)
      ) {
        root = parent;
        visited.add(root);
      }
      return [id, root];
    }),
  );
}

export function pickRoots(
  mode: Group["trigger_mode"],
  messages: Message[],
  decisions: TriageDecision[],
  citations = new Map<TriageDecision, string[]>(),
  openRoots = new Set<string>(),
) {
  const joined = new Map<TriageDecision, string>();
  if (mode !== "auto") return joined;
  const sources = new Map(
    messages
      .filter((m) => m.type === "text" || hasDocumentText(m))
      .map((m) => [m.id, m]),
  );
  const hasDocuments = messages.some(hasDocumentText);
  const unitBySource = sourceUnits(messages);
  const units = new Map<TriageDecision, string[]>();
  const own = new Map<string, Set<string>>();
  const neighbors = new Map<string, Set<string>>();
  const key = (d: TriageDecision) =>
    JSON.stringify([
      redact(d.title.trim()) || "待確認需求",
      redact(d.summary).trim(),
    ]);
  for (const d of decisions) {
    if (
      !["request", "clarification"].includes(d.kind) ||
      d.taskType === "query" ||
      d.relatedTaskId ||
      d.relatedListItemId
    )
      continue;
    const ids = (citations.get(d) ?? d.sourceIds).filter((id) =>
      sources.has(id),
    );
    const fresh = ids.filter((id) => !sources.get(id)!.contextOnly);
    if (!fresh.length) continue;
    // 純文字沿用既有第一個新文字引用；文件批次依所有明確引用的單位分配。
    const refs = hasDocuments
      ? ids.filter(
          (id) => fresh.includes(id) || hasDocumentText(sources.get(id)!),
        )
      : fresh.slice(0, 1);
    const roots = [...new Set(refs.map((id) => unitBySource.get(id)!))];
    units.set(d, roots);
    if (roots.length === 1) {
      const keys = own.get(roots[0]) ?? new Set<string>();
      keys.add(key(d));
      own.set(roots[0], keys);
    } else {
      for (const root of roots) {
        const links = neighbors.get(root) ?? new Set<string>();
        for (const other of roots) if (other !== root) links.add(other);
        neighbors.set(root, links);
      }
    }
  }
  const count = (id: string) => own.get(id)?.size ?? 0;
  const rank = (a: string, b: string) =>
    Number(openRoots.has(b)) - Number(openRoots.has(a)) ||
    count(b) - count(a) ||
    (a < b ? -1 : a > b ? 1 : 0);
  // 多方都能解釋的共同引用只分配該項，不把各方獨有的需求串在一起。
  const merged = new Map<string, string>();
  for (const [id, links] of neighbors) {
    if (links.size !== 1) continue;
    const [peer] = links;
    if (
      neighbors.get(peer)?.size !== 1 ||
      openRoots.has(id) ||
      openRoots.has(peer) ||
      count(id) >= 3 ||
      count(peer) >= 3
    )
      continue;
    merged.set(id, [id, peer].sort(rank)[0]);
  }
  const groups = new Map<string, Set<string>>();
  for (const [d, refs] of units) {
    const root = refs.map((id) => merged.get(id) ?? id).sort(rank)[0];
    joined.set(d, root);
    const keys = groups.get(root) ?? new Set<string>();
    keys.add(key(d));
    groups.set(root, keys);
  }
  for (const [d, root] of joined)
    if (!openRoots.has(root) && groups.get(root)!.size < 3) joined.delete(d);
  return joined;
}

const pending = "closed_at IS NULL";
export const pickListNotice = "n.kind='approval' AND n.task_id IS NULL AND n.dedupe_key LIKE 'pick-list:%'";
export const livePickListNotice = `EXISTS (
  SELECT 1 FROM pick_lists l WHERE l.closed_at IS NULL AND n.dedupe_key='pick-list:'||l.id
)`;

export async function pickLists(db: Database): Promise<PickList[]> {
  const rows = await db.query<StoredList & { created_at: Date }>(
    `SELECT id,group_id,version,items,created_at FROM pick_lists WHERE ${pending} ORDER BY created_at,id`,
  );
  return rows.map(({ id, group_id, version, items, created_at }) => ({
    id,
    groupId: group_id,
    version,
    createdAt: created_at.toISOString(),
    items: items.map(({ id, title, summary, risk_reasons }) => ({
      id,
      title,
      riskReasons: risk_reasons ?? [],
      summary:
        summary
          .trim()
          .match(/^[^\r\n。！？]+[。！？]?/)?.[0]
          .trim() || "你可以在建立任務後補充需求。",
    })),
  }));
}

export async function pendingPickItems(
  db: Database,
  groupId: string,
  quotedIds: (string | null)[],
  threadId: string | null = null,
) {
  const rows = await db.query<{ items: PickItem[] }>(
    `SELECT l.items FROM pick_lists l WHERE group_id=$1 AND ${pending}
       AND (l.items->0->>'discord_thread_id') IS NOT DISTINCT FROM $3::text
       ORDER BY EXISTS (
         SELECT 1 FROM jsonb_array_elements(l.items) AS e(item)
         WHERE e.item->'source_ids' ?| $2::text[]
       ) DESC,created_at DESC,id LIMIT 20`,
    [groupId, quotedIds, threadId],
  );
  return rows.flatMap(({ items }) =>
    items.map((item) => ({
      id: item.id,
      title: item.title,
      summary: item.summary.slice(0, 1500),
      sourceIds: item.source_ids,
      projectId: item.project_id,
      targetBranch: item.target_branch,
    })),
  );
}

export async function savePickList(
  c: DbClient,
  groupId: string,
  rootId: string,
  items: PickItem[],
) {
  const prior = (
    await c.query<StoredList>(
      "SELECT id,items FROM pick_lists WHERE group_id=$1 AND root_id=$2 AND closed_at IS NULL FOR UPDATE",
      [groupId, rootId],
    )
  ).rows[0];
  if (prior) {
    const newItems = items.filter(
      (item) =>
        !prior.items.some(
          (old) => old.title === item.title && old.summary === item.summary,
        ),
    );
    if (newItems.length)
      await c.query(
        "UPDATE pick_lists SET items=items || $2::jsonb,version=version+1 WHERE id=$1",
        [prior.id, JSON.stringify(newItems)],
      );
    return;
  }
  const {
    rows: [list],
  } = await c.query<{ id: string }>(
    "INSERT INTO pick_lists(group_id,root_id,items) VALUES($1,$2,$3) RETURNING id",
    [groupId, rootId, JSON.stringify(items)],
  );
  await c.query(
    "INSERT INTO notifications(kind,dedupe_key,text) VALUES('approval',$1,$2)",
    [
      `pick-list:${list.id}`,
      `整理出 ${items.length} 項待辦，請到看板收件匣挑選要建立的任務。`,
    ],
  );
  await notifyGroupDirect(
    c,
    groupId,
    null,
    "triage",
    `pick-list:${list.id}`,
    `收到 ${items.length} 項待辦，管理者挑選後才會開始處理。`,
    rootId,
  );
}

export async function updatePickItem(
  c: DbClient,
  groupId: string,
  item: PickItem,
) {
  const {
    rows: [list],
  } = await c.query<StoredList>(
    `SELECT id,items FROM pick_lists WHERE group_id=$1 AND ${pending}
       AND items @> $2::jsonb AND (items->0->>'discord_thread_id') IS NOT DISTINCT FROM $3::text FOR UPDATE`,
    [groupId, JSON.stringify([{ id: item.id }]), item.discord_thread_id ?? null],
  );
  if (!list) throw new AppError(409, "待挑選清單已更新，請重新辨識補充訊息");
  const prior = list.items.find((entry) => entry.id === item.id)!;
  const keepBranch =
    item.branch_selection?.basis === "default" &&
    item.project_id === prior.project_id &&
    item.configVersion === prior.configVersion &&
    item.project_routing?.bindingVersion ===
      prior.project_routing?.bindingVersion;
  const updated = {
    ...item,
    title: prior.title,
    target_branch: keepBranch ? prior.target_branch : item.target_branch,
    branch_selection: keepBranch
      ? prior.branch_selection
      : item.branch_selection,
    source_ids: [...new Set([...prior.source_ids, ...item.source_ids])],
    risk_reasons: [...new Set([...prior.risk_reasons, ...item.risk_reasons])],
    images: [
      ...new Map(
        [...prior.images, ...item.images].map((image) => [image.id, image]),
      ).values(),
    ],
    evidence: [
      ...prior.evidence,
      ...item.evidence.filter(e => e.mechanism !== "direct" || !prior.source_ids.includes(e.source_id)),
    ],
  };
  await c.query(
    "UPDATE pick_lists SET items=$2,version=version+1 WHERE id=$1",
    [
      list.id,
      JSON.stringify(
        list.items.map((entry) => (entry.id === item.id ? updated : entry)),
      ),
    ],
  );
}

// 撤回先鎖來源訊息，再移除受影響的項目，與建立選取的任務使用相同順序。
export async function revokePickSource(
  c: DbClient,
  groupId: string,
  sourceId: string,
) {
  await c.query(
    `WITH affected AS (
         SELECT id,items FROM pick_lists l WHERE group_id=$1 AND ${pending}
           AND EXISTS (SELECT 1 FROM jsonb_array_elements(l.items) AS e(item) WHERE e.item->'source_ids' ? $2)
         FOR UPDATE
       )
       UPDATE pick_lists l
       SET items=kept.items,version=l.version+1,
           closed_at=CASE WHEN kept.items='[]'::jsonb THEN now() END
       FROM (
         SELECT id,coalesce(
           jsonb_agg(item ORDER BY position) FILTER (WHERE NOT (item->'source_ids' ? $2)),
           '[]'::jsonb
         ) AS items
         FROM affected CROSS JOIN LATERAL jsonb_array_elements(items) WITH ORDINALITY AS e(item,position)
         GROUP BY id
       ) kept WHERE l.id=kept.id`,
    [groupId, sourceId],
  );
}

async function createPickedTask(
  db: Database,
  c: DbClient,
  list: StoredList,
  group: Group,
  item: PickItem,
  sources: Message[],
) {
  const project = item.project_id
    ? (
        await c.query<{ config_version: number }>(
          `SELECT p.config_version FROM projects p JOIN group_projects gp ON gp.project_id=p.id
           WHERE gp.group_id=$1 AND p.id=$2 FOR SHARE OF p`,
          [group.id, item.project_id],
        )
      ).rows[0]
    : undefined;
  const current =
    item.project_routing?.bindingVersion === group.binding_version &&
    (item.project_id === null ||
      (project && project.config_version === item.configVersion));
  const images = item.images.flatMap((ref) => {
    const source = sources.find((m) => m.id === ref.id);
    return source?.image && imageHash(source.image) === ref.hash
      ? [{ ...source, contextOrigin: ref.origin }]
      : [];
  });
  const missing = [...item.missing];
  if (
    item.source_ids.some((id) => !sources.some((m) => m.id === id)) ||
    images.length !== item.images.length
  )
    missing.push("有來源訊息已無法查看，請補充或重新確認需求");
  const {
    rows: [task],
  } = await c.query<Task>(
    `INSERT INTO tasks(group_id,project_id,title,summary,acceptance,missing,risk_reasons,source_ids,
        status,dedupe_key,project_routing,target_branch,branch_selection,question,assumptions,suggestions,discord_thread_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'awaiting_approval',$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
    [
      group.id,
      current ? item.project_id : null,
      item.title,
      item.summary,
      JSON.stringify(item.acceptance),
      JSON.stringify(missing),
      JSON.stringify(item.risk_reasons),
      item.source_ids,
      `pick-list:${list.id}:${item.id}`,
      JSON.stringify(
        current
          ? item.project_routing
          : {
              status: "uncertain",
              basis: "none",
              evidence: [],
              bindingVersion: group.binding_version,
              reason: "群組綁定或專案設定已更新，請重新指定專案與分支",
            },
      ),
      current ? item.target_branch : null,
      JSON.stringify(current ? item.branch_selection : null),
      JSON.stringify(item.question),
      JSON.stringify(item.assumptions),
      JSON.stringify(item.suggestions),
      item.discord_thread_id ?? null,
    ],
  );
  await c.query(
    "INSERT INTO task_versions(task_id,version,summary,acceptance) VALUES($1,$2,$3,$4)",
    [task.id, task.version, task.summary, JSON.stringify(task.acceptance)],
  );
  await saveTaskImageRefs(c, task, images);
  await recordContextEvidence(c, task.id, "triage-selected", item.evidence);
  if (current)
    await recordContextEvidence(c, task.id, "routing", item.routingEvidence);
  await db.audit(task.id, "triage", "你已從待挑選清單建立這張待確認任務", c);
  await approvalNotice(c, task, false);
}

const pickAction = z
  .object({
    version: z
      .number("請提供目前的清單版本")
      .int("清單版本必須是整數")
      .positive("清單版本必須大於零"),
    itemIds: z
      .array(z.uuid("請重新選取清單項目"), "請提供選取的清單項目")
      .max(20, "你一次最多能選取 20 個項目"),
  })
  .strict();

export function registerPickLists(app: FastifyInstance, db: Database) {
  app.post<{ Params: { id: string } }>(
    "/api/pick-lists/:id/resolve",
    async (req) => {
      const actor = await requireAdmin(db, req);
      const id = z.uuid("請重新開啟待挑選清單").parse(req.params.id);
      const { version, itemIds } = pickAction.parse(req.body);
      const chosen = new Set(itemIds);
      return db.transaction(async (c) => {
        const {
          rows: [group],
        } = await c.query<Group>(
          "SELECT g.* FROM groups g JOIN pick_lists l ON l.group_id=g.id WHERE l.id=$1 FOR UPDATE OF g",
          [id],
        );
        const {
          rows: [list],
        } = await c.query<StoredList>(
          `SELECT * FROM pick_lists WHERE id=$1 AND ${pending}`,
          [id],
        );
        if (!group || !list || list.version !== version)
          throw new AppError(409, "待挑選清單已更新或結束，請重新整理後查看");
        if (chosen.size && !group.enabled)
          throw new AppError(409, "你目前無法建立任務，請先到群組設定啟用群組");
        const items = list.items.filter((item) => chosen.has(item.id));
        if (items.length !== chosen.size)
          throw new AppError(400, "部分選取項目不在這張清單中，請重新選取");
        const sources = items.length
          ? (
              await c.query<Message>(
                `SELECT * FROM messages WHERE group_id=$1 AND id=ANY($2)
               AND NOT revoked AND received_at>message_retention_cutoff() FOR SHARE`,
                [group.id, items.flatMap((item) => item.source_ids)],
              )
            ).rows
          : [];
        const closed = await c.query(
          `UPDATE pick_lists SET items='[]',closed_at=now(),version=version+1
           WHERE id=$1 AND version=$2 AND ${pending}`,
          [id, version],
        );
        if (!closed.rowCount)
          throw new AppError(409, "待挑選清單已更新或結束，請重新整理後查看");
        for (const item of items)
          await createPickedTask(db, c, list, group, item, sources);
        await db.audit(
          null,
          "pick_list_resolved",
          items.length
            ? `${actor.login} 從待挑選清單建立了 ${items.length} 張任務`
            : `${actor.login} 選擇全部不做並結束待挑選清單`,
          c,
        );
        return { created: items.length };
      });
    },
  );
}
