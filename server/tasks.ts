import { createFollowupInTransaction, threadOf } from "./followup.js";
import { withAssumptions } from "../shared/clarification.js";
import { fullTaskTitle } from "../shared/task-title.js";
import { displayMessageText } from "./message-sources.js";
import {
  endReasonLabels,
  endReasons,
  taskEndLabels,
} from "../shared/status-glossary.js";
import {
  maxRelatedProjects,
  type ProjectRouting,
} from "../shared/project-routing.js";
import { referencedSources } from "./retrieval.js";
import { requireUsableImages, taskImageReview } from "./image-context.js";
import { readReportImages } from "./query-report.js";
import { confirmedSourceHashes, sourceReviewHint, pendingSourceReview, readTaskContextEvidence } from "./task-context.js";
import { memberNames } from "./line-members.js";
import { z } from "zod";
import {
  requireProjectConfirmation,
  saveProjectConfirmation,
} from "./project-routing.js";
import { Database, type DbClient } from "./db.js";
import { beginBindingChange } from "./repo-missing.js";
import { GitHub } from "./github.js";
import { TargetBranch } from "./task-branch.js";
import { AppError, assertTransition, canEndTask, containsCredential } from "./policy.js";
import { assertContextText } from "./project-context.js";
import { notifyGroup } from "./group-replies.js";
import { taskQueue } from "./capacity.js";
import { hasContinuePermit, nextReviewHolds, reviewHoldsClear } from "../shared/review-holds.js";
import {
  taskGroups,
  UNFINISHED_LIMIT,
  type Action,
  type ChatPlatformId,
  type EndTaskSelection,
  type EndTasksResult,
  type Project,
  type SourceMessage,
  type Task,
} from "../shared/types.js";
import { deliveryState, type DeliveryRow, type GroupDelivery } from "../shared/group-delivery.js";
import { lineQuotaBlocked } from "./line-quota.js";
import {
  taskEndColumns,
  taskEndJoins,
  withTaskEnd,
  type TaskWithEndAudit,
} from "./task-end.js";
export const Assignment = z.object({
  project_id: z.string().uuid(),
  remember: z.string().trim().max(1000).optional(),
  related_project_ids: z
    .array(
      z.string("參考專案識別碼必須是文字").toLowerCase(),
      "請以清單提供參考專案",
    )
    .optional(),
});
type AssignmentProject = Pick<
  Project,
  "id" | "name" | "repo" | "enabled" | "validated_at" | "repo_missing_at"
>;
const BindAssignment = z.object({
  project_id: z
    .string("請選擇要綁定並指定的專案")
    .uuid("請選擇有效的專案"),
});
export const SourceReview = z.array(
  z.object({
    id: z.string().min(1),
    token: z.string().regex(/^\d+:[0-9a-f]{64}$/, "來源版本格式錯誤，請重新開啟任務"),
  }),
);
export const Amendment = z.object({
  sourceReview: SourceReview.optional(),
  summary: z.string().min(5).max(15000),
  acceptance: z.array(z.string().min(1).max(1000)).min(1).max(30),
});
/** 拒絕或結束時選的原因與補充；都不帶時與舊版看板相同，只記下誰結束。 */
const EndChoice = z.object({
  end_reason: z.enum(endReasons, "請選擇有效的拒絕原因").optional(),
  reason: z
    .string("請用文字填寫結束原因")
    .trim()
    .max(500, "結束原因最多 500 字")
    .optional(),
});
type EndChoice = z.infer<typeof EndChoice>;
export const BatchEnd = EndChoice.extend({
  tasks: z
    .array(
      z.object({
        id: z.string("請選擇任務").uuid("請選擇有效的任務").toLowerCase(),
        version: z
          .number("請重新選取任務")
          .int("請重新選取任務")
          .positive("請重新選取任務"),
        status: z.enum(taskGroups.attention, "請選取待確認或失敗的任務"),
      }),
    )
    .min(1, "請至少選取一張任務")
    // 收件匣同時載入未結束任務與最近 250 筆任務，兩份清單在時間相同時可能各有不同任務。
    .max(
      UNFINISHED_LIMIT + 250,
      `你一次最多可結束 ${UNFINISHED_LIMIT + 250} 張任務`,
    )
    .refine((tasks) => new Set(tasks.map(({ id }) => id)).size === tasks.length, {
      message: "請移除重複選取的任務",
    }),
  notify: z.boolean("請選擇是否依群組設定通知").default(true),
});
// 時間軸寫明做了什麼，不只寫「操作」。
export const actionLabels: Record<string, string> = {
  approve: "核准",
  reject: taskEndLabels.reject.event,
  cancel: taskEndLabels.cancel.event,
  retry: "重試",
  amend: "補充需求",
  assumption: "修改假設",
  assign: "指定專案",
  bind_assign: "綁定並指定專案",
  adopt: "採用方案",
  mode: "切換任務類型",
  target: "更換目標分支",
  reopen: "重新開啟",
};
function assertEndNote({ reason }: EndChoice) {
  if (reason && containsCredential(reason))
    throw new AppError(
      422,
      "結束原因含有憑證，請移除密碼、金鑰或驗證碼後再送出",
    );
}
export class Tasks {
  constructor(private db: Database) {}

