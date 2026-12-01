import { maskCredentials } from "../shared/credentials.js";
import { createHash } from "node:crypto";
import type { PlanItem, PlanSelection } from "../shared/spec-plan.js";
import type { Message, Task } from "../shared/types.js";
import type { DbClient } from "./db.js";
import { sourceComponents, type PickItem } from "./pick-lists.js";
import { classifyRisk, redact } from "./policy.js";
import {
  changedSourceHashes,
  messageHash,
  readableToken,
} from "./task-context.js";

type Origin = Pick<
  PickItem,
  | "id"
  | "title"
  | "summary"
  | "acceptance"
  | "missing"
  | "risk_reasons"
  | "source_ids"
  | "discord_thread_id"
  | "evidence"
  | "images"
>;
type LiveMessage = Message & {
  content_revision: number;
  token: string | null;
  hash: string | null;
};
export type SourceSnapshot = Record<
  string,
  { fingerprint: string; sourceIds: string[] }
>;
const distinct = (values: string[]) => [...new Set(values)].sort();

function connected(items: Origin[], messages: LiveMessage[]) {
  if (
    !items.length ||
    new Set(items.map((i) => i.discord_thread_id ?? null)).size !== 1
  )
    return false;
  const components = sourceComponents(
    messages,
    items.map((i) => ({ sourceIds: i.source_ids })),
    messages,
  );
  const root = components.get(items[0].source_ids[0]);
  return (
    !!root &&
    items.every((i) => i.source_ids.some((id) => components.get(id) === root))
  );
}

