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
import { nextReviewHolds } from "../shared/review-holds.js";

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
  | "review_holds"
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

type OpenPickList = Pick<StoredList, "items"> & {
  root_id: string;
  root_type: Message["type"] | null;
};

export async function matchingPickLists(
  c: DbClient,
  groupId: string,
  threadId: string | null,
  ids: string[],
) {
  return (
    await c.query<OpenPickList>(
      `SELECT l.root_id,l.items,m.type AS root_type
     FROM pick_lists l LEFT JOIN messages m ON m.id=l.root_id AND m.group_id=l.group_id
     WHERE l.group_id=$1 AND l.closed_at IS NULL AND
       (l.items->0->>'discord_thread_id') IS NOT DISTINCT FROM $2::text
       AND (l.root_id=ANY($3) OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(l.items) i WHERE i->'source_ids' ?| $3::text[]
       )) ORDER BY l.created_at,l.id`,
      [groupId, threadId, ids],
    )
  ).rows;
}

// 文件只在修改項目實際採用時入圖。圖上的邊表示來源相關，不會替項目增添證據。
function documentComponents(messages: Message[], changes: TriageDecision[]) {
  const cited = new Set(changes.flatMap((d) => d.sourceIds));
  const documents = messages.filter(
    (m) => cited.has(m.id) && hasDocumentText(m),
  );
  const components = new Map<string, string>();
  if (!documents.length) return components;

  const sources = messages.filter(
    (m) => cited.has(m.id) || (!m.contextOnly && m.type !== "document"),
  );
  const edges = new Map(sources.map((m) => [m.id, new Set<string>()]));
  function connect(a: string, b: string) {
    edges.get(a)!.add(b);
    edges.get(b)!.add(a);
  }
  const owners = new Map<string, string>();
  for (const m of sources) {
    const owner = m.discord_message_id ?? m.id;
    const first = owners.get(owner);
    if (first) connect(first, m.id);
    else owners.set(owner, m.id);
  }
  for (const m of sources) {
    const parent = m.quoted_id && (owners.get(m.quoted_id) ?? m.quoted_id);
    if (parent && edges.has(parent)) connect(m.id, parent);
  }
  for (const d of changes) {
    const ids = d.sourceIds.filter((id) => edges.has(id));
    for (const id of ids.slice(1)) connect(ids[0], id);
  }
  // 先完成所有連線，再用最小文件 ID 標示區域。改標籤不會改變成員。
  for (const root of documents.map((m) => m.id).sort()) {
    const stack = [root];
    while (stack.length) {
      const id = stack.pop()!;
      if (components.has(id)) continue;
      components.set(id, root);
      for (const next of edges.get(id)!) stack.push(next);
    }
  }
  return components;
}

function textListRoot(d: TriageDecision, roots: Map<string, Message>) {
  let root = d.sourceIds.find((id) => roots.has(id));
  // 同一段清單的分則訊息可用 LINE 回覆連回同一則根訊息。
  const visited = new Set<string>();
  while (root && !visited.has(root)) {
    visited.add(root);
    const parent = roots.get(root)?.quoted_id;
    if (!parent || !roots.has(parent) || visited.has(parent)) break;
    root = parent;
  }
  return root;
}

export function pickItemKey(
  item: Pick<PickItem, "title" | "summary" | "source_ids">,
) {
  return JSON.stringify([
    item.title,
    item.summary,
    [...new Set(item.source_ids)].sort(),
  ]);
}