  private async endTask(
    c: DbClient,
    task: Task,
    action: "reject" | "cancel",
    actor: string,
    notify = true,
    { end_reason, reason }: EndChoice = {},
  ) {
    const { id, title, version, target_branch } = task;
    const { rows } = await c.query<Task>(
      "UPDATE tasks SET status=$2,end_reason=$3,updated_at=now() WHERE id=$1 RETURNING *",
      [id, action === "reject" ? "rejected" : "cancelled", end_reason ?? null],
    );
    // 稽核寫原因的顯示文字，時間軸與結束摘要直接讀得懂；補充接在後面。
    const why = [end_reason && endReasonLabels[end_reason], reason]
      .filter(Boolean)
      .join("；");
    if (notify)
      await notifyGroup(
        c,
        id,
        "closed",
        `closed:${id}:${version}`,
        `「${title}」${action === "reject" ? "管理者決定不處理" : "已由管理者取消"}。`,
      );
    await this.db.audit(
      id,
      action,
      `${actor} ${actionLabels[action]}（需求版本 ${version}；目標分支 ${target_branch ?? "待選擇"}）${why ? `，原因：${why}` : ""}`,
      c,
    );
    return rows[0];
  }

  async batchEnd(
    { tasks, notify, ...choice }: z.infer<typeof BatchEnd>,
    actor: string,
  ): Promise<EndTasksResult> {
    assertEndNote(choice);
    const selections = new Map<string, EndTaskSelection>(
      tasks.map((task) => [task.id, task]),
    );
    const ids = [...selections.keys()];
    return this.db.transaction(async (c) => {
      // 和單張操作一樣先鎖群組，再鎖任務。批次以固定順序鎖住重疊的任務。
      await c.query(
        "SELECT g.id FROM groups g WHERE EXISTS (SELECT 1 FROM tasks t WHERE t.group_id=g.id AND t.id=ANY($1::uuid[])) ORDER BY g.id FOR SHARE OF g",
        [ids],
      );
      const { rows } = await c.query<Task>(
        "SELECT * FROM tasks WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE",
        [ids],
      );
      let ended = 0;
      for (const task of rows) {
        const expected = selections.get(task.id);
        if (
          !expected ||
          task.status !== expected.status ||
          task.version !== expected.version
        )
          continue;
        await this.endTask(
          c,
          task,
          expected.status === "awaiting_approval" ? "reject" : "cancel",
          actor,
          notify,
          choice,
        );
        ended++;
      }
      return { ended, skipped: tasks.length - ended };
    });
  }