export async function planSources(
  c: DbClient,
  groupId: string,
  source: PlanSelection,
) {
  const problems = new Map<string, string>();
  let detail = "";
  let origins: Origin[];
  let tasks: Task[] = [];
  if (source.kind === "list") {
    const list = (
      await c.query<{
        version: number;
        closed_at: Date | null;
        items: PickItem[];
      }>(
        "SELECT version,closed_at,items FROM pick_lists WHERE group_id=$1 AND id=$2",
        [groupId, source.id],
      )
    ).rows[0];
    origins = list?.items ?? [];
    if (!list || list.closed_at || list.version !== source.version)
      detail = "待挑選清單已更新或結束，請重新選取來源。";
  } else {
    const wanted = new Map(source.tasks.map((t) => [t.id, t.version]));
    tasks = (
      await c.query<Task>(
        "SELECT * FROM tasks WHERE group_id=$1 AND id=ANY($2) ORDER BY id FOR SHARE",
        [groupId, [...wanted.keys()]],
      )
    ).rows;
    if (tasks.length !== wanted.size || tasks.length !== source.tasks.length)
      detail = "選取的任務必須屬於同一群組且不可重複。";
    const ids = tasks.map((t) => t.id);
    const evidence = (
      await c.query<PickItem["evidence"][number] & { task_id: string }>(
        `SELECT e.* FROM task_context_evidence e JOIN tasks t ON t.id=e.task_id AND e.version=t.version
       WHERE t.id=ANY($1) AND e.phase='triage-selected' AND e.source_kind='message'`,
        [ids],
      )
    ).rows;
    const images = (
      await c.query<{
        task_id: string;
        id: string;
        hash: string;
        origin: "direct" | "rag";
      }>(
        `SELECT r.task_id,r.message_id AS id,r.source_hash AS hash,r.origin FROM task_image_refs r JOIN tasks t ON t.id=r.task_id AND r.task_version=t.version WHERE t.id=ANY($1)`,
        [ids],
      )
    ).rows;
    origins = tasks.map((t) => {
      if (
        t.version !== wanted.get(t.id) ||
        t.mode !== "change" ||
        t.status !== "awaiting_approval" ||
        t.approved_version !== null
      )
        problems.set(
          t.id,
          "任務已改版、核准或結束，請重新選取未核准的修改任務。",
        );
      return {
        ...t,
        evidence: evidence.filter((e) => e.task_id === t.id),
        images: images.filter((i) => i.task_id === t.id),
      };
    });
  }

  const ids = distinct(origins.flatMap((i) => i.source_ids));
  const messages = (
    await c.query<LiveMessage>(
      `SELECT m.id,m.type,m.content_revision,m.group_id,m.discord_thread_id,m.discord_message_id,m.quoted_id,m.document_name,m.document_error,
      m.text,m.image,m.image_mime,CASE WHEN m.type='image' THEN encode(sha256(m.image),'hex') ELSE ${messageHash} END AS hash,
      CASE WHEN m.type='image' THEN m.content_revision::text||':'||encode(sha256(m.image),'hex') ELSE ${readableToken} END AS token
     FROM messages m WHERE m.group_id=$1 AND m.id=ANY($2) AND NOT m.revoked AND m.received_at>message_retention_cutoff()
     ORDER BY m.id FOR SHARE`,
      [groupId, ids],
    )
  ).rows;
  if (source.kind === "list") {
    const locked = (
      await c.query(
        "SELECT version FROM pick_lists WHERE id=$1 AND group_id=$2 AND closed_at IS NULL FOR SHARE",
        [source.id, groupId],
      )
    ).rows[0];
    if (locked?.version !== source.version)
      detail = "待挑選清單已更新或結束，請重新選取來源。";
  }
  if (!origins.length) detail ||= "沒有可規劃的來源項目。";
  if (source.kind === "tasks" && !connected(origins, messages))
    detail ||= "請選取同一份規格的修改任務。";
  const snapshot: SourceSnapshot = {};
  const byId = new Map(messages.map((m) => [m.id, m]));
  const items: PlanItem[] = origins.map((origin) => {
    const sourceIds = distinct(origin.source_ids);
    if (!sourceIds.length)
      problems.set(origin.id, "來源沒有版本證據，請重新提出規格。");
    const tokens = sourceIds.map((id) => {
      const m = byId.get(id);
      let issue = "";
      if (
        !m ||
        (m.discord_thread_id ?? null) !== (origin.discord_thread_id ?? null)
      )
        issue = "來源已撤回、到期或不屬於這個討論串。";
      else if (!m.token)
        issue =
          redact(m.document_name ?? "來源內容") + "無法讀取，請重新提供規格。";
      else {
        const hashes =
          m.type === "image"
            ? origin.images.filter((i) => i.id === id).map((i) => i.hash)
            : origin.evidence
                .filter(
                  (e) => e.source_id === id && e.source_kind === "message",
                )
                .map((e) => e.source_hash);
        if (
          !hashes.length &&
          (m.content_revision > 0 || ["document", "image"].includes(m.type))
        )
          issue = "來源缺少版本證據，請從目前文件重新提出。";
        else if (hashes.some((h) => !h || h !== m.hash))
          issue = "來源正文已變更，請重新確認規格版本。";
      }
      if (issue) problems.set(origin.id, issue);
      return m?.token ?? null;
    });
    const fixed = classifyRisk(
      [
        origin.title,
        origin.summary,
        ...origin.acceptance,
        ...sourceIds.map((id) => byId.get(id)?.text),
      ].join("\n"),
      [],
    );
    const item = {
      id: origin.id,
      title: redact(origin.title),
      summary: redact(origin.summary),
      sourceIds,
      acceptance: origin.acceptance.map((text, n) => ({
        id: origin.id + "/" + (n + 1),
        text: redact(text),
      })),
      missing: origin.missing.map(redact),
      risks: distinct([
        ...origin.risk_reasons.map(redact),
        ...(fixed ? [fixed] : []),
      ]),
    };
    snapshot[item.id] = {
      sourceIds,
      fingerprint: createHash("sha256")
        .update(JSON.stringify([item, tokens]))
        .digest("hex"),
    };
    return item;
  });
  for (const t of tasks) {
    if (problems.has(t.id)) continue;
    if ((await changedSourceHashes(c, t, true)).size)
      problems.set(t.id, "任務採用的正文已變更，請重新確認。");
  }
  // 同張圖可被多項引用；只有全屬檢索引用時才標為檢索來源。
  const imageRefs = origins.flatMap((i) => i.images);
  for (const message of messages) {
    if (message.type !== "image") continue;
    const refs = imageRefs.filter((i) => i.id === message.id);
    message.contextOrigin =
      refs.length && refs.every((i) => i.origin === "rag") ? "rag" : "direct";
  }
  const sources = messages.map((m) => ({
    id: m.id,
    name: m.document_name ? redact(m.document_name) : null,
    text: m.text ? maskCredentials(m.text) : null,
    token: m.token,
  }));
  return {
    items,
    sourceIds: distinct(origins.flatMap(i => i.source_ids)),
    referencedImages: messages.filter(m => m.type === "image" && imageRefs.some(ref => ref.id === m.id && ref.hash === m.hash)),
    sources,
    snapshot,
    messages,
    detail: [...problems.values()][0] || detail || "",
    invalidItems: [...problems.keys()],
  };
}
