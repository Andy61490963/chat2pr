import { InlineNotice } from "@/components/ui/layout";
import { splitQueryAnswer } from "../../shared/query-answer.js";
import { fullTaskTitle, taskListTitle } from "../../shared/task-title.js";
import { riskNotes } from "../../shared/risk-notes.js";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { TaskContextEvidence } from "./context-evidence";
import { RunObserver } from "./run-observer";
import { QueryReport } from "./query-report";
import { TaskBranchPicker } from "./task-branch-picker";
import { TaskClarification } from "./task-clarification";
import {
  fixPage,
  fixPageLabels,
  parseFailure,
  primaryFix,
  waitHint,
} from "../../shared/failure-text.js";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  Wrench,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DescriptionItem,
  DescriptionList,
} from "@/components/ui/description-list";
import {
  Checkbox,
  Label,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "@/components/ui/form-controls";
import { cn } from "@/lib/utils";
import {
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { AssignProject, BudgetRetry, EndTaskButton } from "./task-actions";
import { CopyButton } from "./copy-button";
import { deliveryNotice, undelivered } from "../../shared/group-delivery.js";
import {
  followupText,
  imageBlockerReason,
  imageBlockerText,
  inboxStatusLabels,
  reviewHoldReasons,
  taskAcceptanceLabels,
  taskClarificationLabels,
  unavailableMessageLabels,
} from "../../shared/status-glossary.js";
import { useUnsaved } from "./unsaved";
import {
  type Act,
  type Detail,
  type State,
  type View,
  ago,
  Clamped,
  collapseRepeats,
  date,
  groupName,
  Linkified,
  projectName,
  RunProgressLine,
  StatusBadge,
  StationTrack,
} from "./shared";

/**
 * 群組訊息沒送到時的提示：推播額度用完期間看板顯示「已回覆」，群組卻什麼都沒收到，
 * 每種訊息顯示最新一則的送達狀態，並在尚未送達時提供原文供管理者轉達。
 */
function GroupDeliveryNotes({
  deliveries,
  kinds,
}: {
  deliveries: Detail["groupDeliveries"];
  kinds: string[];
}) {
  const latest = kinds.flatMap((kind) => {
    const d = deliveries?.filter((x) => x.kind === kind).at(-1);
    return d && d.delivery.reason !== "superseded" ? [d] : [];
  });
  if (!latest.length) return null;
  return (
    <>
      {latest.map((d) => {
        const pending = undelivered(d.delivery);
        return (
          <div
            key={d.id}
            role="status"
            aria-label="群組訊息送達狀態"
            className={cn(
              "flex gap-2 rounded-md px-3 py-2.5 text-sm",
              d.delivery.status === "sent"
                ? "bg-good-soft text-good"
                : !pending
                  ? "bg-muted text-muted-foreground"
                  : d.delivery.status === "failed"
                    ? "bg-danger-soft text-danger"
                    : d.delivery.reason
                      ? "bg-warn-soft text-warn"
                      : "bg-info-soft text-info",
            )}
          >
            {d.delivery.status === "sent" ? (
              <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0" />
            ) : d.delivery.status === "failed" || d.delivery.reason ? (
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
            ) : (
              <Clock className="mt-0.5 size-4 shrink-0" />
            )}
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <p className="font-medium wrap-anywhere">
                {deliveryNotice(d.delivery, d.kind)}
              </p>
              {pending && d.kind === "group_question" && (
                <p className="text-xs wrap-anywhere">
                  成員可能還沒看到這則補問。可以在下方直接「送出回答」，或複製後貼到群組請成員回覆。
                </p>
              )}
              {pending &&
                (d.text ? (
                  <div>
                    <CopyButton
                      text={d.text}
                      label="複製群組訊息"
                      className="min-h-11"
                    />
                  </div>
                ) : (
                  <p className="text-xs">
                    原文已超過保存期限，無法複製；需要時請依任務結果重新轉達。
                  </p>
                ))}
            </div>
          </div>
        );
      })}
    </>
  );
}

const clock = (v: string) =>
  new Date(v).toLocaleTimeString("zh-TW", {
    timeZone: "Asia/Taipei",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

function sourcePreview(text: string) {
  return Array.from(text.split("\n", 3).join("\n")).slice(0, 90).join("");
}

export type TaskReviewPanelProps = {
  detail: Detail;
  state: State;
  busy: boolean;
  admin: boolean;
  reviewStatus?: string;
  actionNotice?: ReactNode;
  actionDock?: HTMLElement | null;
  onPrimaryMount?: (button: HTMLButtonElement | null) => void;
  go: (v: View, projectId?: string | null) => void;
  act: Act;
  /** 開啟對話串中的另一題。 */
  open: (id: string) => void;
  /** 對已回答的查詢追問，建立新的一題。 */
  followup: (t: Detail["task"], text: string) => Promise<boolean>;
  /** 基底驗證失敗時建立「修復目標分支」任務並打開它（#248）。 */
  repairBaseline: (t: Detail["task"]) => unknown;
  /** 直接回答補問；成功才回傳 true，失敗時呼叫端保留輸入。 */
  answer: (t: Detail["task"], text: string) => Promise<boolean>;
  /** 接錯題時改接到另一題，或改成新話題（null）。 */
  relink: (t: Detail["task"], parentId: string | null) => unknown;
};

export function TaskReviewPanel({
  detail,
  state,
  busy,
  admin,
  reviewStatus,
  actionNotice,
  actionDock,
  onPrimaryMount,
  go,
  act,
  open,
  followup,
  repairBaseline,
  answer,
  relink,
}: TaskReviewPanelProps) {
  const inWorkbench = reviewStatus !== undefined;
  const [sourceExpanded, setSourceExpanded] = useState(false);
  const sourceId = useId();
  const Title = inWorkbench ? "h2" : SheetTitle;
  const t = detail.task;
  const title = detail.fullTitle ?? fullTaskTitle(t.title, t.summary);
  const prSummary = detail.runs.find((run) => run.pr_summary)?.pr_summary;
  const hasPrResult =
    t.status === "ready" ||
    t.status === "merged" ||
    (t.status === "closed" && Boolean(prSummary || t.pr_url));
  const report =
    t.mode === "query"
      ? splitQueryAnswer(t.answer ?? "")
      : { body: t.status === "answered" ? (t.answer ?? "") : "", source: null };
  const sources = detail.runs.find(
    (r) => r.version === t.version && r.query_sources,
  )?.query_sources;
  const notes = riskNotes([
    ...t.risk_reasons,
    ...(t.question ? [] : t.missing),
    ...(t.status === "awaiting_approval" ? reviewHoldReasons(t) : []),
  ]);
  const reopenHintId = useId();
  const editable = [
    "awaiting_approval",
    "queued",
    "failed",
    "budget_wait",
  ].includes(t.status);
  // 已回覆的任務可以補充需求後重新處理。
  const canAmend = editable || t.status === "answered";
  const canAnswer = t.status === "awaiting_approval" && !!t.question;
  const answerField = useRef<HTMLTextAreaElement>(null);
  const focusAnswer = () => {
    const field = answerField.current;
    if (!field) return false;
    field.focus({ preventScroll: true });
    field.scrollIntoView({ block: "center" });
    return true;
  };
  const saved = { summary: t.summary, acceptance: t.acceptance.join("\n") };
  const visibleAcceptance =
    t.mode === "query"
      ? t.acceptance.filter((item) => {
          const text = item.trim().replace(/^回答(?:追問)?[：:]?\s*/, "");
          return (
            item.trim() !== t.summary.trim() &&
            text !== t.summary.trim() &&
            item !== `回答追問：${t.summary.slice(0, 500)}`
          );
        })
      : t.acceptance;
  // 執行紀錄只提供整體範圍，尚無對應個別驗收條件的測試結果。
  const verification = detail.runs.find(
    (run) => run.version === t.version,
  )?.verification_scope;
  const [summary, setSummary] = useState(saved.summary);
  const [acceptance, setAcceptance] = useState(saved.acceptance);
  // 草稿是從哪個版本開始寫的；任務在背景更新時用來判斷要不要保留草稿。
  const [base, setBase] = useState({ version: t.version, ...saved });
  const [amendOpen, setAmendOpen] = useState(false);
  const [ask, setAsk] = useState("");
  useUnsaved("task-followup", ask.trim().length > 0);
  // 查詢回答後可以追問；修改開出 PR 或合併後可以追加修改。
  const canFollowup =
    (t.mode === "query" && t.status === "answered") ||
    (t.mode !== "query" && ["ready", "merged", "closed"].includes(t.status));
  const adding = t.mode !== "query";
  const followupPlatform = state.groups.find(
    (g) => g.id === t.group_id,
  )?.platform;
  const followupHelpId = useId();
  const thread = detail.thread;
  const [relinkTo, setRelinkTo] = useState("");
  const canRelink = [
    "awaiting_approval",
    "queued",
    "failed",
    "budget_wait",
    "answered",
  ].includes(t.status);
  // 改接候選：同群組已回答的查詢，排除自己與自己的後續題，最近的在前。
  const after = new Set((thread?.after ?? []).map((x) => x.id));
  const relinkOptions = state.tasks
    .filter(
      (x) =>
        x.group_id === t.group_id &&
        x.id !== t.id &&
        x.id !== t.parent_id &&
        !after.has(x.id) &&
        x.mode === "query" &&
        x.status === "answered",
    )
    .slice(0, 15);
  const lines = (v: string) =>
    v
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean);
  const reviewSources = detail.sources.filter((s) => s.reviewToken);
  const sourceReview = reviewSources.map((s) => ({ id: s.id, token: s.reviewToken! }));
  const reviewKey = JSON.stringify([t.id, t.version, sourceReview]);
  const [checkedReview, setCheckedReview] = useState<string | null>(null);
  const reviewed = sourceReview.length > 0 && checkedReview === reviewKey;
  const unavailableSource = detail.sources.find((source) => source.reviewHint);
  const canSaveSources = !unavailableSource && (!sourceReview.length || (admin && reviewed));
  const amendDirty =
    canAmend && (summary !== base.summary || acceptance !== base.acceptance || reviewed);
  useUnsaved("task", amendDirty);
  const resetDraft = () => {
    setCheckedReview(null);
    setSummary(saved.summary);
    setAcceptance(saved.acceptance);
    setBase({ version: t.version, ...saved });
    setAmendOpen(false);
  };
  const [pick, setPick] = useState<number | null>(
    t.suggestions.length === 1 ? 0 : null,
  );
  // 預設分頁依打開時的狀態決定：開發或驗證中、已有執行紀錄就先看執行紀錄。
  // 抽屜以任務 ID 為 key，只有換到另一個任務才重設；背景更新不會把使用者切過的分頁改回去。
  const [tab, setTab] = useState(() =>
    ["running", "reviewing"].includes(t.status) && detail.runs.length
      ? "runs"
      : inWorkbench
        ? "history"
        : "sources",
  );
  const [copied, setCopied] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const projectHeading = useRef<HTMLParagraphElement>(null);
  const [focusBoundProject, setFocusBoundProject] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  useEffect(() => {
    if (!focusBoundProject || !t.project_id) return;
    projectHeading.current?.focus();
    setFocusBoundProject(false);
  }, [focusBoundProject, t.project_id]);
  // 任務出了新版本：選項與指定專案重來；補充需求的草稿只有沒動過（或剛存成這一版）才跟著更新，
  // 寫到一半的內容不再被背景更新洗掉。
  useEffect(() => {
    if (base.version === t.version) return;
    setPick(t.suggestions.length === 1 ? 0 : null);
    setAssignOpen(false);
    setBranchOpen(false);
    if (
      !amendDirty ||
      (summary === saved.summary &&
        lines(acceptance).join("\n") === saved.acceptance)
    )
      resetDraft();
  }, [t.version]);
  const stale = base.version !== t.version && amendDirty;
  const review = detail.projectReview;
  const confirmationBody = {
    project_id: t.project_id,
    binding_version: review?.binding_version,
    config_version: review?.config_version,
    target_branch: t.target_branch,
  };
  const canConfirm =
    !branchOpen &&
    !assignOpen &&
    !!t.project_id &&
    !!t.target_branch &&
    !!review?.config_version &&
    !!review?.binding_version;
  const deciding = t.status === "awaiting_approval" && !!t.project_id;
  const options =
    deciding && t.mode === "change" && !t.question && t.suggestions.length > 0;
  const sensitive = t.risk_reasons.length > 0;
  const imageBlockers = detail.imageBlockers ?? [];
  const imagesBlocked = imageBlockers.length > 0;
  // 用 aria-disabled 保留焦點，鍵盤與讀屏才讀得到停用原因。
  const imageBlockedId = useId();
  const imageGate = imagesBlocked
    ? { "aria-disabled": true, "aria-describedby": imageBlockedId }
    : {};
  // 圖片有問題時，唯一的主要動作是結束任務；其他動作仍可用，但都不是下一步。
  const mainRef = imagesBlocked ? undefined : onPrimaryMount;
  const mainVariant = imagesBlocked ? "outline" : "default";
  // 排隊原因（PR #42 的任務詳情 queue 欄位）；舊版伺服器沒有這個欄位時不顯示。
  const queue = t.status === "queued" ? (detail.queue ?? null) : null;
  // 建議指向的頁面只給管理者連結；成員進不了那些頁面。
  const queuePage = admin && queue ? fixPage(queue.hint) : null;
  // 自動重試排隊或重跑期間，last_error 是上一次嘗試的原因，不是目前已失敗。
  const retrying = ["queued", "running", "reviewing"].includes(t.status);
  const quotaWaitHint =
    t.status === "budget_wait"
      ? waitHint(t.last_error, state.settings.ai_mode)
      : null;
  const failure = t.status === "failed" ? parseFailure(t.last_error) : null;
  const failureNotice = useRef<HTMLDivElement>(null);
  // 前往設定頁只給管理者。
  const fix = primaryFix(failure);
  const fixTarget = admin && fix.kind === "page" ? fix.page : null;
  const reviewFailureFirst =
    inWorkbench &&
    t.status === "failed" &&
    !fixTarget &&
    (fix.kind === "detail" || fix.kind === "page");
  const amendFirst = t.status === "failed" && fix.kind === "amend";
  const repairFirst = t.status === "failed" && t.mode === "change" && fix.kind === "repair";
  // 執行中的那一次（最新且未完成）：標頭顯示階段、已跑時間與期限。
  const live =
    ["running", "reviewing"].includes(t.status) &&
    detail.runs[0] &&
    !detail.runs[0].completed_at
      ? detail.runs[0]
      : null;
  const hasEvidence =
    detail.contextEvidence.length > 0 ||
    detail.images.length > 0 ||
    detail.references.length > 0;
  const openAmend = () => {
    setAmendOpen(true);
    requestAnimationFrame(() =>
      document.getElementById("amend-summary")?.focus(),
    );
  };
  const amendPrimary =
    !canAnswer &&
    !imagesBlocked &&
    (amendFirst || (deciding && t.missing.length > 0 && !options));
  const assignPrimary =
    inWorkbench &&
    t.status === "awaiting_approval" &&
    !t.project_id &&
    !canAnswer &&
    !imagesBlocked;
  const dockProjectSubmit = assignPrimary && !!actionDock;
  const amendEvidence = fix.kind === "amend" && fix.reviewEvidence;
  const amendButton = canAmend && (
    <Button
      variant={amendPrimary ? "default" : "outline"}
      ref={amendPrimary ? onPrimaryMount : undefined}
      aria-expanded={amendOpen}
      aria-controls="amend-task"
      onClick={() => (amendOpen ? setAmendOpen(false) : openAmend())}
    >
      {amendOpen ? "收合修改表單" : amendEvidence ? taskClarificationLabels.amendEvidence : taskClarificationLabels.amend}
      {amendDirty && <span className="text-xs">（尚未儲存）</span>}
    </Button>
  );
  const resultReport = report.body && (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">
          {t.mode === "query" ? "調查結果" : "修改結果"}
        </h3>
        <Button
          variant="ghost"
          size="xs"
          onClick={() =>
            void navigator.clipboard
              ?.writeText(report.body)
              .then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              })
              .catch(() => {})
          }
        >
          {copied ? (
            <>
              <Check /> 已複製
            </>
          ) : (
            "複製完整報告"
          )}
        </Button>
      </div>
      <QueryReport
        key={t.id + ":" + t.version}
        answer={report.body}
        taskId={t.id}
        images={detail.reportImages}
      />
    </section>
  );
  const sourceRows = detail.sources.map((source) => {
    const text = source.availability === "revoked"
      ? unavailableMessageLabels.revoked
      : source.availability === "expired"
        ? unavailableMessageLabels.expired(state.settings.retention_days)
        : source.text ?? (source.type === "image" ? "（圖片）" : "（沒有文字內容）");
    const preview = inWorkbench && source.availability === "readable" ? sourcePreview(text) : text;
    return { source, text, preview };
  });
  const canExpandSources = inWorkbench &&
    (sourceRows.length > 4 || sourceRows.some(({ text, preview }) => text !== preview));
  const previewSources = canExpandSources && !sourceExpanded;
  const visibleSources = previewSources ? sourceRows.slice(0, 4) : sourceRows;
  const sourceMessages = (
    <>
      {detail.sources.length ? (
        <div className={inWorkbench ? "divide-y rounded-md border bg-muted/30 px-3.5" : "flex flex-col gap-2"}>
          {visibleSources.map(({ source: m, text, preview }) => (
            <div
              key={m.id}
              className={inWorkbench
                ? "flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 py-2 text-sm"
                : "min-w-0 max-w-full self-start rounded-md rounded-tl-sm bg-muted px-3.5 py-2.5 text-sm"}
            >
              {m.availability === "readable" && m.sender && (
                <span className="mb-0.5 block text-xs font-medium text-muted-foreground">
                  {m.sender}
                </span>
              )}
              <p className={cn("whitespace-pre-wrap wrap-anywhere", inWorkbench && "order-1 w-full")}>
                {previewSources && preview !== text ? preview.trimEnd() + "…" : text}
              </p>
              {m.reviewHint && <p className="order-1 w-full text-sm text-warn">{m.reviewHint}</p>}
              {m.has_image && m.availability === "readable" && (
                inWorkbench ? (
                  <a
                    href={`/api/messages/${m.id}/image`}
                    target="_blank"
                    rel="noreferrer"
                    className="order-2 inline-flex min-h-11 min-w-11 items-center rounded-md focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <img className="max-h-20 max-w-28 rounded-md object-contain" src={`/api/messages/${m.id}/image`} alt="來源圖片" />
                    <span className="sr-only">在新分頁檢視原圖</span>
                  </a>
                ) : (
                  <img className="mt-2 max-w-full rounded-md" src={`/api/messages/${m.id}/image`} alt="來源圖片" />
                )
              )}
              <span className={cn("block text-caption text-muted-foreground", inWorkbench ? "ml-auto tabular-nums" : "mt-1")}>
                {date(m.received_at)}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">原始內容已到期。</p>
      )}
    </>
  );
  const projectSection = (
    <>
      <section
        aria-label="處理專案"
        className="min-w-0 rounded-md border bg-muted/40 p-3 text-sm"
      >
        {inWorkbench ? (
          <h3 className="font-semibold">處理專案</h3>
        ) : (
          <p className="font-semibold">處理專案</p>
        )}
        {!t.project_id && !editable && (
          <p className="mt-2">尚未指定專案</p>
        )}
        {(t.project_id ||
          t.target_branch ||
          !!t.project_routing?.evidence?.length ||
          !!t.project_routing?.relatedProjects?.length) && (
          <DescriptionList className="mt-2">
            {t.project_id && (
              <DescriptionItem label="專案">
                <p
                  ref={projectHeading}
                  tabIndex={-1}
                  className="font-medium"
                >
                  {review?.project_name ?? projectName(state, t)}
                </p>
                {review?.repo && (
                  <p className="break-all font-mono text-xs text-muted-foreground">
                    {review.repo}
                  </p>
                )}
              </DescriptionItem>
            )}
            {(t.project_id || t.target_branch) && (
              <DescriptionItem label="目標分支">
                <code className="break-all">
                  {t.target_branch ??
                    (editable ? "尚未選擇" : "歷史任務未記錄")}
                </code>
              </DescriptionItem>
            )}
            {!!t.project_routing?.evidence?.length && (
              <DescriptionItem label="依據">
                <ul className="space-y-0.5">
                  {t.project_routing.evidence.map((e, i) => (
                    <li key={i} className="break-all">
                      {e.kind === "message"
                        ? inWorkbench
                          ? "需求訊息"
                          : `需求訊息 ${e.sourceId}`
                        : e.sourceId.replace(/^repo:[^:]+:[^:]+:/, "")}
                    </li>
                  ))}
                </ul>
              </DescriptionItem>
            )}
            {!!t.project_routing?.relatedProjects?.length && (
              <DescriptionItem label="一併查詢（唯讀）">
                {t.project_routing.relatedProjects
                  .map((p) => `${p.name}（${p.repo}）`)
                  .join("、")}
              </DescriptionItem>
            )}
          </DescriptionList>
        )}
        {t.mode === "query" && t.answer && (
          <details className="mt-2 break-all">
            <summary className="cursor-pointer">
              查詢時的專案、分支與版本
            </summary>
            {sources?.length ? (
              <ul>
                {sources.map((s) => (
                  <li
                    key={s.repo}
                    className="flex flex-wrap gap-x-3 gap-y-1 wrap-anywhere"
                  >
                    <span>{s.name}（{s.repo}）</span>
                    <span>{s.branch}</span>
                    <code>{s.commit}</code>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="whitespace-pre-line">
                {report.source ??
                  [review?.project_name, t.target_branch, t.base_sha]
                    .filter(Boolean)
                    .join("，")}
              </p>
            )}
          </details>
        )}
        {editable && t.project_id && !t.target_branch && (
          <p className="mt-1 text-xs text-warn">
            要先選好目標分支才能確認。請按下方「更換分支」選擇。
          </p>
        )}
        {t.project_id && t.branch_selection?.reason && editable &&
          !review?.confirmed && (
            <p className="mt-1 break-words text-xs text-muted-foreground">
              {t.branch_selection.reason}
            </p>
          )}
        {t.project_id &&
          (!review?.confirmed || t.project_routing?.status === "clear") && (
            <p className="mt-2 break-words text-muted-foreground">
              {t.project_routing?.reason ?? "請確認本次需求與目標專案"}
            </p>
          )}
        {t.project_id && (
          <p className="mt-2 text-xs">
            {review?.confirmed
              ? review.confirmation?.kind === "manual"
                ? `已由 ${review.confirmation.actor} 確認本版本`
                : "本次查詢已通過專案證據檢查"
              : editable
                ? "待確認專案；綁定不代表這次需求一定屬於此專案"
                : "保留當時的專案與執行紀錄"}
          </p>
        )}
        {editable && t.project_id && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-2"
            disabled={busy}
            onClick={() => setAssignOpen((v) => !v)}
          >
            {assignOpen ? "取消更換專案" : "更換專案"}
          </Button>
        )}
        {editable && t.project_id && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-2 ml-2"
            disabled={busy}
            onClick={() => setBranchOpen((v) => !v)}
          >
            {branchOpen ? "取消更換分支" : "更換分支"}
          </Button>
        )}
        {branchOpen && editable && t.project_id && (
          <TaskBranchPicker
            key={`${t.id}:${t.version}:${t.project_id}`}
            detail={detail}
            busy={busy}
            act={act}
          />
        )}
        {editable && (!t.project_id || assignOpen) && (
          <AssignProject
            key={`${t.id}:${t.version}`}
            task={t}
            state={state}
            busy={busy}
            act={act}
            go={admin ? go : undefined}
            sources={detail.sources}
            inWorkbench={inWorkbench}
            secondary={imagesBlocked}
            onBound={() => setFocusBoundProject(true)}
            onPrimaryMount={
              assignPrimary && !amendPrimary ? onPrimaryMount : undefined
            }
            renderSubmit={dockProjectSubmit ? renderActions : undefined}
          />
        )}
      </section>
    </>
  );
  const acceptanceSection = (
    <>
      {visibleAcceptance.length > 0 && (
        <section
          aria-label={taskAcceptanceLabels.heading}
          className="flex flex-col gap-2"
        >
          <h3 className="text-sm font-semibold">
            {taskAcceptanceLabels.heading}
          </h3>
          <ul className="list-disc space-y-1.5 pl-5">
            {visibleAcceptance.map((a, i) => (
              <li key={i} className="text-sm wrap-anywhere">
                {a}
              </li>
            ))}
          </ul>
          {verification && (
            <p className="text-sm text-muted-foreground wrap-anywhere">
              {verification.kind === "build"
                ? taskAcceptanceLabels.build
                : `${taskAcceptanceLabels.partial} ${
                    verification.limitations
                      ? taskAcceptanceLabels.uncovered(verification.limitations)
                      : taskAcceptanceLabels.unknownScope
                  }`}
            </p>
          )}
        </section>
      )}
    </>
  );
  const riskSection = (
    <>
      {notes.length > 0 && (
        <InlineNotice tone="warn" variant="soft" className="flex gap-2 py-2.5">
          <AlertCircle aria-hidden className="mt-0.5 size-4 shrink-0" />
          <ul
            className="min-w-0 list-disc space-y-0.5 pl-4 wrap-anywhere"
            aria-label="風險與待確認事項"
          >
            {notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </InlineNotice>
      )}
    </>
  );
  const imageSection = imagesBlocked && (
    <InlineNotice
      tone="warn"
      variant="soft"
      className="flex gap-2 py-2.5"
      role="region"
      aria-label={imageBlockerText.heading}
    >
      <AlertCircle aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div id={imageBlockedId} className="min-w-0 wrap-anywhere">
        <p className="font-medium">{imageBlockerReason(imageBlockers)}。</p>
        <p>{imageBlockerText.next}。</p>
      </div>
    </InlineNotice>
  );
  const failureSection = t.last_error && (
    <div
      ref={failureNotice}
      tabIndex={reviewFailureFirst ? -1 : undefined}
      className={cn(
        "flex gap-2 rounded-md px-3 py-2.5 text-sm",
        t.last_error.startsWith("AI 等你回答") ||
          t.status === "budget_wait"
          ? "bg-warn-soft text-warn"
          : retrying
            ? "bg-info-soft text-info"
            : "bg-danger-soft text-danger",
      )}
    >
      {retrying ? (
        <RefreshCw className="mt-0.5 size-4 shrink-0" />
      ) : (
        <AlertCircle className="mt-0.5 size-4 shrink-0" />
      )}
      <div className="flex min-w-0 flex-col gap-0.5">
        {retrying && <p className="font-medium">上一次嘗試</p>}
        <span className="whitespace-pre-wrap wrap-anywhere">
          <Linkified text={t.last_error.replace(/^Error: /, "")} />
        </span>
        {quotaWaitHint && <p className="text-xs">{quotaWaitHint}</p>}
      </div>
    </div>
  );
  const clarificationSection = (
    <>
      {t.status === "awaiting_approval" && t.question && (
        <GroupDeliveryNotes
          deliveries={detail.groupDeliveries}
          kinds={["group_question"]}
        />
      )}
      <TaskClarification
        key={t.id}
        task={t}
        editable={canAmend}
        answerField={canAnswer ? answerField : null}
        busy={busy}
        act={act}
        answer={answer}
        imagesBlocked={imagesBlocked}
      />
    </>
  );
  const retryButton = (
    <Button
      ref={fix.kind === "retry" ? mainRef : undefined}
      variant={fix.kind === "retry" ? mainVariant : "outline"}
      disabled={busy}
      {...imageGate}
      className="aria-disabled:opacity-50"
      onClick={() =>
        !imagesBlocked && void act(t, "retry", {}, "已重新排程")
      }
    >
      <RefreshCw /> 重試
    </Button>
  );
  const externalLinks = (
    <>
      {(t.issue_url || (!hasPrResult && t.pr_url)) && (
        <div className="flex flex-wrap gap-2">
          {t.issue_url && (
            <Button variant="outline" size="xs" asChild>
              <a href={t.issue_url} target="_blank" rel="noreferrer">
                Issue #{t.issue_number} <ExternalLink />
              </a>
            </Button>
          )}
          {!hasPrResult && t.pr_url && (
            <Button variant="outline" size="xs" asChild>
              <a href={t.pr_url} target="_blank" rel="noreferrer">
                PR #{t.pr_number} <ExternalLink />
              </a>
            </Button>
          )}
        </div>
      )}
    </>
  );
  const stationTrack = (
    <>
      <StationTrack
        task={t}
        labelled
        endAction={
          (t.status === "rejected" || t.status === "cancelled") && (
            <>
              <Button
                className="work-touch shrink-0"
                aria-describedby={reopenHintId}
                disabled={busy}
                onClick={() =>
                  void act(t, "reopen", {}, "已重新開啟，請確認後再核准")
                }
              >
                <RotateCcw /> 重新開啟
              </Button>
              <span
                id={reopenHintId}
                className="basis-full text-xs text-muted-foreground"
              >
                重新開啟後回到待審核，確認專案並核准才會派工。
              </span>
            </>
          )
        }
      />
    </>
  );
  const endButton = [
    "awaiting_approval",
    "failed",
    "queued",
    "running",
    "reviewing",
    "budget_wait",
  ].includes(t.status) && (
    <EndTaskButton
      task={t}
      busy={busy}
      act={act}
      primary={imagesBlocked}
      buttonRef={imagesBlocked ? onPrimaryMount : undefined}
    />
  );
  const actionBar = (projectSubmit?: ReactNode) => (
    <>
      {(t.status === "awaiting_approval" ||
        ["failed", "budget_wait", "queued", "running", "reviewing"].includes(
          t.status,
        )) && (
        <SheetFooter
          className={cn(
            "shrink-0 items-center",
            inWorkbench && "mt-0 bg-surface px-4 py-3 max-lg:grid max-lg:max-h-review-actions max-lg:grid-cols-2 max-lg:gap-2 max-lg:overflow-y-auto max-lg:pb-safe-compact max-lg:[&>button]:h-auto max-lg:[&>button]:min-h-11 max-lg:[&>button]:min-w-0 max-lg:[&>button]:whitespace-normal max-lg:[&>[data-variant=default]]:col-span-full lg:border-t-0 lg:border-b lg:pt-1",
          )}
        >
          {imagesBlocked && endButton}
          {projectSubmit}
          {canAnswer && (
            <Button ref={mainRef} variant={mainVariant} onClick={focusAnswer}>
              {taskClarificationLabels.action}
            </Button>
          )}
          {options && (
            <Button
              ref={mainRef}
              variant={mainVariant}
              disabled={
                !inWorkbench &&
                (busy || sensitive || pick === null || !canConfirm)
              }
              aria-disabled={
                (inWorkbench &&
                  (busy || sensitive || pick === null || !canConfirm)) ||
                undefined
              }
              {...imageGate}
              className="aria-disabled:opacity-50"
              title={sensitive ? "涉及敏感範圍，請補充後再核准" : undefined}
              onClick={() =>
                !imagesBlocked &&
                !busy &&
                !sensitive &&
                canConfirm &&
                pick !== null &&
                void act(
                  t,
                  "adopt",
                  { index: pick, ...confirmationBody },
                  `已採用方案 ${pick + 1}，開始派工`,
                )
              }
            >
              <Check />
              {pick === null
                ? "請先選擇方案"
                : `確認專案與分支並採用方案 ${pick + 1}`}
            </Button>
          )}
          {deciding && !canAnswer && !options && !t.missing.length && (
            <Button
              ref={mainRef}
              variant={mainVariant}
              disabled={!inWorkbench && (busy || !canConfirm)}
              aria-disabled={
                (inWorkbench && (busy || !canConfirm)) || undefined
              }
              {...imageGate}
              className="aria-disabled:opacity-50"
              onClick={() =>
                !imagesBlocked &&
                !busy &&
                canConfirm &&
                void act(
                  t,
                  "approve",
                  confirmationBody,
                  "已確認專案並核准，開始排程",
                )
              }
            >
              <Check />{" "}
              {branchOpen || assignOpen
                ? "請先儲存目標變更"
                : t.mode === "query"
                  ? "確認專案與分支並開始查詢"
                  : "確認專案與分支並核准修改"}
            </Button>
          )}
          {/* 失敗時主按鈕依原因：先修設定的前往頁面、逾時先修改這一題；這兩種重試降為次要。 */}
          {fixTarget && (
            <Button
              ref={mainRef}
              variant={mainVariant}
              onClick={() => go(fixTarget, t.project_id)}
            >
              {fixPageLabels[fixTarget]}
            </Button>
          )}
          {reviewFailureFirst && (
            <Button
              ref={mainRef}
              variant={mainVariant}
              onClick={() => failureNotice.current?.focus()}
            >
              {inboxStatusLabels.viewFailure}
            </Button>
          )}
          {repairFirst && (
            <Button
              ref={mainRef}
              variant={mainVariant}
              disabled={busy}
              onClick={() => void repairBaseline(t)}
            >
              <Wrench /> 請 AI 修好目標分支
            </Button>
          )}
          {inWorkbench &&
            t.status === "failed" &&
            fix.kind === "retry" &&
            retryButton}
          {amendButton}
          {t.status === "failed" &&
            (!inWorkbench || fix.kind !== "retry") &&
            retryButton}
          {!imagesBlocked && endButton}
          {/* 等待額度會自動繼續：不放「重試」主按鈕；API 模式才給次要的「已提高預算，立即再試」。 */}
          <BudgetRetry
            task={t}
            state={state}
            busy={busy}
            act={act}
            blockedBy={imagesBlocked ? imageBlockedId : undefined}
          />
          {t.status === "budget_wait" && admin && (
            <Button variant="ghost" size="sm" onClick={() => go("settings")}>
              調整額度設定
            </Button>
          )}
        </SheetFooter>
      )}
      {t.status === "answered" && (
        <SheetFooter className="shrink-0 items-center justify-between">
          <span className="flex-1 text-sm text-muted-foreground">
            {t.mode === "query"
              ? "你修改後重新查詢，會取代目前的回答。"
              : "你可以補充需求後重新送審。"}
          </span>
          {amendButton}
        </SheetFooter>
      )}
    </>
  );
  function renderActions(projectSubmit?: ReactNode) {
    const bar = actionBar(projectSubmit);
    return actionDock ? createPortal(bar, actionDock) : bar;
  }
  const metadata = (
    <DescriptionList pairs={2} className="max-w-xl text-xs">
      {(
        [
          ["任務類型", t.mode === "query" ? "查詢任務" : "修改程式"],
          ["群組", review?.group_name ?? groupName(state, t)],
          ["專案", review?.project_name ?? projectName(state, t)],
          ...(t.version > 1 ? [["版本", t.version, true] as const] : []),
          ["建立", date(t.created_at), true],
          ["更新", ago(t.updated_at), true],
        ] satisfies (readonly [string, ReactNode, boolean?])[]
      ).map(([label, value, numeric]) => (
        <DescriptionItem key={label} label={label} numeric={!!numeric}>
          {value}
        </DescriptionItem>
      ))}
    </DescriptionList>
  );
  const header = (
    <SheetHeader className={cn("shrink-0 gap-2", inWorkbench && "gap-2 border-b-0 px-4 pt-4 pb-2")}>
      <Title
        data-task-title=""
        tabIndex={-1}
        className={cn(
          "text-lg leading-snug wrap-anywhere focus-visible:outline-hidden!",
          inWorkbench && "font-semibold",
        )}
      >
        {taskListTitle(t, title)}
      </Title>
      {t.baseline_repair && (
        <p>
          <Badge variant="info">修復目標分支</Badge>
          <span className="ml-2 text-xs text-muted-foreground">
            修改前就沒過的測試也必須在結束時全部通過
          </span>
        </p>
      )}
      {inWorkbench ? (
        <>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <h3 className="text-sm text-muted-foreground">下一步</h3>
            <p className="text-base font-semibold">
              {imagesBlocked ? imageBlockerText.step : reviewStatus}
            </p>
            {notes.length > 0 && (
              <span className="text-sm text-warn">請確認下列風險與疑點</span>
            )}
          </div>
          <details className="group/meta min-w-0 text-xs">
            <summary className="flex w-fit max-w-full cursor-pointer items-center gap-2 rounded-sm py-1 text-muted-foreground underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring">
              <span className="shrink-0">任務資料</span>
              <span className="truncate font-medium text-foreground">
                {t.project_id ? (review?.project_name ?? projectName(state, t)) : (review?.group_name ?? groupName(state, t))}
              </span>
              {t.target_branch && <code className="min-w-0 truncate">{t.target_branch}</code>}
              <ChevronDown aria-hidden className="size-4 shrink-0 group-open/meta:rotate-180" />
            </summary>
            <div className="pt-2">{metadata}</div>
          </details>
        </>
      ) : (
        <SheetDescription asChild>{metadata}</SheetDescription>
      )}

      {!inWorkbench && externalLinks}
      {!inWorkbench && stationTrack}
      {live && (
        <RunProgressLine
          run={{
            phase: live.status,
            startedAt: live.started_at,
            deadline: live.deadline,
            heartbeatAt: live.heartbeat_at,
          }}
        />
      )}
    </SheetHeader>
  );
  return (
    <>
      {inWorkbench ? (
        <div className="rounded-t-inherit bg-surface lg:sticky lg:top-4 lg:z-10">
          {actionNotice}
          {header}
          {!dockProjectSubmit && renderActions()}
        </div>
      ) : header}
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col gap-6 p-5",
          inWorkbench ? "gap-4 px-4 py-4" : "overflow-y-auto",
        )}
      >
        {inWorkbench && (
          <>
            {imageSection}
            {riskSection}
            {failureSection}
            {canAnswer && clarificationSection}
            {assignPrimary && projectSection}
            <section
              aria-label="來源原文"
              className="flex min-w-0 flex-col gap-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-x-2">
                <h3 className="text-sm font-semibold">來源原文</h3>
                {canExpandSources && (
                  <Button
                    type="button"
                    size="sm"
                    variant="link"
                    aria-expanded={sourceExpanded}
                    aria-controls={sourceId}
                    onClick={() => setSourceExpanded((expanded) => !expanded)}
                  >
                    {sourceExpanded ? "收合來源原文" : "展開來源原文"}
                  </Button>
                )}
              </div>
              <div id={sourceId}>{sourceMessages}</div>
            </section>
            {!assignPrimary && projectSection}
            {acceptanceSection}
            {!canAnswer && clarificationSection}
            {externalLinks}
            {stationTrack}
          </>
        )}
        {!inWorkbench && imageSection}
        {hasPrResult && (
          <section className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">
                修改結果
              </h3>
              {t.pr_url && (
                <Button variant="outline" size="xs" asChild>
                  <a href={t.pr_url} target="_blank" rel="noreferrer">
                    開啟 PR #{t.pr_number} <ExternalLink />
                  </a>
                </Button>
              )}
            </div>
            {prSummary ? (
              <QueryReport answer={prSummary} taskId={t.id} />
            ) : (
              <p className="text-sm text-muted-foreground">
                {t.status === "ready"
                  ? "你可以到 GitHub 檢視並合併這個 PR。"
                  : t.status === "merged"
                    ? "你可以到 GitHub 查看已合併的變更。"
                    : "你可以到 GitHub 查看這個 PR。"}
              </p>
            )}
          </section>
        )}
        {t.status === "answered" && resultReport}
        {title !== t.title && (
          <details className="text-sm wrap-anywhere">
            <summary className="cursor-pointer">查看完整標題</summary>
            <p className="mt-2">{title}</p>
          </details>
        )}
        {!!(thread?.before.length || thread?.after.length) && (
          <section
            aria-label="對話串"
            className="min-w-0 rounded-md border p-3 text-sm"
          >
            <p className="font-semibold">對話串</p>
            <ol className="mt-2 flex flex-col gap-1">
              {[
                ...(thread?.before ?? []).map((x) => ({
                  ...x,
                  at: "before",
                })),
                { id: t.id, title: t.title, status: t.status, at: "self" },
                ...(thread?.after ?? []).map((x) => ({ ...x, at: "after" })),
              ].map((x) => (
                <li key={x.id} className="flex min-w-0 items-center gap-2">
                  {x.at === "self" ? (
                    <span className="min-w-0 flex-1 truncate font-medium">
                      ▸ {x.title}（目前這一題）
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="min-w-0 flex-1 truncate text-left text-primary underline-offset-2 hover:underline"
                      onClick={() => open(x.id)}
                    >
                      {x.at === "after" ? "↳ " : ""}
                      {x.title}
                    </button>
                  )}
                  <StatusBadge status={x.status} />
                </li>
              ))}
            </ol>
          </section>
        )}
        {canRelink && (relinkOptions.length > 0 || t.parent_id) && (
          <details className="rounded-md border px-3 py-2 text-sm">
            <summary className="cursor-pointer text-muted-foreground">
              接錯題了？
            </summary>
            <div className="mt-2 flex flex-col gap-2">
              <p className="text-xs text-muted-foreground">
                你選擇上一題後會沿用它的專案與分支重新處理，選「改成新話題」則會重新確認專案。
              </p>
              <select
                aria-label="選擇上一題"
                className="rounded-md border bg-background px-2 py-1.5"
                value={relinkTo}
                onChange={(e) => setRelinkTo(e.target.value)}
              >
                <option value="">選擇正確的上一題…</option>
                {t.parent_id && <option value="new">改成新話題</option>}
                {relinkOptions.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.title}
                  </option>
                ))}
              </select>
              <Button
                size="sm"
                variant="outline"
                className="self-start"
                disabled={busy || !relinkTo}
                onClick={() => {
                  relink(t, relinkTo === "new" ? null : relinkTo);
                  setRelinkTo("");
                }}
              >
                改成接在另一題後面
              </Button>
            </div>
          </details>
        )}
        {!inWorkbench && projectSection}
        {queue && (
          <div
            role="status"
            aria-label="排隊原因"
            className="flex gap-2 rounded-md bg-info-soft px-3 py-2.5 text-sm text-info"
          >
            <Clock className="mt-0.5 size-4 shrink-0" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <p className="wrap-anywhere">
                排隊中（第 {queue.position} 位）：{queue.text}
              </p>
              {queue.hint && (
                <p className="flex flex-wrap items-center gap-x-2 text-xs wrap-anywhere">
                  <span>建議：{queue.hint}</span>
                  {queuePage && (
                    <Button
                      variant="link"
                      size="xs"
                      className="h-auto p-0 text-info"
                      onClick={() => go(queuePage)}
                    >
                      {fixPageLabels[queuePage]}
                    </Button>
                  )}
                </p>
              )}
              {queue.retry_at && queue.code !== "retry" && (
                <p className="text-xs">將於 {clock(queue.retry_at)} 自動重試</p>
              )}
            </div>
          </div>
        )}
        {!inWorkbench && failureSection}
        {!inWorkbench && riskSection}
        <GroupDeliveryNotes
          deliveries={detail.groupDeliveries}
          kinds={[
            t.mode === "query" ? "group_answered" : "group_no_changes",
            ...(t.status === "failed" ? ["group_failed"] : []),
            ...(t.status === "ready" ? ["group_ready"] : []),
            ...(t.status === "merged" ? ["group_merged"] : []),
            ...(t.status === "closed" ? ["group_closed"] : []),
            ...(t.status === "awaiting_approval" ? ["group_received"] : []),
          ]}
        />
        {t.status !== "answered" && resultReport}
        {canFollowup && (
          <div className="flex flex-col gap-2">
            <Label htmlFor="followup">
              {adding ? "再改一點" : followupText.label}
            </Label>
            <Textarea
              id="followup"
              aria-describedby={followupHelpId}
              rows={3}
              maxLength={2000}
              value={ask}
              placeholder={
                adding
                  ? "例如：按鈕顏色再深一點；錯誤訊息也寫出欄位名稱"
                  : followupText.example
              }
              onChange={(e) => setAsk(e.target.value)}
            />
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <Button
                className="min-h-11"
                disabled={busy || !ask.trim()}
                onClick={async () => {
                  // 送出失敗（例如 409、連線中斷）時保留原字，離開提醒也跟著保留。
                  if (await followup(t, ask.trim())) setAsk("");
                }}
              >
                {adding ? "再改一點" : followupText.action}
              </Button>
              <p
                id={followupHelpId}
                className="min-w-0 grow shrink basis-48 text-xs text-muted-foreground"
              >
                {adding
                  ? t.status === "ready"
                    ? "你確認新的一題後，修改會接在同一個 PR。"
                    : "你確認新的一題後，系統會從目標分支另開 PR。"
                  : followupText.description}
                {adding
                  ? followupPlatform === "line" &&
                    "也可以在 LINE 引用完成通知，說明還想調整的地方。"
                  : followupPlatform && followupText[followupPlatform]}
              </p>
            </div>
          </div>
        )}
        {["awaiting_approval", "failed", "budget_wait"].includes(t.status) && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border px-4 py-3 text-sm">
            <span className="flex-1 text-muted-foreground">
              {t.mode === "query"
                ? "查詢任務：只調查並回覆報告，不修改程式、不開 PR。"
                : "修改程式：Codex 修改後經測試與審查開 PR。"}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                void act(
                  t,
                  "mode",
                  { mode: t.mode === "query" ? "change" : "query" },
                  t.mode === "query" ? "已改為修改程式" : "已改為查詢任務",
                )
              }
            >
              {t.mode === "query" ? "改為修改程式" : "改為查詢任務"}
            </Button>
          </div>
        )}
        <section className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold">需求</h3>
          <p className="text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere">
            {t.summary}
          </p>
        </section>
        {!inWorkbench && acceptanceSection}
        {!inWorkbench && clarificationSection}
        {options && (
          <section className="flex flex-col gap-2">
            <h3
              id="task-suggestions-title"
              className="text-sm font-semibold"
            >
              可選方案，選一個後在下方派工
            </h3>
            <div
              role="radiogroup"
              aria-labelledby="task-suggestions-title"
              className="flex flex-col gap-2"
            >
              {t.suggestions.map((o, i) => (
                <div
                  key={i}
                  className={cn(
                    "relative flex gap-3 rounded-md border px-3.5 py-3 text-left transition-colors hover:bg-muted/40 has-focus-visible:outline-2 has-focus-visible:outline-offset-2",
                    pick === i && "border-primary bg-primary/5",
                  )}
                >
                  <input
                    id={`suggestion-${i}`}
                    type="radio"
                    name="task-suggestion"
                    value={i}
                    checked={pick === i}
                    onChange={() => setPick(i)}
                    aria-describedby={`suggestion-description-${i}`}
                    className="sr-only"
                  />
                  <span
                    className={cn(
                      "mt-0.5 grid size-4 shrink-0 place-items-center shape-pill border",
                      pick === i &&
                        "border-primary bg-primary text-primary-foreground",
                    )}
                  >
                    {pick === i && <Check className="size-3" />}
                  </span>
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <label
                      htmlFor={`suggestion-${i}`}
                      className="flex cursor-pointer items-center gap-2 text-sm font-medium after:absolute after:inset-0"
                    >
                      {o.label}
                      {o.recommended && <Badge variant="info">推薦</Badge>}
                    </label>
                    <div
                      id={`suggestion-description-${i}`}
                      className="flex flex-col gap-0.5"
                    >
                      {o.reason && (
                        <span className="text-xs text-muted-foreground">
                          {o.recommended ? "推薦理由：" : "適合情況："}
                          {o.reason}
                        </span>
                      )}
                      <span className="text-sm text-muted-foreground">
                        {o.summary}
                      </span>
                    </div>
                    {pick === i && o.acceptance.length > 0 && (
                      <ul className="mt-1.5 flex flex-col gap-1 text-xs text-muted-foreground">
                        {o.acceptance.map((a, j) => (
                          <li key={j} className="flex gap-1.5">
                            <CheckCircle2 className="mt-px size-3.5 shrink-0" />
                            {a}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              ))}
            </div>
            {sensitive && (
              <p className="text-xs text-muted-foreground">
                涉及敏感範圍，不能直接採用方案；請補充需求後再核准。
              </p>
            )}
          </section>
        )}
        {canAmend && (
          <section
            id="amend-task"
            className="rounded-md border"
            hidden={!amendOpen}
          >
            <h3 className="px-4 pt-4 text-sm font-medium">
              編輯需求與驗收條件
            </h3>
            <form
              className="flex flex-col gap-3 px-4 py-4"
              onSubmit={(e) => {
                e.preventDefault();
                if (!canSaveSources) return;
                void act(
                  t,
                  "amend",
                  { summary, acceptance: lines(acceptance), ...(reviewed && { sourceReview }) },
                  "已存成新版本，請重新核准",
                );
              }}
            >
              <p className="text-sm text-muted-foreground">
                {t.status === "answered"
                  ? "你儲存後會重新查詢並取代目前的回答。"
                  : "你儲存後會以新版本取代目前的需求與驗收條件。"}
              </p>
              {stale && (
                <p
                  role="status"
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-warn-soft px-3 py-2 text-xs text-warn"
                >
                  你編輯的時候，這個任務已更新到版本 {t.version}
                  ；下面仍是你還沒儲存的內容。
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="h-auto p-0 text-warn underline"
                    onClick={resetDraft}
                  >
                    改用最新內容
                  </Button>
                </p>
              )}
              {unavailableSource && <p className="text-sm text-warn">{unavailableSource.reviewHint}</p>}
              {reviewSources.length > 0 && (
                <fieldset className="flex flex-col gap-2">
                  <legend className="text-sm font-medium">來源已變更，請檢視目前正文</legend>
                  <div role="region" aria-label="變更後的來源正文" tabIndex={0}
                    className="flex max-h-40 flex-col gap-2 overflow-y-auto rounded-md bg-muted px-2 py-1.5 focus-visible:focus-frame">
                    {reviewSources.map((source) => (
                      <p key={source.id} className="whitespace-pre-wrap wrap-anywhere text-sm">{source.text}</p>
                    ))}
                  </div>
                  {admin ? (
                    <Label className="flex min-h-11 items-center gap-2" htmlFor="confirm-source-review">
                      <Checkbox id="confirm-source-review" checked={reviewed}
                        onCheckedChange={(value) => setCheckedReview(value === true ? reviewKey : null)} />
                      我已檢視上述來源，採用目前版本
                    </Label>
                  ) : <p className="text-sm">請管理者檢視並確認變更的來源。</p>}
                </fieldset>
              )}
              <div className="flex flex-col gap-2">
                <Label htmlFor="amend-summary">需求說明</Label>
                <Textarea
                  id="amend-summary"
                  value={summary}
                  onChange={(e) => setSummary(e.target.value)}
                  required
                  minLength={5}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="amend-acceptance">驗收條件（每行一項）</Label>
                <Textarea
                  id="amend-acceptance"
                  value={acceptance}
                  onChange={(e) => setAcceptance(e.target.value)}
                  required
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" disabled={busy || !amendDirty || !canSaveSources}>
                  儲存為新版本
                </Button>
                {amendDirty && (
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={busy}
                    onClick={resetDraft}
                  >
                    復原
                  </Button>
                )}
              </div>
            </form>
          </section>
        )}
        <Tabs value={tab} onValueChange={setTab} className="gap-4">
          <TabsList
            aria-label="任務紀錄"
            className={cn(
              "w-full max-sm:h-auto max-sm:justify-start",
              inWorkbench && "h-auto justify-start",
            )}
          >
            {!inWorkbench && (
              <TabsTrigger
                value="sources"
                className="max-sm:min-h-11 max-sm:flex-none"
              >
                來源訊息
                <span className="text-xs text-muted-foreground">
                  {detail.sources.length}
                </span>
              </TabsTrigger>
            )}
            <TabsTrigger
              value="history"
              className={cn(
                "max-sm:min-h-11 max-sm:flex-none",
                inWorkbench && "flex-none",
              )}
            >
              時間軸
            </TabsTrigger>
            <TabsTrigger
              value="runs"
              className={cn(
                "max-sm:min-h-11 max-sm:flex-none",
                inWorkbench && "flex-none",
              )}
            >
              執行紀錄
              {detail.runs.length > 0 && (
                <span className="text-xs text-muted-foreground">
                  {detail.runs.length}
                </span>
              )}
            </TabsTrigger>
            {hasEvidence && (
              <TabsTrigger
                value="evidence"
                className={cn(
                "max-sm:min-h-11 max-sm:flex-none",
                inWorkbench && "flex-none",
              )}
              >
                判讀依據
              </TabsTrigger>
            )}
          </TabsList>
          {!inWorkbench && (
            <TabsContent value="sources">{sourceMessages}</TabsContent>
          )}
          <TabsContent value="history">
            <ol className="flex flex-col gap-3">
              {collapseRepeats(detail.history).map((a) => (
                <li key={a.id} className="flex flex-col gap-0.5 text-sm">
                  <Clamped text={a.detail} />
                  <span className="text-xs text-muted-foreground">
                    {date(a.created_at)}
                    {a.times > 1 &&
                      `，之後連續重複，共 ${a.times} 次`}
                  </span>
                </li>
              ))}
              {!detail.history.length && (
                <li className="text-sm text-muted-foreground">還沒有紀錄。</li>
              )}
            </ol>
          </TabsContent>
          <TabsContent value="runs">
            <RunObserver taskId={t.id} runs={detail.runs} />
          </TabsContent>
          {hasEvidence && (
            <TabsContent
              value="evidence"
              className="data-[state=active]:flex flex-col gap-4"
            >
              <TaskContextEvidence detail={detail} />
              {detail.references.length > 0 && (
                <section className="min-w-0 text-sm">
                  <h3 className="mb-1 text-sm font-semibold">
                    判讀時參考的資料
                  </h3>
                  {detail.references.map((ref) => (
                    <div key={ref.id} className="mt-2 min-w-0 break-words">
                      <p>判讀時間 {date(ref.created_at)}</p>
                      {!ref.tasks.length && !ref.messages.length && (
                        <p>參考資料已到期或已移除。</p>
                      )}
                      <ul className="list-inside list-disc">
                        {ref.tasks.map((x) => (
                          <li key={x.id} className="break-all">
                            相關任務：{x.title}（{x.id.slice(0, 8)}）
                          </li>
                        ))}
                        {ref.messages.map((time, i) => (
                          <li key={i}>舊對話：{date(time)}</li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </section>
              )}
            </TabsContent>
          )}
        </Tabs>
      </div>
      {!inWorkbench && actionBar()}
    </>
  );
}
