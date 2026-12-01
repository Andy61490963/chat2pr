import { subscriptionLimits } from "./subscription-broker.js";
import { imageByteLimit } from "./image-content.js";
import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type {
  DraftStep,
  PlanSelection,
  PlanStatus,
  SpecPlan,
} from "../shared/spec-plan.js";
import type { Project, Task } from "../shared/types.js";
import { requireAdmin } from "./auth.js";
import type { Database, DbClient } from "./db.js";
import { BranchUnavailable, GitHub } from "./github.js";
import { ImagesBlocked, getTaskImages, imageLimits, saveTaskImageRefs } from "./image-context.js";
import { AppError, redact } from "./policy.js";
import { saveProjectConfirmation } from "./project-routing.js";
import { checkBatches, coverage, readDraft, stepKey } from "./spec-plan-draft.js";
import { planSources, type SourceSnapshot } from "./spec-plan-sources.js";
import { modelFailure, TriageFailure } from "./triage-diagnostic.js";
import { triageReason } from "../shared/triage-diagnostic.js";
import { TargetBranch } from "./task-branch.js";

const instructionBytes = 4 * 1024;

const id = z.uuid("請重新選取項目");
const version = z.number("請提供目前版本").int().positive();
const selection = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("list"), id, version }),
  z.strictObject({
    kind: z.literal("tasks"),
    tasks: z.array(z.strictObject({ id, version })).min(1, "請選取任務"),
  }),
]);
const targetSchema = z.strictObject({
  projectId: id,
  branch: TargetBranch,
  bindingVersion: version,
  configVersion: version,
});
const create = z.strictObject({
  groupId: z.string().min(1),
  source: selection,
  target: targetSchema,
});
const action = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("retry"),
    version,
    source: selection,
    target: targetSchema,
  }),
  z.strictObject({ action: z.literal("discard"), version }),
  z.strictObject({
    action: z.literal("edit"),
    version,
    order: z.array(z.strictObject({ key: stepKey, batch: version })).max(20),
    restoreExcluded: z.array(id).optional(),
    excluded: z
      .record(id, z.string().trim().min(1, "排除來源項目請填原因").max(500))
      .optional(),
    removed: z.record(
      stepKey,
      z.string().trim().min(1, "移除步驟請填原因").max(500),
    ),
  }),
]);
type Stored = {
  id: string;
  group_id: string;
  project_id: string | null;
  branch: string;
  base_sha: string;
  version: number;
  binding_version: number;
  config_version: number;
  selection: PlanSelection;
  snapshot: SourceSnapshot;
  status: PlanStatus;
  detail: string;
  draft_steps: DraftStep[];
  exclusions: Record<string, string>;
  adjustments: unknown[];
  erased_risk: boolean;
  prior_risks: Record<string, string[]>;
  work_id: string | null;
};
type Inputs = Awaited<ReturnType<typeof planSources>>;
const conflict = (message: string) => new AppError(409, message);
function targetOf(p: Stored): SpecPlan["target"] {
  return {
    projectId: p.project_id,
    branch: p.branch,
    configVersion: p.config_version,
    bindingVersion: p.binding_version,
  };
}
function adjustmentState(p: Stored) {
  return { order: p.draft_steps.map(({key,batch})=>({key,batch})), exclusions: {...p.exclusions} };
}
function selectionKey(s: PlanSelection) {
  return s.kind === "list"
    ? s.id
    : s.tasks
        .map((t) => t.id)
        .sort()
        .join(",");
}
function view(p: Stored, input: Inputs, invalidItems: string[]): SpecPlan {
  const stale = p.status === "stale";
  const invalid = new Set(invalidItems);
  const items = input.items
    .filter((i) => !invalid.has(i.id))
    .map((i) => ({
      ...i,
      ...(stale ? { title: "有效來源項目", summary: "", acceptance: [], missing: [] } : {}),
      risks: [...new Set([...i.risks, ...(stale ? [] : p.prior_risks[i.id] ?? [])])].sort(),
    }));
  const steps = stale ? [] : p.draft_steps.filter(
    (s) => !s.itemIds.some((id) => invalid.has(id)),
  );
  return {
    id: p.id,
    groupId: p.group_id,
    target: targetOf(p),
    baseSha: p.base_sha,
    adjustmentCount: p.adjustments.length,
    selection: p.selection,
    version: p.version,
    status: p.status,
    detail: [stale ? "來源或規劃目標已變更，請重新確認。" : p.detail, p.erased_risk ? "先前規劃曾標示風險，原文已隨來源清除，請人工重新確認" : ""].filter(Boolean).join("　"),
    items,
    steps,
    invalidItems,
    exclusions: stale ? {} : p.exclusions,
    gaps: stale ? [] : coverage(items, steps, p.exclusions),
  };
}

