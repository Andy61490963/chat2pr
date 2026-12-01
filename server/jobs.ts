import { HttpEmbedder, type Embedder } from "./embedder.js";
import { checkIntegrations } from "./integrations.js";
import { capacitySample, InferenceSchedule, lastInference, probeInference, readCapacity } from "./inference-health.js";
import { RepoIndexer, scheduleRepoIndex } from "./repo-index.js";
import { Retrieval } from "./retrieval.js";
import { PgBoss, type JobWithMetadata, type WorkHandler } from "pg-boss";
import { safeQueueHandler } from "./queue-error.js";
import { ValidationQueue, type ValidationJob } from "./validation-queue.js";
import { Database } from "./db.js";
import { config, secrets } from "./config.js";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { secretsPath } from "./config.js";
import { Budget } from "./budget.js";
import { GitHub } from "./github.js";
import { Line } from "./line.js";
import type { DiscordChatPlatform } from "./discord-platform.js";
import { quotaWaitReason, tellGroupWaiting, waitNotificationBucket, waitNotificationKey } from "./group-replies.js";
import { dueTriageGroups } from "./triage-window.js";
import {
  Triage,
  OpenAIClassifier,
  CodexClassifier,
  ModeClassifier,
} from "./triage.js";
import { Execution, HttpRunner, type Runner } from "./execution.js";
import { cleanup, backup, downloadPendingImages, downloadPendingDocuments } from "./maintenance.js";
import { runDueChecks, syncCheckEnvironments } from "./checks.js";
import { announceNewGroups, syncGroupNames } from "./line-groups.js";
import { recordHealth } from "./health.js";
import { checkStuckTasks } from "./stuck-tasks.js";
import { syncOpenPullRequests } from "./pr-sync.js";
import { syncProjectRepos } from "./repo-missing.js";
import { TriageFailure } from "./triage-diagnostic.js";
import { exhaustedSubscriptionQuota, reservedQuotaHold, runnerUnreachableQuota, unknownSubscriptionQuota } from "../shared/subscription-quota.js";
import { triageReason, triageNextStep } from "../shared/triage-diagnostic.js";
import { AppError, redact } from "./policy.js";
import { SubscriptionGate, SubscriptionBlocked } from "./subscription-gate.js";
import { dailyDockerCleanup } from "./docker-cleanup.js";
import {
  maxRuns,
  queueEstimate,
  queueSnapshot,
  RECOVER_LOCK,
  RUN_LOCK,
  hostHold,
} from "./capacity.js";
import { tunnelReading } from "./tunnel-provider.js";
import { diskMaintenance } from "./docker-disk.js";
import type { Project, Settings, Task } from "../shared/types.js";
export async function notifyQueueWaits(db: Database, limit: number) {
  const candidates = await db.query<{id: string; destination: string}>(
    `SELECT t.id,COALESCE(t.discord_thread_id,t.group_id) AS destination
     FROM tasks t JOIN groups g ON g.id=t.group_id
     WHERE t.spec_plan_id IS NULL AND t.status='queued' AND (t.retry_at IS NULL OR t.retry_at<=now())
       AND t.updated_at<now()-interval '1 minute' AND t.approved_version=t.version
       AND g.left_at IS NULL AND g.reply_mode IN ('results','all') AND task_project_confirmed(t.id)
       AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.dedupe_key=${waitNotificationKey})
     ORDER BY t.created_at,t.id LIMIT 20`, [waitNotificationBucket()],
  );
  if (!candidates.length) return;
  const snapshot = await queueSnapshot(db);
  const destinations = new Map(candidates.map(t => [t.id, t.destination]));
  const told = new Set<string>();
  for (const t of snapshot.queued) {
    const destination = destinations.get(t.id);
    if (destination && !told.has(destination) && (t.code === 'changing' || (t.code === 'waiting' && snapshot.occupied >= limit))) {
      await tellGroupWaiting(db, t.id, 'busy', await queueEstimate(db.pool, t.id, limit));
      told.add(destination);
    }
  }
}
export async function recoverInterrupted(
  db: Database,
  runner: Runner,
  budget: Budget,
  line: Line,
) {
  const lock = await db.pool.connect();
  let locked = false;
  try {
    locked = (
      await lock.query("SELECT pg_try_advisory_lock($1) AS locked", [
        RECOVER_LOCK,
      ])
    ).rows[0].locked;
    if (!locked) return;
    const interrupted = await db.query<{
      id: string;
      task_id: string;
      reservation_id: string;
    }>("SELECT * FROM runs WHERE completed_at IS NULL");
    for (const r of interrupted) {
      // 同時有多個執行：只回收沒有程序持有任務鎖的紀錄（程序結束或連線中斷時鎖會自動釋放）。
      const owned = (
        await lock.query(
          "SELECT pg_try_advisory_lock($1,hashtext($2)) AS locked",
          [RUN_LOCK, r.task_id],
        )
      ).rows[0].locked;
      if (!owned) continue;
      try {
        await recoverRun(db, runner, budget, line, r);
      } catch (e) {
        // 執行器連不上或逾時：這筆留到下一輪再回收，不讓整輪排程（通知、派工、心跳）停下來。
        console.warn("中斷回收：", redact(String(e)));
      } finally {
        await lock.query("SELECT pg_advisory_unlock($1,hashtext($2))", [
          RUN_LOCK,
          r.task_id,
        ]);
      }
    }
  } finally {
    if (locked)
      await lock.query("SELECT pg_advisory_unlock($1)", [RECOVER_LOCK]);
    lock.release();
  }
}
async function recoverRun(
  db: Database,
  runner: Runner,
  budget: Budget,
  line: Line,
  r: { id: string; task_id: string; reservation_id: string },
) {
  // 先收回這次執行的憑證，再請執行器停掉容器；停不掉（執行器沒回應）就保留未完成紀錄，下一輪再試。
  await db.query(
    "UPDATE runs SET proxy_active=false,token_hash=NULL WHERE id=$1",
    [r.id],
  );
  // 與 Execution 收尾的取消一樣等 20 秒；沿用預設的 30 分鐘會讓整個排程器停住。
  await runner.call("cancel", { runId: r.id }, 20000);
  // 收尾時取消失敗留下的紀錄已寫好結果（answered、ready…），不要覆寫成 interrupted。
  await db.query(
    "UPDATE runs SET completed_at=now(),outcome=CASE WHEN outcome IS NULL OR outcome IN ('running','reviewing') THEN 'interrupted' ELSE outcome END WHERE id=$1",
    [r.id],
  );
  await budget.recoverExpired(r.reservation_id);
  const failed = await db.query(
    "UPDATE tasks SET status='failed',last_error=CASE WHEN spec_plan_id IS NULL THEN '服務曾中斷；重試前會先核對 GitHub PR' ELSE '規劃工作已中斷，請重新規劃。' END,updated_at=now() WHERE id=$1 AND status IN ('running','reviewing') RETURNING spec_plan_id",
    [r.task_id],
  );
  // 任務已經完成（已回答、待合併…）就只是收尾，不叫管理者重試；仍維持人工重試，不自動重跑。
  if (!failed.length) return;
  if (failed[0].spec_plan_id) {
    await db.audit(r.task_id, "interrupted", "規劃工作已中斷並回收，管理者可重新規劃。");
    return;
  }
  await db.audit(
    r.task_id,
    "interrupted",
    "執行曾中斷，已回收執行環境；重試前會先核對 GitHub PR",
  );
  await line.notify(
    r.task_id,
    "interrupted",
    `interrupted:${r.id}`,
    "執行曾中斷，請檢視並重試；系統會先核對遠端結果。",
  );
}
export async function runTriageJob(db: Database, triage: Triage, groupId: string) {
  const save = (ok: boolean, detail: string, reading: "success" | "control" | "failure") => db.query(
    `INSERT INTO service_health(name,ok,detail,probe_info) VALUES('triage',$1,$2,$3)
     ON CONFLICT(name) DO UPDATE SET ok=excluded.ok,detail=excluded.detail,probe_info=excluded.probe_info,checked_at=now()`,
    [ok, detail, { triageReading: reading }]);
  try {
    if (await triage.process(groupId, true)) await save(true, "最近一次判讀成功", "success");
  } catch (error) {
    const failure = error instanceof TriageFailure ? error : undefined;
    const quota = !failure && error instanceof Error && "statusCode" in error && error.statusCode === 429;
    const conflict = !failure && error instanceof AppError && error.statusCode === 409;
    const code = failure?.code ?? "unknown";
    const detail = error instanceof SubscriptionBlocked ? {
      reserve: reservedQuotaHold, exhausted: exhaustedSubscriptionQuota, unknown: unknownSubscriptionQuota, runner_unreachable: runnerUnreachableQuota,
    }[error.kind] :
      quota ? "判讀額度暫停（429），訊息已保留。" :
      conflict ? "判讀條件已變更（409），訊息已保留。" :
      `${triageReason({ code, ...failure?.evidence })}。${triageNextStep({ code, ...failure?.evidence })}`;
    await save(false, detail, quota || conflict ? "control" : "failure").catch(() => console.warn("群組判讀健康讀數無法寫入"));
    if (!quota) throw error;
  }
}

