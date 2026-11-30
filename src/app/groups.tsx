import {
  DataList,
  DataListFrame,
  DataListHeader,
  EmptyState,
  InlineNotice,
  ListRow,
  ListRowButton,
  Toolbar,
} from "@/components/ui/layout";
import {
  discordGroupReplyLabels,
  groupLabels,
  groupPageText,
  groupPlatformLabels,
  groupChangeStatsText,
  groupStatus,
  isUnnamedLineGroup,
} from "../../shared/status-glossary.js";
import { legacyTriageStep, noTriageDiagnostic, triageNextStep, triageReason, triageStages,
  type SourceCounts, type TriageDiagnostic } from "../../shared/triage-diagnostic.js";
import { mostlyRejected } from "../../shared/group-stats.js";
import { groupReplyStatus } from "../../shared/group-reply-status.js";
import { useEffect, useState } from "react";
import {
  AlertCircle,
  Check,
  MessageSquare,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import type { DashboardGroup, Group, Memory } from "../../shared/types.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { Separator, Switch } from "@/components/ui/form-controls";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { type Request, type Run, type State, date } from "./shared";
import { pickSettings } from "./settings";
import { ConfirmButton } from "./confirm";
import { useGuard, useUnsaved } from "./unsaved";

// 群組開著但沒有任何「已啟用且驗證過」的專案時，收到需求也沒辦法派工。
const usable = (g: Group, state: State) =>
  state.projects.some(
    (p) => g.project_ids.includes(p.id) && p.enabled && p.validated_at,
  );
// LINE 的多人聊天室（不是群組）沒有名稱可同步，讓管理者自己取名。
const room = (g: Group) => g.platform === "line" && g.id.startsWith("R");
const groupName = (g: Group) =>
  isUnnamedLineGroup(g) ? groupPageText.unnamed : g.name;
const createdDate = new Intl.DateTimeFormat("zh-TW", {
  timeZone: "Asia/Taipei",
  year: "numeric",
  month: "numeric",
  day: "numeric",
});
// 這些狀態的任務會因為群組綁定變更而退回待審核。
const underway = ["queued", "budget_wait", "failed", "running", "reviewing"];
const noProjectHint =
  "這個群組沒有可用的專案（沒綁定、專案停用、還沒驗證，或儲存庫找不到），收到的需求目前沒辦法派工。";

const memorySource: Record<Memory["source"], string> = {
  ai: "AI 自動記住",
  chat: "群組要求",
  admin: "管理者",
};

export function GroupStatusBadge({
  group,
  state,
}: {
  group: Group;
  state: State;
}) {
  const status = groupStatus(group, usable(group, state));
  const variant = {
    left: "secondary",
    disabled: "secondary",
    stopped: "danger",
    error: "warn",
    ready: "good",
    unbound: "warn",
  } as const;
  return (
    <Badge
      variant={variant[status]}
      title={
        status === "unbound"
          ? noProjectHint
          : status === "stopped" || status === "error"
            ? (group.triage_error ?? undefined)
            : undefined
      }
    >
      {groupLabels[status]}
    </Badge>
  );
}

// 單筆記憶：顯示來源，可直接修改內容與對應專案或刪除。
function MemoryItem({
  memory: m,
  state,
  group: g,
  busy,
  run,
  request,
}: {
  memory: Memory;
  state: State;
  group: Group;
  busy: boolean;
  run: Run;
  request: Request;
}) {
  const [editing, setEditing] = useState(false),
    [content, setContent] = useState(m.content),
    [project, setProject] = useState(m.project_id ?? "none");
  const projectLabel = state.projects.find((p) => p.id === m.project_id)?.name;
  if (editing)
    return (
      <li>
        <form
          className="grid gap-2 p-3 sm:grid-cols-form-action"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await request(`/api/memories/${m.id}`, "PUT", {
                content,
                project_id: project === "none" ? null : project,
              });
              setEditing(false);
            }, "已更新記憶");
          }}
        >
          <Input
            aria-label="記憶內容"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            minLength={2}
            required
            autoFocus
          />
          <Select value={project} onValueChange={setProject}>
            <SelectTrigger className="w-full" aria-label="對應專案">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">不指定專案</SelectItem>
              {state.projects
                .filter((p) => g.project_ids.includes(p.id))
                .map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
          <div className="flex gap-1">
            <Button size="sm" disabled={busy}>
              儲存
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setContent(m.content);
                setProject(m.project_id ?? "none");
                setEditing(false);
              }}
            >
              取消
            </Button>
          </div>
        </form>
      </li>
    );
  return (
    <li className="flex items-start gap-2 py-2.5 pr-1.5 pl-3">
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm wrap-anywhere">{m.content}</span>
        <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground wrap-anywhere">
          <span className={m.source === "ai" ? "text-info" : undefined}>
            {memorySource[m.source] ?? "群組要求"}
          </span>
          {projectLabel && <span>{projectLabel}</span>}
          {m.project_id && !g.project_ids.includes(m.project_id) && (
            <span className="text-warn">
              專案已不在此群組，AI 暫不使用這條記憶
            </span>
          )}
          <time dateTime={m.created_at}>{date(m.created_at)}</time>
        </span>
      </span>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="修改記憶"
        title="修改"
        disabled={busy}
        onClick={() => setEditing(true)}
      >
        <Pencil />
      </Button>
      <ConfirmButton
        variant="ghost"
        size="icon-sm"
        aria-label="刪除記憶"
        disabled={busy}
        title="刪除這條記憶？"
        description="刪除後 AI 判讀這個群組的需求時不會再參考它，也不能復原。"
        confirm="刪除記憶"
        onConfirm={() =>
          run(() => request(`/api/memories/${m.id}`, "DELETE"), "已刪除記憶")
        }
      >
        <Trash2 />
      </ConfirmButton>
    </li>
  );
}