export function pickGroups(
  mode: Group["trigger_mode"],
  messages: Message[],
  decisions: TriageDecision[],
  openLists: OpenPickList[] = [],
) {
  const joined = new Map<
    TriageDecision,
    {
      root: string;
      textRoot?: string;
      sourceIds: string[];
      omitSourceRisk: boolean;
    }
  >();
  if (mode !== "auto") return joined;
  const fresh = new Set(
    messages.filter((m) => !m.contextOnly).map((m) => m.id),
  );
  const changes = decisions.filter(
    (d) =>
      ["request", "clarification"].includes(d.kind) &&
      d.taskType !== "query" &&
      !d.relatedTaskId &&
      !d.relatedListItemId &&
      d.sourceIds.some((id) => fresh.has(id)),
  );
  const components = documentComponents(messages, changes);
  const texts = new Map(
    messages
      .filter((m) => !m.contextOnly && m.type === "text")
      .map((m) => [m.id, m]),
  );
  const buckets = new Map<string, Map<TriageDecision, string>>();
  for (const d of changes) {
    const doc = d.sourceIds.find((id) => components.has(id));
    const root = doc ? components.get(doc) : textListRoot(d, texts);
    if (!root) continue;
    const items = buckets.get(root) ?? new Map<TriageDecision, string>();
    items.set(
      d,
      JSON.stringify([
        redact(d.title.trim()) || "待確認需求",
        redact(d.summary).trim(),
      ]),
    );
    buckets.set(root, items);
  }

  const available = openLists.map((list) => ({
    ...list,
    sourceIds: new Set(list.items.flatMap((item) => item.source_ids)),
    keys: new Set(list.items.map(pickItemKey)),
  }));
  for (const [root, items] of buckets) {
    const document = components.has(root);
    const reachesThreshold = new Set(items.values()).size >= 3;
    const componentLists = document
      ? available.filter(
          (list) =>
            components.get(list.root_id) === root ||
            [...list.sourceIds].some((id) => components.get(id) === root),
        )
      : [];
    for (const d of items.keys()) {
      const sourceIds = document
        ? d.sourceIds
        : [...new Set([root, ...d.sourceIds])];
      const open = document
        ? componentLists
        : available.filter(
            (list) =>
              list.root_id === root ||
              (list.root_type === "document" &&
                sourceIds.some((id) => list.sourceIds.has(id))),
          );
      if (!open.length && !reachesThreshold) continue;
      const key =
        open.length > 1 &&
        pickItemKey({
          title: redact(d.title.trim()) || "待確認需求",
          summary: redact(d.summary).trim(),
          source_ids: sourceIds,
        });
      // 相同來源的重送留在原單；其他項目選最早開啟且符合條件的清單。
      const owner = key ? open.find((list) => list.keys.has(key)) : undefined;
      joined.set(d, {
        root: owner?.root_id ?? open[0]?.root_id ?? root,
        textRoot: document ? undefined : root,
        sourceIds,
        omitSourceRisk: !document && reachesThreshold,
      });
    }
  }
  return joined;
}

const pending = "closed_at IS NULL";
export const pickListNotice = "n.kind='approval' AND n.task_id IS NULL AND n.dedupe_key LIKE 'pick-list:%'";
export const livePickListNotice = `EXISTS (
  SELECT 1 FROM pick_lists l WHERE l.closed_at IS NULL AND l.id::text=split_part(n.dedupe_key,':',2)
    AND n.id=(
      SELECT notice.id FROM notifications notice WHERE notice.kind='approval' AND notice.task_id IS NULL
        AND (notice.dedupe_key='pick-list:'||l.id OR notice.dedupe_key ~ ('^pick-list:'||l.id||':[0-9]+$'))
      ORDER BY coalesce(nullif(split_part(notice.dedupe_key,':',3),''),'1')::numeric DESC LIMIT 1
    )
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
    const existing = new Set(prior.items.map(pickItemKey));
    const newItems = items.filter(item => !existing.has(pickItemKey(item)));
    if (newItems.length) {
      const { rows: [updated] } = await c.query<{ version: number }>(
        "UPDATE pick_lists SET items=items || $2::jsonb,version=version+1 WHERE id=$1 RETURNING version",
        [prior.id, JSON.stringify(newItems)],
      );
      await c.query(
        "INSERT INTO notifications(kind,dedupe_key,text) VALUES('approval',$1,$2)",
        [`pick-list:${prior.id}:${updated.version}`, `待挑選清單新增 ${newItems.length} 項，目前共 ${prior.items.length + newItems.length} 項，請到看板收件匣挑選要建立的任務。`],
      );
    }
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
    review_holds: nextReviewHolds(
      prior.review_holds,
      1,
      item.review_holds ?? {},
      item.branch_selection?.basis === "explicit" ? "branch" : undefined,
    ),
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
  const sourceChanged =
    item.source_ids.some((id) => !sources.some((m) => m.id === id)) ||
    images.length !== item.images.length;
  if (sourceChanged)
    missing.push("有來源已無法查看或內容已變更，請查看任務的來源狀態。");
  const {
    rows: [task],
  } = await c.query<Task>(
    `INSERT INTO tasks(group_id,project_id,title,summary,acceptance,missing,risk_reasons,source_ids,
        status,dedupe_key,project_routing,target_branch,branch_selection,question,assumptions,suggestions,discord_thread_id,review_holds)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'awaiting_approval',$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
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
      nextReviewHolds(item.review_holds, 1, { source: sourceChanged }),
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
    itemIds: z.array(z.uuid("請重新選取清單項目"), "請提供選取的清單項目"),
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
        // 依專案 ID 一次鎖住，順序和群組設定相同，不受清單項目的順序影響。
        await c.query(
          `SELECT p.id FROM projects p JOIN group_projects gp ON gp.project_id=p.id
           WHERE gp.group_id=$1 AND p.id=ANY($2::uuid[]) ORDER BY p.id FOR SHARE OF p`,
          [group.id, items.map((item) => item.project_id)],
        );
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