async function stopWork(c: DbClient, p: Stored) {
  await c.query(
    "UPDATE tasks SET status='cancelled',approved_version=NULL,updated_at=now() WHERE spec_plan_id=$1 AND status IN ('queued','budget_wait','running','reviewing','awaiting_approval')",
    [p.id],
  );
  await c.query("DELETE FROM spec_plan_claims WHERE plan_id=$1", [p.id]);
}

export class SpecPlans {
  constructor(
    private db: Database,
    private github: GitHub,
  ) {}
  private async find(id: string) {
    const p = await this.db.one<Stored>(
      "SELECT * FROM spec_plans WHERE id=$1",
      [id],
    );
    if (!p) throw new AppError(404, "找不到規格計畫");
    return p;
  }
  private async head(groupId: string, t: SpecPlan["target"]) {
    const project = await this.db.one<Project>(
      `SELECT p.* FROM projects p JOIN group_projects gp ON gp.project_id=p.id JOIN groups g ON g.id=gp.group_id
      WHERE g.id=$1 AND p.id=$2 AND g.enabled AND p.enabled AND p.validated_at IS NOT NULL AND p.repo_missing_at IS NULL`,
      [groupId, t.projectId],
    );
    if (!project) return null;
    try {
      return await this.github.base({ ...project, base_branch: t.branch });
    } catch (e) {
      if (e instanceof BranchUnavailable) throw new AppError(503, "目前無法確認分支是否存在或仍有存取權，請稍後重新檢查。");
      throw new AppError(503, "無法確認遠端分支版本，請稍後再試。");
    }
  }
  private async lockTarget(c: DbClient, groupId: string, t: SpecPlan["target"]) {
    // 儲存庫遺失先鎖專案再解除綁定，規劃須在取得群組鎖前等候專案。
    const p = (
      await c.query(
        `SELECT p.config_version FROM projects p JOIN group_projects gp ON gp.project_id=p.id
      WHERE gp.group_id=$1 AND gp.project_id=$2 AND p.enabled AND p.validated_at IS NOT NULL AND p.repo_missing_at IS NULL FOR SHARE OF p,gp`,
        [groupId, t.projectId],
      )
    ).rows[0];
    const g = (
      await c.query(
        "SELECT enabled,binding_version FROM groups WHERE id=$1 FOR UPDATE",
        [groupId],
      )
    ).rows[0];
    return (
      g?.enabled &&
      g.binding_version === t.bindingVersion &&
      p?.config_version === t.configVersion
    );
  }
  private async current(c: DbClient, prior: Stored, head: string | null) {
    const bound = await this.lockTarget(c, prior.group_id, targetOf(prior));
    // 撤回交易先鎖訊息再清除草稿衍生文字，這裡也先鎖來源。
    const input = await planSources(c, prior.group_id, prior.selection);
    const p = (
      await c.query<Stored>("SELECT * FROM spec_plans WHERE id=$1 FOR UPDATE", [
        prior.id,
      ])
    ).rows[0];
    if (
      p.project_id !== prior.project_id ||
      p.branch !== prior.branch ||
      p.base_sha !== prior.base_sha ||
      p.binding_version !== prior.binding_version ||
      p.config_version !== prior.config_version ||
      p.work_id !== prior.work_id
    )
      throw conflict("規格計畫已更新，請重新開啟。");
    const invalid = [
      ...new Set([
        ...input.invalidItems,
        ...Object.keys(p.snapshot).filter(
          (id) =>
            input.snapshot[id]?.fingerprint !== p.snapshot[id].fingerprint,
        ),
      ]),
    ];
    const reason =
      input.detail ||
      (invalid.length
        ? "部分來源已更新，請重新規劃。"
        : !bound || !head || head !== p.base_sha
          ? "專案、綁定或分支基底已改變，請重新確認後規劃。"
          : "");
    const sourceIds = [...new Set(Object.values(p.snapshot).flatMap(item => item.sourceIds))];
    if (reason && p.status !== "discarded" && (await c.query(
      `SELECT 1 FROM unnest($2::text[]) source(id) WHERE NOT EXISTS (
         SELECT 1 FROM messages m WHERE m.group_id=$1 AND m.id=source.id
         AND NOT m.revoked AND m.received_at>message_retention_cutoff()) LIMIT 1`,
      [p.group_id, sourceIds],
    )).rowCount) {
      await c.query("SELECT erase_spec_plan($1)", [p.id]);
      Object.assign(p, (await c.query<Stored>("SELECT * FROM spec_plans WHERE id=$1", [p.id])).rows[0]);
    } else if (!["discarded", "stale"].includes(p.status) && reason) {
      await stopWork(c, p);
      Object.assign(
        p,
        (
          await c.query<Stored>(
            "UPDATE spec_plans SET status='stale',detail=$2,version=version+1 WHERE id=$1 RETURNING *",
            [p.id, reason],
          )
        ).rows[0],
      );
      await this.db.audit(
        null,
        "spec_plan_stale",
        "規格計畫 " + p.id + " 已過期",
        c,
      );
    }
    if (p.status === "planning" && p.work_id) {
      const work = (
        await c.query("SELECT status,(SELECT (value->>'paused')::boolean FROM settings WHERE id=1) AS paused FROM tasks WHERE id=$1", [
          p.work_id,
        ])
      ).rows[0];
      if (work) p.detail = work.status === "budget_wait" ? "等待額度恢復。" : work.status === "queued" ? (work.paused ? "系統暫停派工，規劃仍在排隊。" : "規劃工作排隊中。") : "正在執行唯讀規劃。";
      if (
        !work ||
        !["running", "queued", "budget_wait"].includes(work.status)
      ) {
        Object.assign(
          p,
          (
            await c.query<Stored>(
              "UPDATE spec_plans SET status='failed',detail='規劃工作已中斷，請重新規劃。',version=version+1 WHERE id=$1 RETURNING *",
              [p.id],
            )
          ).rows[0],
        );
      }
    }
    return { p, input, invalid };
  }
  private async enqueue(c: DbClient, p: Stored, input: Inputs, actor: string) {
    const prompt = JSON.stringify({items: input.items, sources: input.sources, baseCommit: p.base_sha});
    // 以結構化輸出的 64 KiB 作為保守文字預算，保留 4 KiB 給工作指示。
    if (Buffer.byteLength(prompt) + instructionBytes > 64 * 1024)
      throw conflict("完整規格超過規劃文字上限（60 KiB），請將規格拆成獨立需求再規劃。");
    await c.query(
      "INSERT INTO spec_plan_claims(item_id,plan_id) SELECT unnest($1::uuid[]),$2",
      [input.items.map((i) => i.id), p.id],
    );
    const work = (
      await c.query<Task>(
        `INSERT INTO tasks(spec_plan_id,group_id,project_id,target_branch,mode,title,summary,status,approved_version,source_ids,dedupe_key)
      VALUES($1,$2,$3,$4,'query','規格計畫草稿','唯讀整理規格','queued',1,$5,$6) RETURNING *`,
        [
          p.id,
          p.group_id,
          p.project_id,
          p.branch,
          input.sourceIds,
          "spec-plan:" + p.id + ":" + p.version,
        ],
      )
    ).rows[0];
    await saveTaskImageRefs(c, work, input.referencedImages);
    const images = await getTaskImages(this.db, work.id, work.version, c);
    const sizes = images.map(image => Buffer.byteLength(image.data, "base64"));
    if (sizes.some(size => size > imageByteLimit) || sizes.reduce((total, size) => total + size, 0) > imageLimits.bytes)
      throw conflict("轉換後圖片超過單張 10 MiB 或合計 30 MiB 上限，請縮小圖片並重新送出。");
    const requestBytes = Buffer.byteLength(JSON.stringify({prompt, images})) + instructionBytes;
    if (requestBytes > subscriptionLimits.requestBytes)
      throw conflict("規格與圖片合計超過模型請求大小上限，請拆分規格或縮小圖片再規劃。");
    if (input.detail) throw conflict(input.detail);
    await saveProjectConfirmation(c, work, "manual", actor);
    await c.query("UPDATE spec_plans SET work_id=$2 WHERE id=$1", [
      p.id,
      work.id,
    ]);
    await this.db.audit(
      null,
      "spec_plan_start",
      actor + " 開始規劃 " + p.id + " 第 " + p.version + " 版",
      c,
    );
    return view(p, input, []);
  }
  async start(data: z.infer<typeof create>, actor: string) {
    const { groupId, target, source } = data;
    const head = await this.head(groupId, target);
    // 同一來源若已在另一分支規劃，也須讀該分支的現況。遠端查詢一律在交易外。
    const previous = await this.db.query<Stored>(
      `SELECT p.* FROM spec_plans p WHERE p.group_id=$1 AND (p.project_id<>$2 OR p.branch<>$3)
       AND EXISTS(SELECT 1 FROM spec_plan_claims s WHERE s.plan_id=p.id
         AND (p.selection->>'id'=$4 OR s.item_id=ANY($5::uuid[])))`,
      [
        groupId,
        target.projectId,
        target.branch,
        source.kind === "list" ? source.id : null,
        source.kind === "tasks" ? source.tasks.map((t) => t.id) : [],
      ],
    );
    const observed = new Map<string, string | null>();
    const targetKey = (p: Stored) => JSON.stringify([p.project_id, p.branch]);
    for (const p of previous) {
      const key = targetKey(p);
      if (!observed.has(key))
        observed.set(key, await this.head(groupId, targetOf(p)));
    }
    return this.db.transaction(async (c) => {
      if (!(await this.lockTarget(c, groupId, target)) || !head)
        throw conflict(
          "專案、綁定或分支無法確認，請先到群組設定綁定可用專案並確認分支。",
        );
      const input = await planSources(c, groupId, source);
      const owners = (
        await c.query<Stored>(
          `SELECT DISTINCT p.* FROM spec_plans p JOIN spec_plan_claims s ON s.plan_id=p.id WHERE s.item_id=ANY($1)`,
          [input.items.map((i) => i.id)],
        )
      ).rows;
      if (owners.length && input.detail) throw conflict(input.detail);
      for (const owner of owners) {
        const sameTarget =
          owner.project_id === target.projectId &&
          owner.branch === target.branch;
        const ownerHead = sameTarget ? head : observed.get(targetKey(owner));
        if (ownerHead === undefined)
          throw conflict("來源剛被另一份規格計畫占用，請重新開啟。");
        const checked = await this.current(c, owner, ownerHead);
        if (checked.p.status === "stale") continue;
        if (
          sameTarget &&
          selectionKey(owner.selection) === selectionKey(source)
        )
          return view(checked.p, checked.input, checked.invalid);
        throw conflict("部分來源已在另一份規格計畫，請先檢查或捨棄該草稿。");
      }
      const p = (
        await c.query<Stored>(
          `INSERT INTO spec_plans(group_id,project_id,branch,base_sha,binding_version,config_version,selection,snapshot,status)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'planning') RETURNING *`,
          [
            groupId,
            target.projectId,
            target.branch,
            head,
            target.bindingVersion,
            target.configVersion,
            JSON.stringify(source),
            JSON.stringify(input.snapshot),
          ],
        )
      ).rows[0];
      return this.enqueue(c, p, input, actor);
    });
  }
  async get(id: string) {
    const prior = await this.find(id);
    const head = await this.head(prior.group_id, targetOf(prior));
    return this.db.transaction(async (c) => {
      const { p, input, invalid } = await this.current(c, prior, head);
      return view(p, input, invalid);
    });
  }
  async change(id: string, a: z.infer<typeof action>, actor: string) {
    const prior = await this.find(id);
    const oldHead = a.action === "discard" ? prior.base_sha : await this.head(prior.group_id, targetOf(prior));
    const newHead =
      a.action === "retry" ? await this.head(prior.group_id, a.target) : null;
    const result = await this.db.transaction(async (c) => {
      const { p, input, invalid } = await this.current(c, prior, oldHead);
      if (p.version !== a.version || p.status === "discarded") return null;
      if (a.action === "retry") {
        if (
          selectionKey(a.source) !== selectionKey(p.selection) ||
          !newHead ||
          !(await this.lockTarget(c, p.group_id, a.target))
        )
          throw conflict("請重新確認同一份規格、專案與分支。");
        const fresh = await planSources(c, p.group_id, a.source);

        await stopWork(c, p);
        const other = await c.query(
          "SELECT 1 FROM spec_plan_claims WHERE item_id=ANY($1)",
          [fresh.items.map((i) => i.id)],
        );
        if (other.rowCount) throw conflict("部分來源已在另一份計畫中。");
        const next = (
          await c.query<Stored>(
            `UPDATE spec_plans SET version=version+1,status='planning',detail='',failure=NULL,selection=$2,snapshot=$3,project_id=$4,branch=$5,base_sha=$6,
          binding_version=$7,config_version=$8,draft_steps='[]',exclusions='{}' WHERE id=$1 RETURNING *`,
            [
              id,
              JSON.stringify(a.source),
              JSON.stringify(fresh.snapshot),
              a.target.projectId,
              a.target.branch,
              newHead,
              a.target.bindingVersion,
              a.target.configVersion,
            ],
          )
        ).rows[0];
        return this.enqueue(c, next, fresh, actor);
      }
      const before = adjustmentState(p);
      if (a.action === "discard") {
        await stopWork(c, p);
        p.status = "discarded";
        p.draft_steps = [];
        p.exclusions = {};
        p.prior_risks = {};
        p.detail = "";
      } else {
        if (p.status !== "ready" && p.status !== "incomplete")
          throw conflict("請重新開啟可檢查的草稿再調整。");
        const steps = new Map(p.draft_steps.map((s) => [s.key, s]));
        const kept = new Set(a.order.map((s) => s.key));
        const removed = p.draft_steps.filter((s) => !kept.has(s.key));
        if (
          kept.size !== a.order.length ||
          a.order.some((s) => !steps.has(s.key)) ||
          removed.length !== Object.keys(a.removed).length ||
          removed.some((s) => !Object.hasOwn(a.removed,s.key))
        )
          throw new AppError(
            400,
            "請確認每個步驟只出現一次，移除的每一步都須填寫原因。",
          );
        p.draft_steps = a.order.map((s) => ({
          ...steps.get(s.key)!,
          batch: s.batch,
        }));
        checkBatches(p.draft_steps);
        for (const s of removed)
          for (const item of s.itemIds)
            if (!p.draft_steps.some((k) => k.itemIds.includes(item)))
              p.exclusions[item] = redact(a.removed[s.key]);
        for (const item of a.restoreExcluded ?? []) {
          if (!Object.hasOwn(p.exclusions, item) || Object.hasOwn(a.excluded ?? {}, item))
            throw new AppError(400, "只能取消已排除的來源項目。");
          delete p.exclusions[item];
        }
        for (const [item, reason] of Object.entries(a.excluded ?? {})) {
          if (
            !Object.hasOwn(input.snapshot, item) ||
            p.draft_steps.some((step) => step.itemIds.includes(item))
          )
            throw new AppError(400, "只能排除這份草稿中未安排的來源項目。");
          p.exclusions[item] = redact(reason);
        }
        p.status = coverage(input.items, p.draft_steps, p.exclusions).length
          ? "incomplete"
          : "ready";
      }
      const after = adjustmentState(p);
      const removedKeys = a.action === "edit" ? Object.keys(a.removed) : [];
      const removedSet = new Set(removedKeys);
      const reorder = JSON.stringify(before.order.filter(step => !removedSet.has(step.key))) !== JSON.stringify(after.order);
      const excluded = Object.keys(after.exclusions).filter(key => before.exclusions[key] !== after.exclusions[key]);
      const restored = Object.keys(before.exclusions).filter(key => !Object.hasOwn(after.exclusions, key));
      const adjustment = a.action === "edit" && (removedKeys.length || excluded.length || restored.length || reorder) ? [{
        before, after, actor, at: new Date().toISOString(),
        fromVersion:p.version, toVersion:p.version+1,
        removed:Object.fromEntries(Object.entries(a.removed).map(([key,reason])=>[key,redact(reason)])),
      }] : [];
      const updated = (
        await c.query<Stored>(
          "UPDATE spec_plans SET status=$2,version=version+1,draft_steps=$3,exclusions=$4,detail=$5,prior_risks=$6,adjustments=CASE WHEN $2='discarded' THEN '[]'::jsonb ELSE adjustments || $7::jsonb END WHERE id=$1 RETURNING *",
          [
            id,
            p.status,
            JSON.stringify(p.draft_steps),
            JSON.stringify(p.exclusions),
            p.detail,
            JSON.stringify(p.prior_risks),
            JSON.stringify(adjustment),
          ],
        )
      ).rows[0];
      await this.db.audit(
        null,
        "spec_plan_" + a.action,
        a.action === "discard" ? `捨棄規格計畫 ${id}` : JSON.stringify({
          計畫: id,
          移除步驟: removedKeys.map(key => createHash("sha256").update(key).digest("hex")),
          排除項目: excluded.length,
          取消排除: restored.length,
          調整順序或批次: reorder ? 1 : 0,
        }),
        c,
      );
      return view(updated, input, invalid);
    });
    if (!result) throw conflict("計畫版本已變更，請重新開啟再操作。");
    return result;
  }
  async withWork<T>(
    task: Task,
    head: string,
    fn: (c: DbClient, p: Stored, input: Inputs) => Promise<T>,
  ) {
    const prior = await this.find(task.spec_plan_id!);
    const result = await this.db.transaction(async (c) => {
      const { p, input } = await this.current(c, prior, head);
      const running = (
        await c.query(
          "SELECT 1 FROM tasks WHERE id=$1 AND version=$2 AND approved_version=$2 AND status='running' AND task_project_confirmed(id) FOR UPDATE",
          [task.id, task.version],
        )
      ).rowCount;
      if (p.status !== "planning" || p.work_id !== task.id || !running)
        return null;
      return { value: await fn(c, p, input) };
    });
    if (!result) throw conflict("規劃工作或來源已更新，已停止交付。");
    return result.value;
  }
  async fail(task: Task, cause: unknown) {
    const prior = await this.find(task.spec_plan_id!);
    await this.db.transaction(async (c) => {
      const { p } = await this.current(c, prior, prior.base_sha);
      if (p.status !== "planning" || p.work_id !== task.id) return;
      const parsed = modelFailure(cause);
      const failure = parsed instanceof TriageFailure ? {code:parsed.code,...parsed.evidence} : null;
      const reason = cause instanceof ImagesBlocked ? cause.message :
        cause instanceof AppError &&
        cause.statusCode === 422 &&
        cause.message.startsWith("規劃結果")
          ? cause.message
          : cause instanceof AppError && cause.statusCode === 408
            ? "規劃超過時間限制，請重新規劃。"
            : failure ? triageReason(failure).replaceAll("判讀", "規劃") + "，請確認後重新規劃。" : "唯讀規劃未完成，請重新規劃。";
      await c.query(
        "UPDATE tasks SET status='failed',last_error=$2,updated_at=now() WHERE id=$1 AND version=$3",
        [task.id, reason, task.version],
      );
      await c.query(
        "UPDATE spec_plans SET status='failed',detail=$2,failure=$3,version=version+1 WHERE id=$1",
        [p.id, reason, failure],
      );
      await this.db.audit(
        null,
        "spec_plan_failed",
        "規格計畫 " + p.id + "：" + reason,
        c,
      );
    });
  }
  async deliver(task: Task, head: string, raw: unknown) {
    await this.withWork(task, head, async (c, p, input) => {
      const { steps, risksByItem, hasModelRisk } = readDraft(raw, input.items, p.prior_risks);
      const status = coverage(input.items, steps, {}).length
        ? "incomplete"
        : "ready";

      await c.query(
        "UPDATE spec_plans SET version=version+1,status=$2,draft_steps=$3,prior_risks=$4,has_model_risk=has_model_risk OR $5 WHERE id=$1",
        [p.id, status, JSON.stringify(steps), JSON.stringify(risksByItem), hasModelRisk],
      );
      await c.query(
        "UPDATE tasks SET status='answered',updated_at=now() WHERE id=$1",
        [task.id],
      );
      await this.db.audit(
        null,
        "spec_plan_draft",
        "完成規格計畫 " + p.id + " 第 " + (p.version + 1) + " 版",
        c,
      );
    });
  }
}
export function registerSpecPlans(app: FastifyInstance, db: Database) {
  const plans = new SpecPlans(db, new GitHub());
  app.post("/api/spec-plans", async (req) => {
    const actor = await requireAdmin(db, req);
    return plans.start(create.parse(req.body), actor.login);
  });
  app.get<{ Params: { id: string } }>("/api/spec-plans/:id", async (req) => {
    await requireAdmin(db, req);
    return plans.get(id.parse(req.params.id));
  });
  app.post<{ Params: { id: string } }>("/api/spec-plans/:id", async (req) => {
    const actor = await requireAdmin(db, req);
    return plans.change(
      id.parse(req.params.id),
      action.parse(req.body),
      actor.login,
    );
  });
}
