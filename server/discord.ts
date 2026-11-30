import type { Database, DbClient } from "./db.js";
import { discordId } from "./chat-platform.js";
import { discordImageUrl } from "./chat-image.js";
import { documentName } from "./document-text.js";
import { invalidateMessageSources } from "./message-sources.js";
import { isProgressCommand, isTaskCommand } from "../shared/chat.js";
import { containsCredential, redact } from "./policy.js";
import { discordDeliveryNotes, discordServiceText } from "../shared/status-glossary.js";
import { recordHealth } from "./health.js";
import { clearEmptyTriageWindow } from "./triage-window.js";
import { applyAnswer, questionByQuote } from "./answers.js";
import {
  detailRequest,
  groupRepliesOn,
  honestAck,
  notifyGroupDirect,
  type ReplyMode,
} from "./group-replies.js";
import {
  handleDiscordInteraction,
  handleDiscordPrivate,
  replyDiscordText,
  registerDiscordCommands,
  type DiscordInteraction,
  type DiscordPrivateMessage,
} from "./discord-interactions.js";
import { discordStatus, type DiscordChatPlatform } from "./discord-platform.js";

type Source = { id: string; channel: string };
export type DiscordDocument = { name: string; size: number; url: string };
export type DiscordMessageEvent =
  | (Source & {
      type: "create";
      name: string;
      author: { id: string; name: string; bot?: boolean };
      text: string;
      images: readonly string[];
      documents?: readonly DiscordDocument[];
      quotedId?: string;
      parentChannel?: string;
      /** 斜線指令以互動識別碼保存，另記下可供群組回覆的原始互動訊息。 */
      interactionReplyId?: string | null;
      botId: string;
    })
  | (Source & {
      type: "update";
      editedAt: string;
      text?: string;
      images?: readonly string[];
      documents?: readonly DiscordDocument[];
      botId: string;
    })
  | (Source & { type: "delete" });

type ExistingMessage = {
  discord_thread_id: string | null;
  id: string;
  user_id: string | null;
  sender_name: string | null;
  text: string | null;
  quoted_id: string | null;
  image_source_url: string | null;
  document_url: string | null;
  document_name: string | null;
  document_size: number | null;
  discord_edited_at: Date | null;
  revoked: boolean;
  processed: boolean;
  trigger_mode: string;
  needs_source_review: boolean;
  expired: boolean;
};

type Group = {
  enabled: boolean;
  trigger_mode: "auto" | "command";
  reply_mode: ReplyMode;
  replies: boolean;
};

function messageRows(
  id: string,
  text: string,
  urls: readonly string[],
  documents: readonly DiscordDocument[],
  previous: Map<string, ExistingMessage>,
) {
  const images = urls.flatMap((raw) => {
    const url = discordImageUrl(raw);
    return url
      ? [
          {
            id: `${id}:image:${new URL(url).pathname.split("/")[3]}`,
            text: null,
            url,
            document: null,
          },
        ]
      : [];
  });
  const files = documents.flatMap((file) => {
    const url = discordImageUrl(file.url);
    if (!url) return [];
    const name = redact(documentName(file.name)) || "未命名文件";
    return [
      {
        id: `${id}:document:${new URL(url).pathname.split("/")[3]}`,
        text: null,
        url: null,
        document: { url, name, size: file.size },
      },
    ];
  });
  // 沒有說明時以第一份附件代表主訊息。已有獨立來源的文件要保留原 ID，
  // 否則移除甲後，仍引用乙的項目會被當成引用已消失的來源。
  const attachments = [...images, ...files];
  const primary = text ? -1 : attachments.findIndex(row => !row.document || !previous.has(row.id));
  const first = primary < 0 ? undefined : attachments.splice(primary, 1)[0];
  const caption = text || (!first && attachments.length ? "" : null);
  return [
    { id, text: caption, url: first?.url ?? null, document: first?.document ?? null },
    ...attachments,
  ];
}

const attachmentKey = (url: string | null) =>
  url ? new URL(url).pathname : null;

function sameDocument(old: ExistingMessage, doc: DiscordDocument | null) {
  return doc
    ? attachmentKey(old.document_url) === attachmentKey(doc.url) &&
        old.document_name === doc.name && Number(old.document_size) === doc.size
    : old.document_url === null;
}