export function GroupsView({
  state,
  busy,
  run,
  request,
  openSettings,
  bindingProjectId,
  finishBinding,
}: {
  state: State;
  busy: boolean;
  run: Run;
  request: Request;
  openSettings: () => void;
  bindingProjectId: string | null;
  finishBinding: () => void;
}) {
  const available = state.groups.filter((g) => !g.left_at);
  const binding = state.projects.find(
    (p) => p.id === bindingProjectId && !p.repo_missing_at,
  );
  const [openId, setOpenId] = useState<string | null>(
    binding && available.length === 1 ? available[0].id : null,
  );
  const [platform, setPlatform] = useState<Group["platform"] | "all">("all");
  const guard = useGuard();
  const open = state.groups.find((g) => g.id === openId);
  if (!state.groups.length)
    return (
      <Card>
        <EmptyState icon={<MessageSquare />} title="還沒有群組">
          把機器人加入 LINE 群組或 Discord
          伺服器，再在群組或文字頻道傳一則訊息。
        </EmptyState>
      </Card>
    );
  // 機器人已離開的群組放在頁尾，仍可查看紀錄。
  const matches = state.groups.filter(
    (g) => platform === "all" || g.platform === platform,
  );
  const present = matches.filter((g) => !g.left_at);
  const departed = matches.filter((g) => g.left_at);
  const states = present.map((g) => groupStatus(g, usable(g, state)));
  const ready = states.filter((status) => status === "ready").length;
  const stuck = states.filter((status) => status === "unbound").length;
  const halted = states.filter((status) => status === "stopped").length;
  return (
    <div className="flex flex-col gap-4">
      <Toolbar className="gap-3">
        <label htmlFor="group-platform" className="text-sm font-medium">
          聊天平台
        </label>
        <Select
          value={platform}
          onValueChange={(value) => setPlatform(value as typeof platform)}
        >
          <SelectTrigger id="group-platform" className="min-h-11 w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem className="min-h-11" value="all">
              全部平台
            </SelectItem>
            <SelectItem className="min-h-11" value="line">
              {groupPlatformLabels.line}
            </SelectItem>
            <SelectItem className="min-h-11" value="discord">
              {groupPlatformLabels.discord}
            </SelectItem>
          </SelectContent>
        </Select>
      </Toolbar>
      <p role="status" className="text-sm text-muted-foreground">
        共 {present.length} 個群組，{ready} 個{groupLabels.ready}
        {stuck > 0 && `，${stuck} 個${groupLabels.unbound}`}
        {halted > 0 && `，${halted} 個${groupLabels.stopped}`}
      </p>
      {binding && !open && (
        <p className="break-words text-sm">
          選擇要綁定「{binding.name}」的群組，再儲存變更。
        </p>
      )}
      {matches.length === 0 && (
        <EmptyState icon={<MessageSquare />} title="這個平台還沒有群組">
          把機器人加入群組或伺服器，並傳一則訊息。
        </EmptyState>
      )}
      {present.length > 0 && (
        <GroupList groups={present} state={state} onOpen={setOpenId} />
      )}
      {departed.length > 0 && (
        <details className="rounded-md border bg-card px-4 text-card-foreground">
          <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            {groupPageText.departed(departed.length)}
          </summary>
          <div className="pb-4">
            <GroupList groups={departed} state={state} onOpen={setOpenId} />
          </div>
        </details>
      )}
      {open && (
        <Sheet
          open
          onOpenChange={(o) =>
            !o && guard(
              () => {
                setOpenId(null);
                finishBinding();
              },
              { prefixes: ["group"] },
            )
          }
        >
          <SheetContent
            className="sm:max-w-xl"
            onOpenAutoFocus={(event) => {
              if (!binding || open.left_at) return;
              const heading = document.getElementById("group-projects-heading");
              if (heading) {
                event.preventDefault();
                heading.focus();
              }
            }}
          >
            <SheetHeader>
              <SheetTitle className="text-lg wrap-anywhere">
                {groupName(open)}
              </SheetTitle>
              <SheetDescription>
                {open.platform === "discord"
                  ? groupPlatformLabels.discord
                  : room(open)
                    ? "多人聊天室在 LINE 沒有名稱，可以在下方自己取名"
                    : "名稱與 LINE 群組同步"}
              </SheetDescription>
            </SheetHeader>
            <div className="flex-1 overflow-y-auto p-5">
              <GroupCard
                key={open.id}
                group={open}
                openSettings={openSettings}
                state={state}
                busy={busy}
                run={run}
                request={request}
                bindingProjectId={open.left_at ? undefined : binding?.id}
              />
            </div>
          </SheetContent>
        </Sheet>
      )}
    </div>
  );
}