export async function startJobs(
  db: Database,
  adapters: { github?: GitHub; runner?: Runner; model?: Embedder; discord?: DiscordChatPlatform | (() => DiscordChatPlatform | undefined) } = {},
) {
  const previous = await db.one<{ checked_at: Date }>(
    "SELECT checked_at FROM service_health WHERE name='queue'",
  );
  if (previous && Date.now() - new Date(previous.checked_at).getTime() > 60000)
    await db.audit(
      null,
      "recovery",
      `服務重新啟動；前次心跳為 ${new Date(previous.checked_at).toISOString()}`,
    );
  const boss = new PgBoss(config().databaseUrl);
  boss.on("error", (e) => {
    console.error("工作佇列：", redact(e.message));
  });
  await boss.start();
  for (const name of [
    "triage",
    "embed",
    "repo-index",
    "repo-discover",
    "execute",
    "validate",
    "maintenance",
    "pr-sync",
    "stuck-tasks",
    "backup",
    "notifications",
    "images",
    "issues",
    "knowledge",
  ])
    await boss.createQueue(name, {
      retryLimit: name === "execute" ? 0 : 2,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 2400,
    });
  // 原 handler 先處理額度等控制流程，最後一層才限制佇列保存的錯誤內容。
  const work = <T>(
    name: string,
    handler: WorkHandler<T>,
    options: {
      localConcurrency?: number;
      localGroupConcurrency?: number;
      pollingIntervalSeconds?: number;
    } = {},
  ) => boss.work<T>(name, options, safeQueueHandler(handler));
  const inferenceSchedule = new InferenceSchedule(Date.now, model => lastInference(db, model));
  const budget = new Budget(db),
    github = adapters.github ?? new GitHub(),
    line = new Line(db, adapters.discord),
    runner = adapters.runner ?? new HttpRunner(),
    subscriptionGate = new SubscriptionGate(db, runner.account?.bind(runner)),
    retrieval = new Retrieval(db, adapters.model),
    triage = new Triage(
      db,
      new ModeClassifier(
        db,
        new OpenAIClassifier(budget),
        new CodexClassifier(runner),
        subscriptionGate,
      ),
      github,
      line,
      budget,
      retrieval,
    ),
    execution = new Execution(db, github, line, budget, runner, retrieval, () => inferenceSchedule.request());
  await work<{ groupId: string }>(
    "triage",
    async (jobs) => {
      for (const j of jobs) await runTriageJob(db, triage, j.data.groupId);
    },
    { localConcurrency: 1, pollingIntervalSeconds: 1 },
  );
  const executeWorkers: string[] = [];
  async function resizeExecuteWorkers(limit: number) {
    while (executeWorkers.length > limit)
      await boss.offWork("execute", { id: executeWorkers.pop()!, wait: false });
    while (executeWorkers.length < limit) {
      const id: string = await work<{ taskId: string }>(
        "execute",
        async (jobs) => {
          for (const j of jobs) await execution.execute(j.data.taskId);
          // 完成才喚醒自己的下一次取件。取不到工作時回到正常輪詢。
          boss.notifyWorker(id);
        },
        { localGroupConcurrency: 1 },
      );
      executeWorkers.push(id);
    }
  }
  const validationQueue = new ValidationQueue(db, boss);
  await boss.work(
    "validate",
    { includeMetadata: true, pollingIntervalSeconds: 1 },
    safeQueueHandler(async (jobs: JobWithMetadata<ValidationJob>[]) => {
      for (const job of jobs) await validationQueue.work(job, execution);
    }),
  );
  await work<{ id: string }>("repo-discover", async (jobs) => {
    for (const job of jobs) {
      const project = await db.one<Project>(
        "SELECT * FROM projects WHERE id=$1 AND validated_at IS NOT NULL",
        [job.data.id],
      );
      if (project && (await db.settings()).rag_enabled)
        await scheduleRepoIndex(db, project, await github.base(project));
    }
  });
  const repoIndexer = new RepoIndexer(db, github, adapters.model);
  await work("repo-index", () => repoIndexer.work(), { localConcurrency: 1 });
  await work(
    "embed",
    async () => {
      for (let batch = 0; batch < 10; batch++)
        if ((await retrieval.indexBatch()) < 16) break;
    },
    { localConcurrency: 1 },
  );
  // 已經找不到的專案每小時再找一次就好（要逐一問每個安裝）；App 裝到新地方時 Webhook 會立刻再找。
  let missingScan = 0;
  await work("pr-sync", async () => {
    const all = Date.now() - missingScan >= 3600_000;
    if (all) missingScan = Date.now();
    // 先確認每個儲存庫現在在哪；找不到的專案先不查 PR，接回後再同步。
    await syncProjectRepos(db, github, all ? "all" : "present");
    await syncOpenPullRequests(db, github);
  });
  await work("maintenance", async () => {
    await cleanup(db);
    // 定期檢查的執行紀錄只保留 30 天。
    await db.query(
      "DELETE FROM scheduled_check_runs WHERE started_at<now()-interval '30 days'",
    );
    // 每天清理一次這個系統用不到的舊映像與建置快取；失敗不影響其他維護。
    await dailyDockerCleanup(db, (path, body, timeoutMs) =>
      runner.call(path, body, timeoutMs),
    ).catch((e) => console.warn("Docker 清理失敗：", redact(String(e))));
    // Docker 磁碟盤點與空間提醒；清理規則預設全部關閉，開啟的規則每天執行一次。
    await diskMaintenance(db, (path, body, timeoutMs) =>
      runner.call(path, body, timeoutMs),
    ).catch((e) => console.warn("Docker 磁碟檢查失敗：", redact(String(e))));
    // 每小時重新確認外部服務，設定頁的連線狀態不會停在上次手動檢查。
    await checkIntegrations(
      db,
      github,
      adapters.model ?? new HttpEmbedder(),
    ).catch((e) => console.warn("連線檢查失敗：", redact(String(e))));
    for (const r of await db.query<{ id: string }>(
      "SELECT id FROM runs WHERE completed_at<now()-interval '30 days' AND workspace IS NOT NULL",
    )) {
      await runner.call("dispose", { runId: r.id });
      await db.query("UPDATE runs SET workspace=NULL,result=NULL WHERE id=$1", [
        r.id,
      ]);
    }
  });
  await work("backup", async () => {
    await backup(db);
  });
  await work("notifications", async () => {
    await line.flushNotifications();
  });
  await work("images", async () => {
    await downloadPendingImages(db, line);
    await downloadPendingDocuments(db, line);
  });
  await work<{ taskId: string }>("issues", async (jobs) => {
    for (const j of jobs) await execution.syncIssue(j.data.taskId);
  });
  await work<{ projectId: string }>("knowledge", async (jobs) => {
    for (const j of jobs)
      await syncKnowledge(db, github, line, j.data.projectId);
  });
  await boss.schedule("maintenance", "10 * * * *");
  await work("stuck-tasks", async () => { await checkStuckTasks(db); });
  await boss.schedule("stuck-tasks", "* * * * *");
  // 每 10 分鐘確認儲存庫還在（搬家就跟過去），並補同步 PR 合併／關閉狀態，避免 Webhook 延遲時看板停在待合併。
  await boss.schedule("pr-sync", "*/10 * * * *");
  await boss.schedule("backup", "0 3 * * *", null, { tz: "Asia/Taipei" });
  let busy = false;
  let lastCheckSync = 0;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      // 回收失敗（例如執行器沒回應）只記錄，後面的通知、派工與心跳照常執行。
      await recoverInterrupted(db, runner, budget, line).catch((e) =>
        console.warn("中斷回收：", redact(String(e))),
      );
      // 定期檢查不呼叫 AI；失敗只影響該次檢查，不中斷其他排程。
      await runDueChecks(db, (path, body, timeoutMs) =>
        runner.call(path, body, timeoutMs),
      ).catch((e) => console.warn("定期檢查：", redact(String(e))));
      // 每分鐘核對一次檢查環境：群組或專案停用、系統暫停、閒置逾時都在這裡清除（#19）。
      if (Date.now() - lastCheckSync >= 60000) {
        lastCheckSync = Date.now();
        await syncCheckEnvironments(db, (path, body, timeoutMs) =>
          runner.call(path, body, timeoutMs),
        ).catch((e) => console.warn("定期檢查環境：", redact(String(e))));
      }
      await budget.recoverExpired();
      // 新群組第一次收到訊息後很快換成 LINE 上的名稱；之後每小時最多查一次。
      await syncGroupNames(db);
      await announceNewGroups(db);
      // 讀不到狀態檔：隧道尚未啟動。
      const tunnel = tunnelReading(
        await readFile(
          join(dirname(secretsPath), "tunnel-status.json"),
          "utf8",
        ).catch(() => null),
      );
      // 每 10 秒讀一次，連續兩次讀數確認、中斷持續滿五分鐘才發異常通知。
      await recordHealth(db, "tunnel", tunnel.ok, tunnel.detail, {
        confirm: true,
      });
      await boss.send(
        "notifications",
        {},
        { singletonKey: "notifications", singletonSeconds: 20 },
      );
      await boss.send(
        "images",
        {},
        { singletonKey: "images", singletonSeconds: 30 },
      );
      const snapshot = await db.one<{ value: Settings; revision: string }>(
        "SELECT value,revision FROM settings WHERE id=1",
      );
      const s = snapshot.value;
      const capacity = capacitySample(() => readCapacity(db, runner));
      const limit = maxRuns(s);
      await resizeExecuteWorkers(limit);
      await db.query(
        "INSERT INTO service_health(name,ok,detail) VALUES('queue',true,'持久化佇列運作中') ON CONFLICT(name) DO UPDATE SET ok=true,checked_at=now()",
      );
      const due = await db.one<{ due: boolean }>(
        "SELECT EXISTS(SELECT 1 FROM rag_pending WHERE available_at<=now() AND (backfill OR $1)) OR EXISTS(SELECT 1 FROM rag_backfill WHERE active AND NOT EXISTS(SELECT 1 FROM rag_pending WHERE backfill)) AS due",
        [s.rag_enabled],
      );
      if (due.due)
        await boss.send(
          "embed",
          {},
          { singletonKey: "embed", singletonSeconds: 10 },
        );
      if (
        s.rag_enabled &&
        (await db.one(
          "SELECT 1 FROM repo_indexes WHERE phase NOT IN ('ready','limited') AND retry_at<=now() LIMIT 1",
        ))
      )
        await boss.send(
          "repo-index",
          {},
          { singletonKey: "repo-index", singletonSeconds: 60 },
        );
      if (s.rag_enabled) {
        const unindexed = await db.query<{ id: string }>(
          "SELECT p.id FROM projects p WHERE p.validated_at IS NOT NULL AND EXISTS(SELECT 1 FROM group_projects gp WHERE gp.project_id=p.id) AND NOT EXISTS(SELECT 1 FROM repo_indexes r WHERE r.project_id=p.id)",
        );
        for (const { id } of unindexed)
          await boss.send(
            "repo-discover",
            { id },
            { singletonKey: id, singletonSeconds: 120 },
          );
      }
      if (s.paused) {
        // 暫停期間有排隊的工作就告訴群組一聲；同一群組每 6 小時最多一則。
        for (const t of await db.query<{ id: string }>(
          "SELECT DISTINCT ON (group_id) id FROM tasks WHERE spec_plan_id IS NULL AND status='queued' ORDER BY group_id,created_at",
        ))
          await tellGroupWaiting(db, t.id, "paused");
        return;
      }
      if (s.ai_mode !== "api") {
        try {
          await subscriptionGate.ensure();
        } catch (error) {
          if (!(error instanceof SubscriptionBlocked)) throw error;
          const held = await db.query<{ id: string; group_id: string; spec_plan_id: string | null }>(
            `UPDATE tasks SET status='budget_wait',last_error=$1,updated_at=now() WHERE status='queued'
             AND EXISTS(SELECT 1 FROM settings WHERE id=1 AND revision=$2 AND value->>'ai_mode'<>'api' AND NOT (value->>'paused')::boolean)
             RETURNING id,group_id,spec_plan_id`,
            [error.message, snapshot.revision],
          );
          await db.query(
            `UPDATE tasks SET last_error=$1,updated_at=now() WHERE status='budget_wait'
             AND last_error IS DISTINCT FROM $1 AND COALESCE(last_error,'') NOT LIKE '%今日執行次數%'
             AND EXISTS(SELECT 1 FROM settings WHERE id=1 AND revision=$2 AND value->>'ai_mode'<>'api' AND NOT (value->>'paused')::boolean)`,
            [error.message, snapshot.revision],
          );
          const told = new Set<string>();
          for (const t of held)
            if (!t.spec_plan_id && !told.has(t.group_id)) {
              told.add(t.group_id);
              await tellGroupWaiting(db, t.id, quotaWaitReason(error.kind));
            }
          return;
        }
        // 真正重新確認訂閱額度恢復，且尚未達每日執行上限，才重新排隊。
        void inferenceSchedule.tick(early => probeInference(db, runner, snapshot.revision, capacity, early), s.codex_model ?? null)?.catch(error =>
          console.warn("真實推論檢查：", redact(String(error))),
        );
        await db.query(
          `UPDATE tasks SET status='queued',last_error=NULL,updated_at=now() WHERE status='budget_wait'
           AND EXISTS(SELECT 1 FROM settings WHERE id=1 AND revision=$1 AND value->>'ai_mode'<>'api' AND NOT (value->>'paused')::boolean
           AND (SELECT count(*) FROM runs WHERE (started_at AT TIME ZONE 'Asia/Taipei')::date=(now() AT TIME ZONE 'Asia/Taipei')::date)<(value->>'daily_runs')::int)`,
          [snapshot.revision],
        );
      }
      for (const k of await db.query<{ project_id: string }>(
        "SELECT DISTINCT project_id FROM project_knowledge WHERE status='pending'",
      ))
        await boss.send(
          "knowledge",
          { projectId: k.project_id },
          { singletonKey: `knowledge:${k.project_id}`, singletonSeconds: 300 },
        );
      for (const t of await db.query<{ id: string }>(
        "SELECT id FROM tasks WHERE spec_plan_id IS NULL AND (issue_version IS NULL OR issue_version<version) AND status='queued' AND missing='[]'::jsonb AND project_id IS NOT NULL AND task_project_confirmed(id) ORDER BY created_at LIMIT 10",
      ))
        await boss.send(
          "issues",
          { taskId: t.id },
          { singletonKey: t.id, singletonSeconds: 300 },
        );
      const queued = await db.query<Pick<Task, "id" | "project_id" | "mode"> & { pending: boolean }>(
        `SELECT t.id,t.project_id,t.mode,
           EXISTS (SELECT 1 FROM pgboss.job j WHERE j.name='execute' AND j.singleton_key=t.id::text
             AND (j.state<'active' OR (j.state='active' AND j.started_on>=t.updated_at
               AND j.started_on>now()-interval '10 seconds'))) AS pending
         FROM tasks t WHERE t.status='queued' AND (t.retry_at IS NULL OR t.retry_at<=now())
         ORDER BY pending,t.created_at,t.id LIMIT 20`,
      );
      // 有工作要派、或正在暫停派工時讀主機資源：可用記憶體不足就暫停派新工作（執行中的不受影響），
      // 原因顯示在系統頁。暫停中佇列清空也繼續讀，回升的穩定期與異常通知的計時才不會中斷。
      const hold =
        queued.length || (await hostHold(db.pool))
          ? (await capacity()).hold
          : null;
      const tasks = hold ? [] : queued;
      for (const t of tasks) {
        if (t.pending) continue;
        // 去重只涵蓋仍待領的交付。舊程序留下的 active 工作不能擋住中斷後重試。
        await boss.upsert("execute", { taskId: t.id }, {
          singletonKey: t.id,
          group: t.mode !== "query" && t.project_id ? { id: t.project_id } : undefined,
        });
      }
      if (tasks.some((t) => !t.pending))
        for (const id of executeWorkers) boss.notifyWorker(id);
      // 等待中的修改仍由 pg-boss 保管，尚未領件的任務也要能收到原有的排隊提醒。
      if (tasks.length && s.group_replies !== false) await notifyQueueWaits(db, limit);
      if (s.ai_mode === "api")
        await db.query(
          "UPDATE tasks SET status='queued',last_error=NULL WHERE status='budget_wait' AND (updated_at AT TIME ZONE 'Asia/Taipei')::date<((now() AT TIME ZONE 'Asia/Taipei')::date)",
        );
      await db.query(
        "INSERT INTO service_health(name,ok,detail) VALUES('queue',true,'持久化佇列運作中') ON CONFLICT(name) DO UPDATE SET ok=true,checked_at=now()",
      );
    } catch (e) {
      console.error("排程器：", redact(String(e)));
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), 10000);
  await tick();
  // 判讀獨立每秒檢查，不增加其他維運工作的頻率，也不被其網路等待拖慢。
  let triageBusy: Promise<void> | undefined;
  const scheduleTriage = async () => {
    try {
      const groups = await dueTriageGroups(db);
      if (!groups.length) return;
      if ((await db.settings()).ai_mode !== "api")
        await subscriptionGate.ensure();
      for (const g of groups)
        await boss.send(
          "triage",
          { groupId: g.id },
          {
            singletonKey: g.id,
            singletonSeconds: 5,
          },
        );
    } catch (e) {
      if (!(e instanceof SubscriptionBlocked))
        console.error("判讀排程：", redact(String(e)));
    }
  };
  const triageTimer = setInterval(() => {
    if (!triageBusy)
      triageBusy = scheduleTriage().finally(() => {
        triageBusy = undefined;
      });
  }, 1000);
  await scheduleTriage();
  return {
    boss,
    line,
    enqueueValidation: validationQueue.enqueue,
    validationProgress: validationQueue.progress,
    stop: async () => {
      clearInterval(timer);
      clearInterval(triageTimer);
      await triageBusy;
      await inferenceSchedule.idle();
      await boss.stop({ graceful: true, timeout: 10000 });
    },
  };
}
// 專案知識以 PR 寫進目標專案的 AGENTS.md；合併前由開發流程直接帶入提示。
export async function syncKnowledge(
  db: Database,
  github: GitHub,
  line: Line,
  projectId: string,
) {
  const project = await db.one<Project>("SELECT * FROM projects WHERE id=$1", [
    projectId,
  ]);
  const items = await db.query<{ id: string; content: string; status: string }>(
    "SELECT id,content,status FROM project_knowledge WHERE project_id=$1 AND status IN ('pending','in_pr') ORDER BY created_at",
    [projectId],
  );
  const pending = items.filter((i) => i.status === "pending");
  if (!project || !pending.length) return;
  const pr = await github.knowledgePr(project, items);
  await db.query(
    "UPDATE project_knowledge SET status='in_pr',pr_number=$2,pr_url=$3 WHERE id=ANY($1)",
    [items.map((i) => i.id), pr.number, pr.html_url],
  );
  await db.audit(
    null,
    "knowledge",
    `專案記憶已整理成 PR：${project.name} ${pr.html_url}`,
  );
  await line.notify(
    null,
    "knowledge",
    `knowledge:${projectId}:${pending.map((i) => i.id).join(",")}`,
    `「${project.name}」有 ${pending.length} 條新的專案記憶，已加進 AGENTS.md 的 PR，合併後長期生效：${pr.html_url}`,
  );
}