export async function ingestDiscord(db: Database, event: DiscordMessageEvent, platform?: DiscordChatPlatform) {
  if (
    event.type === "create" &&
    (event.author.bot || event.author.id === event.botId)
  )
    return;
  const channelId = discordId(event.channel);
  const id = discordId(event.id);
  const editedAt = event.type === "update" ? new Date(event.editedAt) : null;
  if (editedAt && !Number.isFinite(editedAt.getTime())) return;

  let openedThread: string | null = null;
  let attemptedThread = false;
  if (platform && event.type === "create" && !event.parentChannel && !isProgressCommand(event.text) &&
      (isTaskCommand(event.text) || event.text.includes(`<@${event.botId}>`) || event.text.includes(`<@!${event.botId}>`))) {
    const [enabled] = await db.query(`SELECT 1 FROM groups WHERE id=$1 AND platform='discord' AND enabled AND left_at IS NULL AND reply_mode<>'off' AND discord_reply_location='thread' AND ${groupRepliesOn} AND NOT EXISTS(SELECT 1 FROM messages WHERE id=$2)`, [channelId,id]);
    if (enabled) {
      attemptedThread = true;
      const name = Array.from(redact(event.text).replace(/^\/任務\s*|<@!?\d+>/g, "").trim() || "需求").slice(0, 90).join("");
      try {
        openedThread = await platform.startThread(event.channel, event.interactionReplyId ?? event.id, name);
      } catch (error) {
        await db.query("UPDATE groups SET discord_thread_warning=$2 WHERE id=$1", [
          channelId, discordStatus(error) === 403 ? discordDeliveryNotes.createThread : discordDeliveryNotes.startThread,
        ]);
      }
    }
  }

  return db.transaction(async (c) => {
    const threadId =
      event.type === "create" && event.parentChannel ? channelId : openedThread;
    // 編輯與撤回依已保存的頻道核對，討論串離開快取後仍可處理。
    const groupId =
      event.type === "create"
        ? discordId(event.parentChannel ?? event.channel)
        : (
            await c.query<{ group_id: string }>(
              `SELECT group_id FROM messages WHERE id=$1 AND CASE WHEN EXISTS(SELECT 1 FROM discord_request_threads r WHERE r.source_id=messages.id) THEN group_id ELSE COALESCE(discord_thread_id,group_id) END=$2`,
              [id, channelId],
            )
          ).rows[0]?.group_id;
    if (!groupId) return;
    if (event.type === "create") {
      await c.query(
        "INSERT INTO groups(id,name,platform,reply_mode) VALUES($1,$2,'discord','off') ON CONFLICT DO NOTHING",
        [groupId, redact(event.name)],
      );
    }
    // 與群組設定及判讀結算採相同的加鎖順序，讓編輯、撤回與入列各自完整生效。
    const group = (
      await c.query<Group>(
        `SELECT enabled,trigger_mode,reply_mode,${groupRepliesOn} AS replies
         FROM groups WHERE id=$1 AND platform='discord' FOR UPDATE`,
        [groupId],
      )
    ).rows[0];
    if (!group) return;
    const existing = (
      await c.query<ExistingMessage>(
        `SELECT id,user_id,sender_name,text,quoted_id,image_source_url,document_name,document_size,document_url,discord_thread_id,discord_edited_at,revoked,processed,trigger_mode,needs_source_review,
         received_at<=message_retention_cutoff() AS expired
       FROM messages WHERE (id=$1 OR discord_message_id=$1) AND group_id=$2 ORDER BY id FOR UPDATE`,
        [id, groupId],
      )
    ).rows;
    const original = existing.find((row) => row.id === id);
    if (event.type === "create" ? original : !original || original.revoked)
      return;
    if (openedThread) await c.query("INSERT INTO discord_request_threads(thread_id,group_id,source_id) VALUES($1,$2,$3)", [openedThread,groupId,id]);
    if (event.type === "delete") {
      const ids = existing.filter((row) => !row.revoked).map((row) => row.id);
      await clearDiscordMessages(c, ids);
      await invalidateMessageSources(
        db,
        c,
        groupId,
        ids,
        `${id}:delete`,
        "撤回",
      );
      await clearEmptyTriageWindow(c, groupId);
      return;
    }
    if (
      event.type === "update" &&
      (!original ||
        original.expired ||
        (original.discord_edited_at && editedAt! <= original.discord_edited_at))
    )
      return;

    let quote =
      event.type === "create" && event.quotedId
        ? discordId(event.quotedId)
        : original?.quoted_id;
    const noticeById = async (noticeId: string, questionOnly: boolean) =>
      (
        await c.query<{ kind: string; answer: string | null }>(
          `SELECT n.kind,t.answer FROM notifications n JOIN tasks t ON t.id=n.task_id
         WHERE n.sent_message_id=$1 AND n.group_id=$2 AND t.group_id=$2
           AND (NOT $3 OR n.kind='group_question') LIMIT 1`,
          [noticeId, groupId, questionOnly],
        )
      ).rows[0];
    let quotedNotice = quote ? await noticeById(quote, false) : undefined;
    // 從訊息開啟的討論串與起始訊息共用識別碼。
    if (
      !quotedNotice &&
      threadId &&
      threadId !== quote &&
      event.type === "create" &&
      !isTaskCommand(event.text)
    ) {
      quotedNotice = await noticeById(threadId, true);
      if (quotedNotice) quote = threadId;
      else if (!quote) {
        const questions = (await c.query<{sent_message_id:string}>(`SELECT n.sent_message_id FROM notifications n JOIN tasks t ON t.id=n.task_id JOIN discord_request_threads r ON r.thread_id=t.discord_thread_id AND r.group_id=t.group_id WHERE r.thread_id=$1 AND r.group_id=$2 AND n.kind='group_question' AND n.sent_message_id IS NOT NULL AND t.status='awaiting_approval' AND t.question IS NOT NULL AND n.dedupe_key='group:question:'||t.id||':'||t.version LIMIT 2`, [threadId,groupId])).rows;
        if (questions.length === 1) {
          quote = questions[0].sent_message_id;
          quotedNotice = await noticeById(quote,true);
        }
      }
    }
    const sensitive =
      quotedNotice &&
      quotedNotice.kind === "group_question" &&
      containsCredential(event.text ?? "");
    const text = sensitive
      ? "[已略過含憑證的回答]"
      : event.text === undefined
        ? (original?.document_name ? "" : original?.text ?? "")
        : redact(event.text);
    const active = existing.filter((row) => !row.revoked);
    const urls =
      event.images ?? active.flatMap((row) => row.image_source_url ?? []);
    const documents = event.documents ?? active.flatMap((row) =>
      row.document_url && row.document_name
        ? [{ url: row.document_url, name: row.document_name, size: Number(row.document_size) }]
        : []);
    const previous = new Map(active.map((row) => [row.id, row]));
    const rows = messageRows(id, text, urls, documents, previous);
    if (event.type === "update") {
      const modified = rows.filter(row => {
        const old = previous.get(row.id);
        return !old || (!old.document_name && old.text !== row.text) ||
          attachmentKey(old.image_source_url) !== attachmentKey(row.url) || !sameDocument(old, row.document);
      });
      const current = new Set(rows.map(row => row.id));
      const removed = active.filter(row => !current.has(row.id));
      if (!modified.length && !removed.length) {
        for (const row of rows) {
          if (row.document && previous.get(row.id)?.document_url !== row.document.url)
            await c.query("UPDATE messages SET document_url=$2 WHERE id=$1", [row.id, row.document.url]);
        }
        await c.query("UPDATE messages SET discord_edited_at=$2 WHERE id=$1", [
          id,
          editedAt,
        ]);
        return;
      }
      // 只移除文件時，其他清單項目的正文仍相同。已建立任務照原規則撤銷核准。
      const onlyRemovedDocuments = removed.every(row => row.document_url) &&
        modified.every(row => row.id === id && previous.get(id)?.document_url &&
          !row.text && !row.document && !row.url);
      const removedIds = removed.map(row => row.id);
      await invalidateMessageSources(
        db, c, groupId, [...previous.keys()], `${id}:edit:${event.editedAt}`, "編輯",
        onlyRemovedDocuments ? [...removedIds, ...modified.map(row => row.id)] : undefined,
      );
      await clearDiscordMessages(c, removedIds);
    }

    const review =
      event.type === "update" &&
      [...previous.values()].some(
        (row) =>
          row.needs_source_review ||
          (row.processed && row.trigger_mode !== "chat"),
      );
    const user =
      event.type === "create" ? discordId(event.author.id) : original!.user_id;
    const sender =
      event.type === "create"
        ? redact(event.author.name)
        : original!.sender_name;
    const command =
      isTaskCommand(text) ||
      text.includes(`<@${event.botId}>`) ||
      text.includes(`<@!${event.botId}>`);
    const progress = isProgressCommand(text);
    const detail =
      quotedNotice &&
      quotedNotice.kind === "group_answered" &&
      detailRequest.test(text)
        ? quotedNotice.answer
        : null;
    const asked =
      !progress &&
      !sensitive &&
      event.type === "create" &&
      group.enabled &&
      quote &&
      text.trim() &&
      quotedNotice &&
      quotedNotice.kind === "group_question" &&
      (await questionByQuote(c, groupId, quote));
    const botReply =
      !!quotedNotice && !!text.trim() && !progress && !detail && !sensitive;
    const eligible =
      group.enabled &&
      !sensitive &&
      !progress &&
      !detail &&
      (group.trigger_mode === "auto" || command || botReply);
    for (const row of rows) {
      const old = previous.get(row.id);
      await c.query(
        `INSERT INTO messages(id,group_id,discord_message_id,discord_edited_at,user_id,sender_name,type,text,quoted_id,
          image_source_url,trigger_mode,processed,needs_source_review,received_at,bot_reply,discord_reply_message_id,discord_thread_id,
          document_url,document_name,document_size)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,COALESCE((SELECT received_at FROM messages WHERE id=$3),now()),$14,$15,$16,$17,$18,$19)
         ON CONFLICT(id) DO UPDATE SET discord_edited_at=EXCLUDED.discord_edited_at,user_id=EXCLUDED.user_id,
          sender_name=EXCLUDED.sender_name,type=EXCLUDED.type,quoted_id=EXCLUDED.quoted_id,
          text=CASE WHEN $20 THEN messages.text ELSE EXCLUDED.text END,
          document_error=CASE WHEN $20 THEN messages.document_error END,
          document_url=EXCLUDED.document_url,document_name=EXCLUDED.document_name,document_size=EXCLUDED.document_size,
          image=CASE WHEN messages.image_source_url=EXCLUDED.image_source_url THEN messages.image END,
          image_mime=CASE WHEN messages.image_source_url=EXCLUDED.image_source_url THEN messages.image_mime END,
          image_source_url=EXCLUDED.image_source_url,
          content_attempts=CASE WHEN $20 AND (messages.text IS NOT NULL OR messages.document_error IS NOT NULL) THEN messages.content_attempts ELSE 0 END,
          trigger_mode=EXCLUDED.trigger_mode,processed=EXCLUDED.processed,
          revoked=false,batch_id=NULL,triage_defer=NULL,needs_source_review=EXCLUDED.needs_source_review,bot_reply=EXCLUDED.bot_reply,
          content_revision=messages.content_revision+1`,
        [
          row.id,
          groupId,
          event.type === "create" && event.interactionReplyId !== undefined && row.id === id
            ? null
            : id,
          editedAt,
          user,
          sender,
          row.document ? "document" : row.url ? "image" : row.text !== null ? "text" : "attachment",
          row.text,
          row.id === id ? (quote ?? null) : null,
          row.url,
          eligible ? (command || botReply ? "command" : "auto") : "chat",
          !eligible || !!asked,
          review,
          row.id === id && botReply,
          event.type === "create" && event.interactionReplyId
            ? discordId(event.interactionReplyId)
            : null,
          threadId ?? original?.discord_thread_id ?? (channelId === groupId ? null : channelId),
          row.document?.url ?? null,
          row.document?.name ?? null,
          row.document?.size ?? null,
          !!(row.document && old && sameDocument(old, row.document)),
        ],
      );
    }
    if (attemptedThread && eligible) {
      await notifyGroupDirect(c, groupId, null, "request_ack", `request_ack:${id}`, await honestAck(c, groupId), id);
    }
    if (asked) {
      const result = await applyAnswer(
        db,
        c,
        asked,
        text,
        "群組成員（Discord）",
        false,
        id,
      );
      if (group.replies && group.reply_mode !== "off")
        return { answer: result.status } as const;
    } else if (eligible)
      await c.query(
        "UPDATE groups SET first_pending_at=COALESCE(first_pending_at,now()),last_pending_at=now() WHERE id=$1",
        [groupId],
      );
    else if (event.type === "update") await clearEmptyTriageWindow(c, groupId);
    if (
      event.type === "create" &&
      group.replies &&
      group.reply_mode !== "off"
    ) {
      if (progress) return { progress: group.enabled } as const;
      if (sensitive) return { credential: true } as const;
      if (detail && group.enabled)
        return { detail } as const;
    }
  });
}