function GroupList({
  groups,
  state,
  onOpen,
}: {
  groups: DashboardGroup[];
  state: State;
  onOpen: (id: string) => void;
}) {
  return (
    <div className="@container">
      <DataListFrame>
        <DataListHeader columns="group">
          <span>群組</span>
          <span>觸發方式</span>
          <span>可修改的專案</span>
          <span>記憶</span>
          <span className="text-right">狀態</span>
        </DataListHeader>
        <DataList variant="responsive" role="list">
          {groups.map((g) => {
            const projects = state.projects.filter((p) =>
              g.project_ids.includes(p.id),
            );
            const memories = state.memories.filter(
              (m) => m.group_id === g.id,
            ).length;
            return (
              <ListRow key={g.id} variant="responsive">
                <ListRowButton columns="group" onClick={() => onOpen(g.id)}>
                  <span className="flex min-w-0 flex-col gap-1">
                    <span className="flex flex-wrap items-center gap-2 font-medium">
                      <span className="wrap-anywhere">
                        {groupName(g)}
                      </span>
                      <Badge variant="secondary">
                        {groupPlatformLabels[g.platform]}
                      </Badge>
                    </span>
                    {isUnnamedLineGroup(g) && (
                      <span className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                        <span>
                          {groupPageText.created}{" "}
                          <time dateTime={g.created_at}>
                            {createdDate.format(new Date(g.created_at))}
                          </time>
                        </span>
                        <span>
                          {groupPageText.lastMessage}{" "}
                          {g.last_message_at ? (
                            <time dateTime={g.last_message_at}>
                              {date(g.last_message_at)}
                            </time>
                          ) : (
                            groupPageText.noSavedMessages
                          )}
                        </span>
                      </span>
                    )}
                  </span>
                  <span className="col-span-2 text-sm @3xl:col-auto">
                    <span className="mr-2 text-xs text-muted-foreground @3xl:sr-only">
                      觸發方式
                    </span>
                    {g.trigger_mode === "auto"
                      ? "自動辨識"
                      : g.platform === "discord"
                        ? "指令或提及機器人"
                        : "指令與引用追問"}
                  </span>
                  <span
                    className={cn(
                      "col-span-2 text-sm wrap-anywhere @3xl:col-auto",
                      !projects.length && "text-warn",
                    )}
                  >
                    <span className="mr-2 text-xs text-muted-foreground @3xl:sr-only">
                      可修改的專案
                    </span>
                    <span>
                      {projects.map((p) => p.name).join("、") || "尚未綁定"}
                    </span>
                  </span>
                  <span className="col-span-2 text-sm text-muted-foreground tabular-nums @3xl:col-auto">
                    <span className="mr-2 text-xs @3xl:sr-only">記憶</span>
                    {memories} 筆
                  </span>
                  <span className="col-start-2 row-start-1 flex justify-end @3xl:col-auto @3xl:row-auto">
                    <span className="sr-only">狀態</span>
                    <GroupStatusBadge group={g} state={state} />
                  </span>
                </ListRowButton>
              </ListRow>
            );
          })}
        </DataList>
      </DataListFrame>
    </div>
  );
}