  /** 向 GitHub 確認要換的分支存在；回傳確認時看到的儲存庫與分支，交易內再核對一次。 */
  private async checkTarget(id: string, version: number, body: unknown) {
    const wanted = z.object({ target_branch: TargetBranch }).safeParse(body);
    const p = await this.db.one<Project & { task_version: number }>(
      "SELECT p.*,t.version AS task_version FROM projects p JOIN tasks t ON t.project_id=p.id WHERE t.id=$1",
      [id],
    );
    // 格式不對、找不到或版本過期的請求由交易內的檢查回覆，不必先問 GitHub。
    if (!wanted.success || !p || p.task_version !== version) return null;
    const branch = wanted.data.target_branch;
    await new GitHub().base({ ...p, base_branch: branch });
    return { repo: p.repo, branch };
  }
  async action(
    id: string,
    action: Action,
    version: number,
    actor: string,
    body: unknown = {},
    channel: "dashboard" | "internal" = "internal",
  ) {
    const binding = action === "bind_assign" ? BindAssignment.parse(body) : null;
    const endChoice =
      action === "reject" || action === "cancel" ? EndChoice.parse(body) : null;
    if (endChoice) assertEndNote(endChoice);
    const assignment = action === "assign" ? Assignment.safeParse(body) : null;
    const relatedIds = assignment?.data?.related_project_ids;
    // 更換分支要先問 GitHub 分支在不在。這一步放在交易之外，
    // GitHub 回應慢時才不會一直握著任務與專案的鎖，卡住同一筆任務的其他操作。
    const checked =
      action === "target" && channel === "dashboard"
        ? await this.checkTarget(id, version, body)
        : null;
    return this.db.transaction(async (c) => {
      // 與綁定、專案設定異動採相同鎖定順序，避免核准舊畫面。
      if (binding) await beginBindingChange(c);
      await c.query(
        `SELECT g.id FROM groups g JOIN tasks t ON t.group_id=g.id WHERE t.id=$1 ${binding ? "FOR UPDATE" : "FOR SHARE"} OF g`,
        [id],
      );
      const candidate = binding
        ? (
            await c.query<Pick<Project, "name" | "config_version">>(
              `SELECT p.name,p.config_version FROM projects p
               WHERE p.id=$1 AND p.enabled AND p.validated_at IS NOT NULL AND p.repo_missing_at IS NULL
                 AND NOT EXISTS(SELECT 1 FROM tasks t JOIN group_projects gp ON gp.group_id=t.group_id
                                WHERE t.id=$2 AND gp.project_id=p.id)
               FOR SHARE OF p`,
              [binding.project_id, id],
            )
          ).rows[0]
        : null;
      // 改派會再取得新專案的外鍵鎖，所以和目前的專案一起依 ID 鎖定，順序和群組設定相同。
      const target = assignment?.data?.project_id ?? null;
      let references: AssignmentProject[] = [];
      if (relatedIds?.length && relatedIds.length <= maxRelatedProjects) {
        // 先鎖專案再鎖任務，和專案設定異動觸發器的順序一致。
        references = (
          await c.query<AssignmentProject>(
            `SELECT p.id,p.name,p.repo,p.enabled,p.validated_at,p.repo_missing_at
             FROM projects p JOIN tasks t ON t.id=$1
             WHERE p.id=t.project_id OR p.id=$3::uuid OR (t.mode='query' AND EXISTS (
               SELECT 1 FROM group_projects gp WHERE gp.group_id=t.group_id
               AND gp.project_id=p.id AND gp.project_id::text=ANY($2::text[])
             ))
             ORDER BY p.id FOR SHARE OF p`,
            [id, relatedIds, target],
          )
        ).rows;
      } else if (!binding)
        await c.query(
          "SELECT p.id FROM projects p JOIN tasks t ON t.id=$1 WHERE p.id=t.project_id OR p.id=$2::uuid ORDER BY p.id FOR SHARE OF p",
          [id, target],
        );
      const t = (
        await c.query("SELECT * FROM tasks WHERE id=$1 FOR UPDATE", [id])
      ).rows[0] as Task | undefined;
      if (!t) throw new AppError(404, "找不到任務");
      if (t.version !== version)
        throw new AppError(409, "需求版本已更新，請重新檢視");
      assertTransition(t.status, action);
      let relatedProjects: ProjectRouting["relatedProjects"];
      if (["approve", "adopt", "target"].includes(action)) {
        if (channel !== "dashboard")
          throw new AppError(409, "請到看板確認目標專案後核准");
        const seen = z
          .object({
            project_id: z.string().uuid(),
            binding_version: z.number().int().positive(),
            config_version: z.number().int().positive(),
            target_branch: TargetBranch,
          })
          .safeParse(body);
        if (!seen.success)
          throw new AppError(409, "請重新開啟看板並確認目標專案");
        const current = (
          await c.query(
            "SELECT g.binding_version,p.config_version FROM groups g JOIN group_projects gp ON gp.group_id=g.id JOIN projects p ON p.id=gp.project_id WHERE g.id=$1 AND p.id=$2",
            [t.group_id, t.project_id],
          )
        ).rows[0];
        if (
          !current ||
          t.project_id !== seen.data.project_id ||
          (action !== "target" &&
            t.target_branch !== seen.data.target_branch) ||
          current.binding_version !== seen.data.binding_version ||
          current.config_version !== seen.data.config_version
        )
          throw new AppError(409, "目標專案或綁定已變更，請重新檢視");
      }
      if (
        [
          "approve",
          "adopt",
          "assign",
          "bind_assign",
          "mode",
          "amend",
          "assumption",
          "target",
          "reopen",
        ].includes(action) &&
        (
          await c.query(
            "SELECT 1 FROM runs WHERE task_id=$1 AND completed_at IS NULL",
            [id],
          )
        ).rowCount
      )
        throw new AppError(409, "先前執行尚未完成清理，請稍後再確認");
      // 圖片不能用時，補缺漏或指定專案都無法解決；先說明圖片原因，避免白改一次。
      if (["approve", "adopt", "retry"].includes(action))
        await requireUsableImages(c, t);
      if (action === "approve") {
        if (!t.project_id)
          throw new AppError(409, "請先指定要修改的專案，再核准");
        if (t.missing.length || t.question)
          throw new AppError(409, "請先補充缺漏資訊與驗收條件，再核准");
        await c.query(
          "UPDATE tasks SET status='queued',approved_version=version,approved_paths=pending_paths,last_error=NULL,updated_at=now() WHERE id=$1",
          [id],
        );
        await c.query(
          "INSERT INTO task_versions(task_id,version,summary,acceptance,approved_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT(task_id,version) DO UPDATE SET approved_by=$5",
          [id, version, t.summary, JSON.stringify(t.acceptance), actor],
        );
      } else if (action === "adopt") {
        // 採用 AI 建議方案：存成新需求版本並直接核准，等同補充後核准。
        const { index } = z
          .object({ index: z.number().int().min(0).max(2) })
          .parse(body);
        const s = t.suggestions[index];
        if (!s) throw new AppError(404, "找不到這個建議方案");
        if (t.mode === "query" || t.question)
          throw new AppError(409, "請先補充必要資訊，查詢不採用開發方案");
        if (!t.project_id)
          throw new AppError(409, "請先指定要修改的專案，再採用方案");
        if (t.risk_reasons.length)
          throw new AppError(409, "此需求涉及敏感範圍，請在看板確認後核准");
        await c.query(
          "UPDATE tasks SET summary=$2,acceptance=$3,missing='[]',question=NULL,suggestions='[]',version=version+1,approved_version=version+1,approved_paths='{}',pending_paths='{}',base_sha=NULL,branch=NULL,status='queued',last_error=NULL,updated_at=now() WHERE id=$1",
          [
            id,
            withAssumptions(`${s.label}：${s.summary}`, t.assumptions ?? []),
            JSON.stringify(s.acceptance),
          ],
        );
        await c.query(
          "INSERT INTO task_versions(task_id,version,summary,acceptance,approved_by) SELECT id,version,summary,acceptance,$2 FROM tasks WHERE id=$1 ON CONFLICT DO NOTHING",
          [id, actor],
        );
      } else if (action === "target") {
        const { target_branch } = z
          .object({ target_branch: TargetBranch })
          .parse(body);
        const p = (
          await c.query("SELECT * FROM projects WHERE id=$1", [t.project_id])
        ).rows[0] as Project;
        // 只認交易前對同一個儲存庫、同一個分支做過的確認。
        if (checked?.repo !== p.repo || checked.branch !== target_branch)
          throw new AppError(409, "目標專案或綁定已變更，請重新檢視");
        await c.query(
          "UPDATE tasks SET target_branch=$2,branch_selection=$3,review_holds=$4,version=version+1,approved_version=NULL,approved_paths='{}',pending_paths='{}',base_sha=NULL,branch=NULL,issue_version=NULL,pr_number=NULL,pr_url=NULL,status='awaiting_approval',last_error=NULL,updated_at=now() WHERE id=$1",
          [
            id,
            target_branch,
            JSON.stringify({
              basis: "manual",
              reason: `已選擇目標分支「${target_branch}」，請確認需求、專案與分支`,
              sourceIds: [],
            }),
            nextReviewHolds(t.review_holds, version + 1, {}, "branch"),
          ],
        );
      } else if (action === "assign" || binding) {
        const a =
          binding ??
          (assignment?.success ? assignment.data : Assignment.parse(body));
        if (relatedIds !== undefined && t.mode !== "query")
          throw new AppError(
            400,
            "修改任務只能指定一個專案，請移除參考專案後重新送出",
          );
        const bound = await c.query<{ project_id: string }>(
          "SELECT project_id FROM group_projects WHERE group_id=$1",
          [t.group_id],
        );
        const alreadyBound = bound.rows.some(
          (p) => p.project_id === a.project_id,
        );
        if (binding) {
          const suggested = t.project_routing?.unboundSuggestions?.find(
            (s) => s.projectId === binding.project_id,
          );
          if (
            !candidate ||
            t.project_id ||
            !suggested ||
            suggested.configVersion !== candidate.config_version
          )
            throw new AppError(409, "這個專案建議已失效，請重新整理後選擇專案");
          if (bound.rows.length >= 30)
            throw new AppError(409, "這個群組已綁定 30 個專案，請到群組設定調整後再指定");
        } else if (!alreadyBound)
          throw new AppError(409, "此群組未綁定該專案");
        if (relatedIds !== undefined) {
          if (relatedIds.length > maxRelatedProjects)
            throw new AppError(
              409,
              `最多可選 ${maxRelatedProjects} 個參考專案，請減少選擇後再指定`,
            );
          if (new Set(relatedIds).size !== relatedIds.length)
            throw new AppError(409, "參考專案有重複，請移除重複的選擇");
          if (relatedIds.includes(a.project_id.toLowerCase()))
            throw new AppError(409, "主要專案已包含在查詢範圍，請從參考專案移除");
          relatedProjects = relatedIds.map((projectId) => {
            const p = references.find(({ id }) => id === projectId);
            if (!p || !bound.rows.some(({ project_id }) => project_id === projectId))
              throw new AppError(409, "此群組未綁定該參考專案，請重新選擇");
            const unavailable = p.repo_missing_at
              ? "找不到儲存庫"
              : !p.enabled
                ? "已停用"
                : !p.validated_at
                  ? "尚未通過環境驗證"
                  : null;
            if (unavailable)
              throw new AppError(
                409,
                `參考專案「${p.name}」${unavailable}，請重新選擇可用的專案`,
              );
            return { id: p.id, name: p.name, repo: p.repo };
          });
        }
        // 新綁定由資料庫觸發器更新群組與任務版本，並以本次指定的專案產生待確認通知。
        await c.query(
          `UPDATE tasks SET project_id=$2,version=version+$3,approved_version=NULL,approved_paths='{}',pending_paths='{}',base_sha=NULL,branch=NULL,issue_number=NULL,issue_url=NULL,issue_version=NULL,status='awaiting_approval',updated_at=now(),
             auto_continue_version=CASE WHEN auto_continue_version=version AND project_id=$2 AND target_branch IS NOT NULL AND $4 THEN version+$3 END WHERE id=$1`,
          [id, a.project_id, binding ? 0 : 1, !binding && !relatedIds?.length && !t.project_routing?.relatedProjects?.length && hasContinuePermit(t) && reviewHoldsClear(t.review_holds)],
        );
        if (binding)
          await c.query(
            "INSERT INTO group_projects(group_id,project_id) VALUES($1,$2)",
            [t.group_id, binding.project_id],
          );
        // 管理者指定時可一併記住，之後同類需求由 AI 直接選對專案。
        if ("remember" in a && a.remember)
          await c.query(
            "INSERT INTO group_memories(group_id,project_id,content,source) VALUES($1,$2,$3,'admin')",
            [t.group_id, a.project_id, a.remember],
          );
      } else if (action === "mode") {
        // 類型切換是新需求版本，不能把查詢的自動核准帶入修改任務。
        const { mode } = z
          .object({ mode: z.enum(["change", "query"]) })
          .parse(body);
        await c.query(
          "UPDATE tasks SET mode=$2,review_holds=$3,version=version+1,approved_version=NULL,approved_paths='{}',pending_paths='{}',base_sha=NULL,branch=NULL,status='awaiting_approval',updated_at=now() WHERE id=$1",
          [id, mode, nextReviewHolds(t.review_holds, version + 1, { mode: t.mode !== mode })],
        );
      } else if (action === "assumption") {
        const a = z
          .object({
            index: z.number().int().min(0),
            value: z.string().trim().min(1).max(500),
          })
          .parse(body);
        assertContextText(a.value);
        const previous = t.assumptions ?? [];
        if (a.index >= previous.length)
          throw new AppError(409, "這項假設已不存在，請重新檢視");
        if (previous[a.index] === a.value)
          throw new AppError(422, "請先修改假設內容");
        const assumptions = previous.map((value, index) =>
          index === a.index ? a.value : value,
        );
        const summary = withAssumptions(t.summary, assumptions, previous);
        if (summary.length > 15000)
          throw new AppError(422, "需求內容過長，請縮短假設內容");
        if (t.mode === "query" && t.status === "answered") {
          const child = await createFollowupInTransaction(
            this.db,
            c,
            t,
            summary,
            actor,
            {
              assumptions,
              acceptance: t.acceptance,
              riskText: a.value,
              // 新題沿用整份需求，原本需人工確認的風險不能因只改假設而消失。
              retainedRisk: t.risk_reasons[0],
            },
          );
          await this.db.audit(
            child.id,
            "assumption_changed",
            `${actor} 將假設「${previous[a.index]}」改為「${a.value}」，建立追問並保留原回答`,
            c,
          );
          return child;
        }
        await c.query(
          "UPDATE tasks SET summary=$2,assumptions=$3,suggestions='[]',version=version+1,approved_version=NULL,approved_paths='{}',pending_paths='{}',base_sha=NULL,branch=NULL,status='awaiting_approval',last_error=NULL,updated_at=now() WHERE id=$1",
          [id, summary, JSON.stringify(assumptions)],
        );
        await this.db.audit(
          id,
          "assumption_changed",
          `${actor} 將假設「${previous[a.index]}」改為「${a.value}」`,
          c,
        );
      } else if (action === "amend") {
        const a = Amendment.parse(body);
        if (a.sourceReview?.length && channel !== "dashboard") throw new AppError(403, "請到看板確認變更的來源");
        const hashes = await confirmedSourceHashes(c, t, a.sourceReview ?? []);
        if (t.last_error?.startsWith("AI 等你回答")) {
          assertContextText(a.summary);
          for (const value of a.acceptance) assertContextText(value);
          if (
            a.summary === t.summary &&
            JSON.stringify(a.acceptance) === JSON.stringify(t.acceptance)
          )
            throw new AppError(422, "請先在需求中補充回答，再重新確認");
        }
        await c.query(
          "UPDATE tasks SET summary=$2,acceptance=$3,missing='[]',question=NULL,assumptions='[]',suggestions='[]',version=version+1,approved_version=NULL,approved_paths='{}',pending_paths='{}',base_sha=NULL,branch=NULL,status='awaiting_approval',answer=CASE WHEN mode='change' THEN NULL ELSE answer END,last_error=NULL,updated_at=now() WHERE id=$1",
          [id, a.summary, JSON.stringify(a.acceptance)],
        );
        for (const [sourceId, source] of hashes)
          await c.query(
            "UPDATE task_context_evidence SET source_hash=$4 WHERE task_id=$1 AND version=$2 AND source_id=$3 AND phase='triage-selected' AND source_kind='message'",
            [id, version + 1, sourceId, source.hash],
          );
        await c.query(
          "INSERT INTO task_versions(task_id,version,summary,acceptance) SELECT id,version,summary,acceptance FROM tasks WHERE id=$1 ON CONFLICT DO NOTHING",
          [id],
        );
      } else if (action === "reopen") {
        // 重新開啟是新需求版本：先前的核准與專案確認都不沿用，一律重新審核。
        await c.query(
          "UPDATE tasks SET version=version+1,end_reason=NULL,approved_version=NULL,approved_paths='{}',pending_paths='{}',base_sha=NULL,branch=NULL,status='awaiting_approval',last_error=NULL,updated_at=now() WHERE id=$1",
          [id],
        );
      } else if (action === "retry") {
        await requireProjectConfirmation(c, id);
        if (t.approved_version !== t.version)
          throw new AppError(409, "此版本尚未核准");
        if (
          (
            await c.query(
              "SELECT id FROM runs WHERE task_id=$1 AND completed_at IS NULL",
              [id],
            )
          ).rowCount
        )
          throw new AppError(409, "先前執行尚未完成清理");
        await c.query(
          "UPDATE tasks SET status='queued',last_error=NULL,retry_at=NULL,updated_at=now() WHERE id=$1",
          [id],
        );
      } else if (action === "reject" || action === "cancel") {
        return this.endTask(c, t, action, actor, true, endChoice!);
      }
      // 分支功能上線前就結束的任務沒有記錄目標分支。回到待審核時帶入專案預設分支並標成待確認，
      // 不會停在「尚未選擇」。待審核中分支消失的任務不在此列，仍要由人重新選。
      if (
        !t.target_branch &&
        (action === "reopen" || (action === "amend" && t.status === "answered"))
      )
        await c.query(
          "UPDATE tasks t SET target_branch=p.base_branch,branch_selection=$2 FROM projects p WHERE t.id=$1 AND p.id=t.project_id AND t.target_branch IS NULL",
          [
            id,
            JSON.stringify({
              basis: "uncertain",
              reason:
                "這筆任務先前沒有記錄目標分支，已帶入專案預設分支，請確認",
              sourceIds: [],
            }),
          ],
        );
      const result = (await c.query("SELECT * FROM tasks WHERE id=$1", [id]))
        .rows[0] as Task;
      if (["approve", "adopt"].includes(action))
        await saveProjectConfirmation(c, result, "manual", actor);
      if (
        [
          "assign",
          "bind_assign",
          "amend",
          "assumption",
          "mode",
          "target",
          "reopen",
        ].includes(action)
      ) {
        const routing: ProjectRouting = {
          status: "uncertain",
          basis: "none",
          reason: "需求或目標已調整，請重新確認本次處理專案",
          evidence: [],
          bindingVersion: 0,
          // 人工指定的參考專案（路由已重設）仍依各自的設定分支提供。
          relatedProjects:
            relatedProjects ??
            (action === "target" &&
            t.mode === "query" &&
            t.project_routing?.bindingVersion === 0
              ? t.project_routing?.relatedProjects
              : undefined),
        };
        await c.query(
          "UPDATE tasks SET project_routing=$2 WHERE id=$1",
          [id, JSON.stringify(routing)],
        );
        await c.query(
          "INSERT INTO task_versions(task_id,version,summary,acceptance) SELECT id,version,summary,acceptance FROM tasks WHERE id=$1 ON CONFLICT DO NOTHING",
          [id],
        );
      }
      const referenceAudit = relatedProjects
        ? `（參考專案：${relatedProjects.map(({ name }) => name).join("、") || "無"}）`
        : "";
      await this.db.audit(
        id,
        action,
        `${actor} ${actionLabels[action] ?? "操作"}${candidate ? `「${candidate.name}」` : ""}（需求版本 ${version}；目標分支 ${result.target_branch ?? "待選擇"}）${referenceAudit}`,
        c,
      );
      return (await c.query("SELECT * FROM tasks WHERE id=$1", [id])).rows[0];
    });
  }
  async branches(id: string) {
    const task = await this.db.one<Task>("SELECT * FROM tasks WHERE id=$1", [
      id,
    ]);
    if (!task) throw new AppError(404, "找不到任務");
    const project = await this.db.one<Project>(
      "SELECT p.* FROM projects p JOIN group_projects gp ON gp.project_id=p.id WHERE gp.group_id=$1 AND p.id=$2",
      [task.group_id, task.project_id],
    );
    if (!project) throw new AppError(409, "請先選擇群組已綁定的專案");
    return {
      ...(await new GitHub().branches(project)),
      version: task.version,
      projectId: project.id,
      configuredBranch: project.base_branch,
    };
  }
  async detail(id: string) {
    const row = await this.db.one<TaskWithEndAudit>(
      `SELECT t.*,${taskEndColumns} FROM tasks t ${taskEndJoins} WHERE t.id=$1`,
      [id],
    );
    if (!row) throw new AppError(404, "找不到任務");
    const task = withTaskEnd(row);
    const [rawSources, history, runs, fullTitle, imageReview] = await Promise.all([
      this.db.query<
        SourceMessage & { user_id: string | null; quoted_id: string | null }
      >(
        `SELECT id,type,quoted_id,received_at,${pendingSourceReview} AS "reviewToken",
          ${sourceReviewHint(task.status)} AS "reviewHint",
          CASE
            WHEN revoked THEN 'revoked'
            WHEN received_at>message_retention_cutoff() THEN 'readable'
            ELSE 'expired'
          END AS availability,
          (revoked OR received_at<=message_retention_cutoff()) AS revoked,
          CASE WHEN NOT revoked AND received_at>message_retention_cutoff() THEN ${displayMessageText("m")} END AS text,
          (image IS NOT NULL AND NOT revoked AND received_at>message_retention_cutoff()) AS has_image,
          CASE WHEN NOT revoked AND received_at>message_retention_cutoff() AND user_id IS NOT NULL THEN '成員 '||left(md5(group_id||':'||user_id),6) END AS sender,
          CASE WHEN NOT revoked AND received_at>message_retention_cutoff() THEN user_id END AS user_id
          FROM messages m WHERE group_id=$1 AND id=ANY($2) ORDER BY received_at`,
        [task.group_id, task.source_ids, task.id, task.version],
      ),
      this.db.query(
        "SELECT * FROM audit WHERE task_id=$1 ORDER BY created_at,id",
        [id],
      ),
      this.db.query(
        `SELECT r.id,result->'querySources' AS query_sources,
           CASE WHEN result->>'prUrl'=$2 AND version=$3 THEN result->>'prSummary' END AS pr_summary,
           CASE
             WHEN result ? 'verificationScope' THEN NULLIF(result->'verificationScope','null'::jsonb)
             WHEN result->>'prUrl'=$2 AND version=$3 AND starts_with(result->>'report','僅執行建置檢查，未執行自動測試。')
               THEN '{"kind":"build"}'::jsonb
             WHEN result->>'prUrl'=$2 AND version=$3 AND starts_with(result->>'report','只執行了部分測試。未涵蓋：')
               THEN '{"kind":"partial"}'::jsonb
           END AS verification_scope,
           CASE WHEN r.upstream_failure IS NOT NULL AND run_content_visible(r.id) THEN r.upstream_failure END AS upstream_failure,
           version,status,outcome,observed,model,started_at,completed_at,heartbeat_at,deadline,install_report,
           COALESCE((SELECT jsonb_agg(jsonb_build_object('phase',e.phase,'threadId',e.thread_id) ORDER BY e.id)
             FROM run_events e WHERE e.run_id=r.id AND e.kind='thread'),'[]') AS threads,
           COALESCE((SELECT jsonb_agg(jsonb_build_object('phase',e.phase,'at',e.at,'detail',e.detail) ORDER BY e.at,e.seq)
             FROM run_events e WHERE e.run_id=r.id AND e.source='app' AND e.kind='phase'),'[]') AS phases
         FROM runs r WHERE task_id=$1 ORDER BY started_at DESC LIMIT 50`,
        [id, task.pr_url, task.version],
      ),
      this.fullTitle(task),
      taskImageReview(this.db, id, task.version),
    ]);
    // 來源訊息顯示是誰說的；LINE 使用者 ID 只在伺服器端查名稱，不回傳給瀏覽器。
    const names = await memberNames(
      this.db,
      task.group_id,
      rawSources.flatMap((m) => (m.user_id ? [m.user_id] : [])),
    );
    const sources = rawSources.map(({ user_id, ...m }) => ({
      ...m,
      sender: (user_id && names.get(user_id)) || m.sender,
    }));
    return {
      task,
      fullTitle,
      projectReview: await this.db.one(
        `SELECT g.binding_version,p.config_version,p.name AS project_name,p.repo,p.base_branch,g.name AS group_name,task_project_confirmed(t.id) AS confirmed,
         (SELECT row_to_json(a) FROM task_project_confirmations a WHERE a.task_id=t.id AND a.version=t.version) AS confirmation
         FROM tasks t JOIN groups g ON g.id=t.group_id LEFT JOIN projects p ON p.id=t.project_id WHERE t.id=$1`,
        [id],
      ),
      sources,
      history,
      runs,
      images: imageReview.images,
      // 已結束的任務不會再交給 AI，不必提示圖片到期。
      imageBlockers: canEndTask(task.status) ? imageReview.blockers : [],
      reportImages: await readReportImages(this.db, id),
      contextEvidence: await readTaskContextEvidence(this.db, id),
      references: await referencedSources(this.db, id, task.group_id),
      thread: await threadOf(this.db, task),
      // 排隊中為什麼還沒開始；只對這一個任務計算，不放進 /api/state。
      queue: task.status === "queued" ? await taskQueue(this.db, id) : null,
      groupDeliveries: await this.groupDeliveries(id),
    };
  }
  private async fullTitle(task: Task) {
    const title = fullTaskTitle(task.title, task.summary);
    if (
      title !== task.title ||
      task.version === 1 ||
      !/^(追問：|追加：)/.test(title)
    )
      return title;
    const original = await this.db.one<{ summary: string }>(
      "SELECT summary FROM task_versions WHERE task_id=$1 AND version=1",
      [task.id],
    );
    return original ? fullTaskTitle(title, original.summary) : title;
  }
  /**
   * 這個任務送到群組的訊息與送達狀態。推播額度用完時群組可能什麼都沒收到，
   * 管理者要看得出來並能複製內容代為轉達；原始 last_error 與 LINE 訊息 ID 不回傳。
   */
  private async groupDeliveries(id: string): Promise<GroupDelivery[]> {
    const rows = await this.db.query<DeliveryRow & {
      id: string;
      kind: string;
      text: string | null;
      created_at: string;
      platform: ChatPlatformId | null;
    }>(
      // 原文與聊天室同樣受保存期限限制：到期後只回狀態，不回文字，也就不能複製。
      `SELECT n.id,n.kind,CASE WHEN n.created_at>message_retention_cutoff() THEN left(n.text,4500) END AS text,
         n.sent_at,n.sent_message_id IS NOT NULL AS has_message_id,n.attempts,n.last_error,n.line_reply_policy,n.created_at,g.platform
       FROM notifications n LEFT JOIN groups g ON g.id=n.group_id
       WHERE n.task_id=$1 AND n.group_id IS NOT NULL ORDER BY n.created_at,n.id`,
      [id],
    );
    if (!rows.length) return [];
    // 額度用完期間排入的通知 last_error 是空的，要靠推播暫停狀態才說得出「額度用完」。
    const quotaBlocked =
      rows.some((n) => n.platform === "line") && (await lineQuotaBlocked(this.db));
    return rows.map((n) => ({
      id: n.id,
      kind: n.kind,
      created_at: n.created_at,
      text: n.text,
      delivery: deliveryState(n, {
        platform: n.platform ?? undefined,
        quotaBlocked: n.platform === "line" && quotaBlocked,
      }),
    }));
  }
  async runEvents(taskId: string, runId: string, before?: number) {
    const run = await this.db.one(
      "SELECT id FROM runs WHERE id=$1 AND task_id=$2",
      [runId, taskId],
    );
    if (!run) throw new AppError(404, "找不到這次執行");
    const rows = await this.db.query<{ seq: number }>(
      `SELECT id::int AS seq,at,phase,kind,
      CASE WHEN run_content_visible(run_id) THEN detail ELSE NULL END AS detail,
      thread_id AS "threadId",container_id AS "containerId",exit_code AS "exitCode",rejected_count AS "rejectedCount"
      FROM run_events WHERE run_id=$1 AND ($2::bigint IS NULL OR id<$2) ORDER BY id DESC LIMIT 201`,
      [runId, before ?? null],
    );
    const hasOlder = rows.length > 200;
    const events = rows.slice(0, 200).reverse();
    return { events, hasOlder, nextBefore: hasOlder ? events[0].seq : null };
  }
}