async function clearDiscordMessages(c: DbClient, ids: string[]) {
  if (ids.length)
    await c.query(
      `UPDATE messages SET text=NULL,image=NULL,image_mime=NULL,image_source_url=NULL,document_url=NULL,document_name=NULL,document_size=NULL,document_error=NULL,user_id=NULL,sender_name=NULL,
     quoted_id=NULL,revoked=true,processed=true,content_revision=content_revision+1 WHERE id=ANY($1::text[])`,
      [ids],
    );
}

export interface DiscordGateway {
  start(
    token: string,
    callbacks: {
      event(event: DiscordMessageEvent): Promise<void>;
      interaction?(event: DiscordInteraction): Promise<void>;
      privateMessage?(event: DiscordPrivateMessage): Promise<void>;
      health(state: "connecting" | "connected" | "disconnected"): Promise<void>;
    },
  ): void;
  stop(): Promise<void>;
}

export function startDiscord(
  db: Database,
  token: string | undefined | null,
  createGateway: () => DiscordGateway,
  platform?: DiscordChatPlatform,
  applicationId?: string,
) {
  let gateway: DiscordGateway | undefined;
  let messages = Promise.resolve();
  let health = Promise.resolve();
  let registration: Promise<void> | undefined;
  const inFlight = new Set<Promise<void>>();
  const handle = (work: Promise<void>) => {
    const settled = work
      .catch(() => {
        console.warn("無法完成 Discord 回應，請確認資料庫連線與機器人權限。");
      })
      .finally(() => inFlight.delete(settled));
    inFlight.add(settled);
    return settled;
  };
  const report = (state: keyof typeof discordServiceText) => {
    if (state === "connected" && platform && applicationId && !registration) {
      registration = registerDiscordCommands(
        platform.rest,
        applicationId,
      ).catch(() => {
        registration = undefined;
        console.warn(
          "無法註冊 Discord 斜線指令，請確認應用程式 ID 與機器人設定。",
        );
      });
    }
    health = health.then(() =>
      recordHealth(
        db,
        "discord",
        // Discord 是選用功能：沒設定不算異常，冒煙測試與系統檢查才不會誤報。
        state === "connected" || state === "unconfigured",
        discordServiceText[state],
      ).catch(() => {
        console.warn("無法保存 Discord 連線狀態，請確認資料庫連線。");
      }),
    );
    return health;
  };
  if (!token) void report(token === null ? "configError" : "unconfigured");
  else {
    void report("connecting");
    try {
      gateway = createGateway();
      gateway.start(token, {
        event(event) {
          messages = messages
            .then(async () => {
              const reply = await ingestDiscord(db, event, platform);
              if (reply && platform)
                void handle(replyDiscordText(db, platform, event, reply));
            })
            .catch(() => {
              console.warn("無法保存 Discord 訊息，請確認資料庫連線。");
            });
          return messages;
        },
        interaction:
          platform &&
          ((event) =>
            event.kind === "answer" || event.applicationId === applicationId
              ? handle(handleDiscordInteraction(db, platform, event))
              : Promise.resolve()),
        privateMessage:
          platform &&
          ((event) => handle(handleDiscordPrivate(db, platform, event))),
        health: report,
      });
    } catch {
      void report("disconnected");
    }
  }
  return {
    async stop() {
      await gateway?.stop();
      await Promise.all([messages, health, registration]);
      await Promise.all(inFlight);
    },
  };
}