function sourceCounts(counts: SourceCounts) {
  return `文字 ${counts.text}、圖片 ${counts.image}、文件 ${counts.document}` +
    (counts.other ? `、其他 ${counts.other}` : "");
}

function BatchDetails({ d }: { d: TriageDiagnostic }) {
  return (
    <div className="space-y-1 text-sm wrap-anywhere">
      <p>{date(d.at)}，{triageStages[d.stage]}，耗時 {(d.elapsedMs / 1000).toLocaleString("zh-TW")} 秒</p>
      <p>{triageReason(d)}</p>
      <p>待判讀來源：{sourceCounts(d.sources)}</p>
      <p>已取得 {d.sourceImagesWithBytes} 張來源圖檔，共 {d.sourceImageBytes.toLocaleString("zh-TW")} 位元組。</p>
      <p>本批備妥 {d.suppliedImages} 張圖片，共 {d.imageBytes.toLocaleString("zh-TW")} 位元組，取得 {d.documentTexts} 份文件正文。</p>
      {(d.omittedByCount > 0 || d.omittedByBytes > 0) && (
        <p>{d.retrievalOmittedByCount !== undefined && "來源圖片"}受張數上限省略 {d.omittedByCount} 張，受容量上限省略 {d.omittedByBytes} 張。</p>
      )}
      {(!!d.retrievalOmittedByCount || !!d.retrievalOmittedByBytes) && <p>檢索圖片受張數上限省略 {d.retrievalOmittedByCount ?? 0} 張，受容量上限省略 {d.retrievalOmittedByBytes ?? 0} 張。</p>}
      {!!d.retrievalOmittedBeforeLoad && <p>檢索階段另有 {d.retrievalOmittedBeforeLoad} 張候選圖片未載入。</p>}
      {d.missing && !d.observations && <p>漏判來源：{sourceCounts(d.missing)}</p>}
      <p>批次編號 <code>{d.batchId}</code></p>
    </div>
  );
}

