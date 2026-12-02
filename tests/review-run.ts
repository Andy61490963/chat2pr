import { Budget } from "../server/budget.js";
import {
  Execution,
  HttpRunner,
  type CandidateFile,
  type PhaseResult,
  type Runner,
} from "../server/execution.js";
import { GitHub } from "../server/github.js";
import { Line } from "../server/line.js";
import type { Task } from "../shared/types.js";
import { confirmTask, db, fixture } from "./helpers.js";

/**
 * 用真正的執行服務與執行器用戶端跑完修改、測試與審查，只替換容器內的工作程式與 GitHub。
 * 這裡只用 main 也有的介面，才能拿同一份測試和 main 比較。
 */
export async function reviewRun(opts: {
  /** 第 n 次審查的判決。 */
  review: (nth: number) => unknown;
  /** 第 n 次審查送到執行器時先執行；丟出的錯誤就是這次連線的結果。 */
  atReview?: (nth: number) => Promise<void> | void;
  /** 改寫第 n 次審查時執行器的回應。 */
  reply?: (response: PhaseResult, nth: number) => PhaseResult;
  acceptance?: string[];
  resumable?: boolean;
}) {
  const projectId = await fixture();
  await db.query("UPDATE projects SET test_command='npm test'");
  await db.query(
    "UPDATE settings SET value=jsonb_set(value,'{ai_mode}','\"subscription\"')",
  );
  const task = await db.one<Task>(
    "INSERT INTO tasks(project_id,group_id,title,summary,acceptance,status,approved_version,dedupe_key,target_branch) VALUES($1,'group-a','調整示範庫存','扣帳後更新示範庫存',$2,'queued',1,'one','main') RETURNING *",
    [projectId, JSON.stringify(opts.acceptance ?? ["扣帳後庫存正確"])],
  );
  await confirmTask(task.id);
  const counts = { coded: 0, tested: 0, reviewed: 0, published: 0 };
  const feedback: string[] = [];
  const published: CandidateFile[][] = [];
  let workspace: CandidateFile[] = [];
  let report = "";
  let online = true;
  const github = new GitHub();
  github.base = async () => "1111111aaaaaaaaa";
  github.archive = async () => new Blob(["archive"]).stream();
  github.ensureIssue = async () => ({
    number: 1,
    url: "https://github.com/test/repo/issues/1",
  });
  github.findPr = async () => undefined!;
  github.publish = async (_project, _task, files, body, guard) => {
    await guard?.();
    counts.published++;
    published.push(files as CandidateFile[]);
    report = body;
    return {
      number: 2,
      html_url: "https://github.com/test/repo/pull/2",
    } as Awaited<ReturnType<GitHub["publish"]>>;
  };
  const runner: Runner = {
    async upload() {
      workspace = [];
    },
    ...(opts.resumable !== false && {
      async applyCandidate(
        _run: string,
        _image: string,
        files: CandidateFile[],
      ) {
        workspace = files;
      },
    }),
    account: async () => ({
      allowed: true,
      checkedAt: new Date().toISOString(),
    }),
    async call<T>(path: string, raw: unknown): Promise<T> {
      const ok: PhaseResult = { exitCode: 0, stdout: "", stderr: "" };
      if (!online) throw new Error("執行器連線失敗（ECONNREFUSED）");
      if (path !== "phase") return ok as T;
      const body = raw as {
        phase: string;
        job?: { feedback?: string; reviewProtocol?: string };
      };
      if (body.phase === "test") counts.tested++;
      if (body.phase === "code") {
        counts.coded++;
        feedback.push(body.job?.feedback ?? "");
        workspace = [
          {
            path: "src/stock.ts",
            content: Buffer.from(`第 ${counts.coded} 次修改`).toString(
              "base64",
            ),
            mode: "100644",
          },
        ];
      }
      if (body.phase === "collect")
        return { ...ok, stdout: JSON.stringify({ files: workspace }) } as T;
      if (body.phase !== "review") return ok as T;
      const nth = ++counts.reviewed;
      const response = {
        ...ok,
        stdout: JSON.stringify({
          final: JSON.stringify(opts.review(nth)),
          reviewProtocol: body.job?.reviewProtocol,
        }),
      };
      return new HttpRunner(
        () => "ExampleRunner",
        async () => {
          await opts.atReview?.(nth);
          return {
            status: 200,
            body: JSON.stringify(opts.reply?.(response, nth) ?? response),
          };
        },
      ).call<T>(path, raw);
    },
  };
  return {
    task,
    runner,
    counts,
    feedback,
    published,
    report: () => report,
    /** 改變工作副本裡的候選，模擬測試或審查動到檔案。 */
    changeCandidate: () => {
      workspace = workspace.map((file) => ({ ...file, content: "Yg==" }));
    },
    /** 執行器停止或恢復：停止時所有請求都連不上。 */
    online: (value: boolean) => {
      online = value;
    },
    /** 每次都建立新的執行服務，不沿用前一次留在記憶體的狀態。 */
    execute: () =>
      new Execution(db, github, new Line(db), new Budget(db), runner).execute(
        task.id,
      ),
    reload: () => db.one<Task>("SELECT * FROM tasks WHERE id=$1", [task.id]),
  };
}