function GroupCard({
  group: g,
  state,
  busy,
  run,
  request,
  openSettings,
  bindingProjectId,
}: {
  group: DashboardGroup;
  state: State;
  busy: boolean;
  run: Run;
  request: Request;
  openSettings: () => void;
  bindingProjectId?: string;
}) {
  const recent = g.triage_recent ?? [];
  const stopped = g.triage_failures >= 3;
  const current = g.triage_failures > 0 ? recent[0] : undefined;
  const lastStop = g.triage_last_stop;
  const savedName = isUnnamedLineGroup(g) ? "" : g.name;
  const initialIds = () =>
    bindingProjectId && !g.project_ids.includes(bindingProjectId)
      ? [...g.project_ids, bindingProjectId]
      : g.project_ids;
  const [name, setName] = useState(savedName),
    [ids, setIds] = useState(initialIds),
    [enabled, setEnabled] = useState(g.enabled),
    [triggerMode, setTriggerMode] = useState(g.trigger_mode),
    [location, setLocation] = useState(g.discord_reply_location ?? "thread"),
    [replyMode, setReplyMode] = useState(g.reply_mode ?? "results"),
    [memo, setMemo] = useState(""),
    [memoProject, setMemoProject] = useState("none");
  // 即時狀態更新不應清掉管理者尚未儲存的修改：每個欄位只在它自己的已存值改變時才同步，
  // 例如 LINE 群組改名不會把還沒儲存的專案綁定洗掉。
  const savedIds = g.project_ids.join();
  useEffect(() => setName(savedName), [savedName]);
  useEffect(() => setIds(initialIds()), [savedIds, bindingProjectId]);
  useEffect(() => setEnabled(g.enabled), [g.enabled]);
  useEffect(() => setTriggerMode(g.trigger_mode), [g.trigger_mode]);
  useEffect(() => setLocation(g.discord_reply_location ?? "thread"), [g.discord_reply_location]);
  useEffect(() => setReplyMode(g.reply_mode ?? "results"), [g.reply_mode]);
  const rename = name.trim() || g.name;
  const replyChanged = location !== (g.discord_reply_location ?? "thread") ||
    replyMode !== (g.reply_mode ?? "results");
  const replyPreview = g.platform === "discord" && replyChanged;
  const dirty =
    rename !== g.name ||
    enabled !== g.enabled ||
    triggerMode !== g.trigger_mode ||
    replyChanged ||
    ids.join() !== savedIds;
  useUnsaved(`group:${g.id}`, dirty);
  // 儲存前先講清楚會連帶發生的事，不再默默丟掉訊息或把任務退回。
  const dropsPending =
    !!g.first_pending_at &&
    (enabled !== g.enabled || triggerMode !== g.trigger_mode);
  const bounced =
    ids.join() !== savedIds
      ? (g.affected_tasks ??
        state.tasks.filter(
          (t) => t.group_id === g.id && underway.includes(t.status),
        ).length)
      : 0;
  const memories = state.memories.filter((m) => m.group_id === g.id);
  // 因為儲存庫找不到而暫時解除綁定的專案。
  const parked = state.projects.filter(
    (p) => p.repo_missing_at && p.repo_missing_state?.groups.includes(g.id),
  );
  const toggle = (id: string) =>
    setIds((cur) =>
      cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id],
    );
  return (
    <div className="flex flex-col gap-5">
      {(g.triage_failures > 0 || lastStop || recent.length > 0) && (
        <section aria-label="群組判讀紀錄" className="space-y-2">
          {g.triage_failures > 0 && (
            <InlineNotice tone={stopped ? "danger" : "warn"} className="space-y-1 text-sm">
              <h3 className="font-semibold">{stopped ? groupLabels.stopped : groupLabels.error}（連續失敗 {g.triage_failures} 次）</h3>
              <p>{current ? triageReason(current) : noTriageDiagnostic}</p>
              {g.triage_pending != null && <p>仍有 {g.triage_pending} 則訊息等待。</p>}
              <p>{current ? triageNextStep[current.code] : legacyTriageStep}</p>
              {stopped && <Button size="sm" variant="outline" className="min-h-11" disabled={busy}
                onClick={() => void run(() => request(`/api/groups/${g.id}/retry`, "POST"), "已重新排入辨識")}>
                重新辨識
              </Button>}
            </InlineNotice>
          )}
          {lastStop && <details>
            <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">上次停止判讀</summary>
            <BatchDetails d={lastStop} />
          </details>}
          {recent.length > 0 && <details>
            <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">最近失敗紀錄</summary>
            <ul className="divide-y">{recent.map(d => <li className="py-2" key={d.batchId}><BatchDetails d={d} /></li>)}</ul>
          </details>}
        </section>
      )}
      {g.left_at && (
        <InlineNotice as="p" tone="danger" className="text-xs">
          機器人已在 {date(g.left_at)}{" "}
          離開這個群組，收不到新訊息。把機器人重新邀請進群組後，再回來這裡啟用。
        </InlineNotice>
      )}
      <div className="flex items-center gap-3">
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <Switch
            checked={enabled}
            onCheckedChange={setEnabled}
            disabled={!!g.left_at}
          />
          允許這個群組提出需求
        </label>
        <GroupStatusBadge group={g} state={state} />
      </div>
      {room(g) && (
        <div className="grid gap-2">
          <label className="text-sm font-medium" htmlFor={`name-${g.id}`}>
            名稱
          </label>
          <Input
            id={`name-${g.id}`}
            className="sm:max-w-sm"
            value={name}
            maxLength={100}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
      )}
      {g.enabled && !usable(g, state) && (
        <InlineNotice as="p" tone="warn" className="text-xs">
          {noProjectHint}
        </InlineNotice>
      )}
      {parked.length > 0 && (
        <InlineNotice as="p" tone="danger" className="text-xs">
          專案{parked.map((p) => `「${p.name}」`).join("")}
          的儲存庫找不到，暫時從這個群組解除綁定；接回後會自動綁回來。
        </InlineNotice>
      )}
      <div className="grid gap-2">
        <label className="text-sm font-medium" htmlFor={`mode-${g.id}`}>
          需求觸發方式
        </label>
        <Select
          value={triggerMode}
          onValueChange={(v) => setTriggerMode(v as Group["trigger_mode"])}
        >
          <SelectTrigger id={`mode-${g.id}`} className="w-full sm:max-w-sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="command">
              {g.platform === "discord" ? "指令或提及機器人" : "指令與引用追問"}
            </SelectItem>
            <SelectItem value="auto">自動辨識</SelectItem>
          </SelectContent>
        </Select>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {triggerMode === "command"
            ? g.platform === "discord"
              ? "用 /任務、提及機器人，或引用機器人的回覆。"
              : "你可以用 /任務 或引用機器人的回答提出需求。"
            : "你在群組提出明確需求時，AI 會自動辨識並略過同事分工與未定案的討論。"}
        </p>
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">說明</summary>
          <div className="mt-1">
            {triggerMode === "command"
              ? g.platform === "discord"
                ? "一般聊天只供檢視。提出需求時，可以在同一則訊息附圖，或引用先前的圖片。"
                : "一般聊天只保存、不辨識。請以 /任務 開頭提出新需求；引用機器人的任務回答可直接追問。附圖時，先傳圖片，再引用該圖片輸入 /任務 與說明。"
              : "AI 會辨識新訊息並略過閒聊；修改先確認專案，明確且有依據的查詢可自動執行。不希望自動辨識時請選指令模式。"}{" "}
            切換只套用到之後的新訊息。
          </div>
        </details>
      </div>
      {g.platform === "discord" && <div className="grid gap-2">
        <label htmlFor={`location-${g.id}`} className="text-sm font-medium">回覆位置</label>
        <Select value={location} onValueChange={value => setLocation(value as typeof location)}>
          <SelectTrigger id={`location-${g.id}`} aria-describedby={`location-hint-${g.id}`} className="min-h-11 w-full sm:max-w-sm"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="thread">每個需求開討論串</SelectItem>
            <SelectItem value="channel">回覆在頻道</SelectItem>
          </SelectContent>
        </Select>
        <p id={`location-hint-${g.id}`} className="text-xs leading-relaxed text-muted-foreground">
          {discordGroupReplyLabels[location].location}
        </p>
        {g.discord_thread_warning && <p role="status">{g.discord_thread_warning}</p>}
      </div>}
      {g.change_stats && (
        <div className="grid gap-2">
          <h3 className="text-sm font-medium">{groupChangeStatsText.heading}</h3>
          <dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
            {(["created", "approved", "rejected"] as const).map((key) => (
              <div key={key} className="flex items-baseline gap-1.5">
                <dt className="text-muted-foreground">
                  {groupChangeStatsText.counts[key]}
                </dt>
                <dd className="font-medium tabular-nums">
                  {g.change_stats![key]} {groupChangeStatsText.unit}
                </dd>
              </div>
            ))}
          </dl>
          {g.trigger_mode === "auto" &&
            triggerMode === "auto" &&
            mostlyRejected(g.change_stats) && (
              <InlineNotice as="p" tone="warn" className="text-xs leading-relaxed">
                {groupChangeStatsText.hint(
                  g.platform === "discord" ? "指令或提及機器人" : "指令與引用追問",
                )}
              </InlineNotice>
            )}
        </div>
      )}
      <div className="grid gap-2">
        <p role="status" className="text-sm font-medium">
          {replyPreview ? "儲存後：" : "目前："}
          {groupReplyStatus(replyPreview ? { ...g, discord_reply_location: location, reply_mode: replyMode } : g, state.settings, state.health).text}
          {!g.left_at && state.settings.group_replies === false && (
            <Button
              size="sm"
              variant="link"
              className="min-h-11"
              onClick={openSettings}
            >
              前往設定
            </Button>
          )}
        </p>
        <label className="text-sm font-medium" htmlFor={`reply-${g.id}`}>
          在群組回覆
        </label>
        <Select
          value={replyMode}
          onValueChange={(v) =>
            setReplyMode(v as NonNullable<Group["reply_mode"]>)
          }
        >
          <SelectTrigger
            id={`reply-${g.id}`}
            className="min-h-11 w-full sm:max-w-sm"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem className="min-h-11" value="results">
              只回覆結果
            </SelectItem>
            <SelectItem className="min-h-11" value="all">
              收到需求時也回覆
            </SelectItem>
            <SelectItem className="min-h-11" value="off">
              不在群組回覆
            </SelectItem>
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">
          {replyMode === "off"
            ? "你儲存後，機器人會停止在這個群組回覆。"
            : g.platform === "discord"
              ? `${discordGroupReplyLabels[location][replyMode]}。`
              : replyMode === "all"
                ? "你儲存後，群組會收到需求等待確認的通知與處理結果。"
                : "你儲存後，群組會收到查詢答案與處理結果。"}
        </p>
        {g.platform === "discord" ? (
          <p className="text-xs text-muted-foreground">
            使用 /進度 查看任務與未送達的回覆。
          </p>
        ) : (
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">推播額度與 /進度</summary>
            <p>
              你用 /任務
              提出需求時的即時回覆不扣推播額度，後續推播依群組人數計費；額度用完可打
              /進度 補看結果。
            </p>
          </details>
        )}
      </div>
      <div className="flex flex-col gap-2">
        <h3
          id="group-projects-heading"
          tabIndex={-1}
          className="text-sm font-medium"
        >
          可修改的專案
        </h3>
        {bindingProjectId && !enabled && (
          <p className="text-sm text-muted-foreground">
            若要開始接收需求，請開啟上方的「允許這個群組提出需求」，再儲存變更。
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {/* 找不到儲存庫的專案不能綁定，不列出來。 */}
          {state.projects
            .filter((p) => !p.repo_missing_at)
            .map((p) => (
              <Button
                key={p.id}
                size="sm"
                className="min-h-11 md:min-h-8"
                variant={ids.includes(p.id) ? "default" : "outline"}
                aria-pressed={ids.includes(p.id)}
                onClick={() => toggle(p.id)}
                title={p.validated_at ? p.repo : "尚未通過環境驗證"}
              >
                {ids.includes(p.id) ? <Check /> : <Plus />}
                {p.name}
                {!p.validated_at && <Badge variant="warn">未驗證</Badge>}
              </Button>
            ))}
          {!state.projects.length && (
            <span className="text-sm text-muted-foreground">
              先到「專案」頁新增專案。
            </span>
          )}
        </div>
        {dirty && (dropsPending || bounced > 0) && (
          <ul className="flex list-disc flex-col gap-1 rounded-md bg-warn-soft py-2 pr-3 pl-7 text-xs text-warn">
            {dropsPending && (
              <li>
                這個群組有訊息還在等辨識；儲存後這些訊息不會被辨識成需求，需要的話請在群組重新提出。
              </li>
            )}
            {bounced > 0 && (
              <li>
                變更綁定的專案後，這個群組 {bounced}{" "}
                個已排程或進行中的任務會退回待審核，要重新確認專案才會繼續。
              </li>
            )}
          </ul>
        )}
        {dirty && (
          <div className="flex gap-2">
            <Button
              className="work-touch"
              disabled={busy}
              onClick={() =>
                void run(
                  () =>
                    request(`/api/groups/${g.id}`, "PUT", {
                      name: rename,
                      project_ids: ids,
                      enabled,
                      trigger_mode: triggerMode,
                      ...(g.platform === "discord" && { discord_reply_location: location }),
                      reply_mode: replyMode,
                    }),
                  "群組設定已儲存",
                )
              }
            >
              儲存變更
            </Button>
            <Button
              className="work-touch"
              variant="ghost"
              onClick={() => {
                setName(savedName);
                setIds(g.project_ids);
                setEnabled(g.enabled);
                setTriggerMode(g.trigger_mode);
                setLocation(g.discord_reply_location ?? "thread");
                setReplyMode(g.reply_mode ?? "results");
              }}
            >
              復原
            </Button>
          </div>
        )}
      </div>
      <Separator />
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex flex-col gap-0.5">
            <h3 className="text-sm font-medium">記憶</h3>
            <p className="text-xs text-muted-foreground">
              AI 判斷要改哪個專案時會參考。AI 會從對話自動記住規則，在群組說「
              {g.trigger_mode === "command" ? "/任務 " : ""}
              記住：…」也會新增；你可以隨時修改或刪除。
            </p>
          </div>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <Switch
              checked={state.settings.auto_memory ?? true}
              disabled={busy}
              onCheckedChange={(v) =>
                void run(
                  () =>
                    request("/api/settings", "PUT", {
                      ...pickSettings(state.settings),
                      auto_memory: v,
                    }),
                  v ? "已開啟 AI 自動記憶" : "已關閉 AI 自動記憶",
                )
              }
            />
            AI 自動記憶
          </label>
        </div>
        {memories.length ? (
          <DataList variant="bordered">
            {memories.map((m) => (
              <MemoryItem
                key={`${m.id}-${m.content}-${m.project_id}`}
                memory={m}
                state={state}
                group={g}
                busy={busy}
                run={run}
                request={request}
              />
            ))}
          </DataList>
        ) : (
          <p className="text-sm text-muted-foreground">還沒有記憶。</p>
        )}
        <form
          className="grid gap-2 sm:grid-cols-form-action"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await request(`/api/groups/${g.id}/memories`, "POST", {
                content: memo,
                project_id: memoProject === "none" ? null : memoProject,
              });
              setMemo("");
            }, "已新增記憶");
          }}
        >
          <Input
            placeholder="例：報工、工單相關都改 MES 前端"
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
            minLength={2}
            required
          />
          <Select value={memoProject} onValueChange={setMemoProject}>
            <SelectTrigger className="w-full" aria-label="對應專案">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">不指定專案</SelectItem>
              {state.projects
                .filter((p) => g.project_ids.includes(p.id))
                .map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
          <Button variant="outline" disabled={busy}>
            <Plus /> 新增
          </Button>
        </form>
      </div>
    </div>
  );
}
