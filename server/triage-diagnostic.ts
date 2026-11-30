import OpenAI from "openai";
import type { SourceCounts, TriageEvidence, TriageCode, TriageDiagnostic, TriageStage } from "../shared/triage-diagnostic.js";
import { parseConnectionCode, triageReason, triageNextStep, triageReasons } from "../shared/triage-diagnostic.js";
import { parseUpstreamFailure, upstreamFailureCategory } from "../shared/upstream-failure.js";
import { RunnerConnectionError, RunnerResponseError } from "./observation.js";
import { AppError } from "./policy.js";
import { pendingTriageCount } from "./triage-window.js";
import type { Database } from "./db.js";
import type { Line } from "./line.js";

const stages = {
  worker_exit: "model", worker_oom: "model", runner_error: "model", upstream_failure: "model", worker_image_missing: "model", worker_image_invalid: "model",
  missing_sources: "validate", image_observations: "validate", invalid_output: "validate", invalid_reference: "validate",
  timeout: "model", service_unavailable: "model", image_count: "model", image_size: "model", image_file_size: "images", image_format: "images",
  model_config: "model", model_rate_limit: "model", model_conflict: "model", input_budget: "budget",
} as const satisfies Record<Exclude<TriageCode, "unknown">, TriageStage>;

export class TriageFailure extends AppError {
  constructor(readonly code: keyof typeof stages, status = 422, message: string = triageReasons[code], readonly missing?: SourceCounts, readonly evidence?: TriageEvidence) {
    super(status, message);
  }
  get stage() { return stages[this.code]; }
}

export function countSources(messages: readonly { type: string }[]): SourceCounts {
  const counts = { text: 0, image: 0, document: 0, other: 0 };
  for (const { type } of messages)
    counts[type === "text" || type === "image" || type === "document" ? type : "other"]++;
  return counts;
}

// 僅在執行器或模型請求的邊界解讀結構化錯誤，其他階段即使回覆相同狀態碼也不套用。
export function modelFailure(error: unknown, worker?: { exitCode: number; oomKilled?: unknown; timedOut: boolean }): unknown {
  const status = error instanceof OpenAI.APIError ? error.status : error instanceof AppError ? error.statusCode : undefined;
  if (error instanceof TriageFailure) return error;
  const runner = error instanceof RunnerResponseError ? error : undefined;
  if ((status === 409 || status === 429) && !runner?.runnerFailure) {
    if (error instanceof OpenAI.APIError)
      return new TriageFailure(status === 429 ? "model_rate_limit" : "model_conflict", status);
    return error;
  }
  const upstream = error && typeof error === "object" && "upstreamFailure" in error
    ? parseUpstreamFailure(error.upstreamFailure) : undefined;
  const connectionCode = error instanceof RunnerConnectionError ? parseConnectionCode(error.code) : runner?.connectionCode;
  const evidence: TriageEvidence = {
    ...(upstream && { upstreamKind: upstream.kind }), ...(upstream?.status !== undefined && { upstreamStatus: upstream.status }),
    ...(runner && Number.isInteger(runner.statusCode) && runner.statusCode >= 100 && runner.statusCode <= 599 && { runnerStatus: runner.statusCode }),
    ...(worker && Number.isInteger(worker.exitCode) && { exitCode: worker.exitCode }),
    ...(typeof worker?.oomKilled === "boolean" && { oomKilled: worker.oomKilled }),
    ...(connectionCode && { connectionCode }),
  };
  const fail = (code: keyof typeof stages, http = status ?? 422) => new TriageFailure(code, http, undefined, undefined, evidence);
  if (evidence.oomKilled) return fail("worker_oom");
  if (worker?.timedOut && (!upstream || upstream.kind === "phase_cancelled")) return fail("timeout", 408);
  if (upstream?.kind === "phase_cancelled" && evidence.exitCode !== undefined && evidence.exitCode !== 0) return fail("worker_exit");
  if (upstream) {
    if (upstream.kind === "phase_deadline") return fail("timeout", 408);
    if (upstreamFailureCategory(upstream) === "transient") return fail("service_unavailable", 503);
    if (["auth", "model_unavailable", "model_denied"].includes(upstream.kind)) return fail("model_config", 403);
    return fail("upstream_failure");
  }
  if (connectionCode) return ["TIMEOUT", "ETIMEDOUT", "UND_ERR_HEADERS_TIMEOUT"].includes(connectionCode)
    ? fail("timeout", 408) : fail("service_unavailable", 503);
  if (evidence.exitCode !== undefined) return fail("worker_exit");
  if (runner?.runnerFailure === "worker_image_missing" || runner?.runnerFailure === "worker_image_invalid") return fail(runner.runnerFailure);
  if (error instanceof OpenAI.APIError) {
    if (error.code === "image_too_large") return new TriageFailure("image_size", status);
    if (error.code === "too_many_images") return new TriageFailure("image_count", status);
  }
  if (status === 408 || status === 504 || error instanceof OpenAI.APIConnectionTimeoutError ||
      (error instanceof DOMException && error.name === "TimeoutError")) return fail("timeout", status ?? 408);
  if ((status !== undefined && status >= 500 && status < 600) || error instanceof OpenAI.APIConnectionError)
    return fail("service_unavailable", status ?? 503);
  if (status === 401 || status === 403) return fail("model_config", status);
  if (runner) return fail("runner_error");
  return worker ? new Error("Codex 需求辨識失敗") : error;
}

export async function recordTriageFailure(db: Database, line: Line, groupId: string, d: TriageDiagnostic) {
  const increment = `UPDATE groups g SET triage_failures=triage_failures+1,triage_error='需求辨識失敗',
    triage_retry_at=now()+interval '60 seconds'`;
  const eligible = `WHERE id=$1 AND enabled AND triage_failures<3 RETURNING name,triage_failures,${pendingTriageCount} AS pending`;
  const row = await db.transaction(async client => {
    type Updated = { name: string; triage_failures: number; pending: number };
    await client.query("SAVEPOINT diagnostic");
    try {
      return (await client.query<Updated>(`${increment},
        triage_recent=jsonb_build_array($2::jsonb)||(triage_recent-2),
        triage_last_stop=CASE WHEN triage_failures=2 THEN $2::jsonb ELSE triage_last_stop END
        ${eligible}`, [groupId, JSON.stringify(d)])).rows[0];
    } catch {
      // 同一交易回到更新前；斷線時無法回到保存點，不會在另一條連線重複計數。
      await client.query("ROLLBACK TO SAVEPOINT diagnostic");
      return (await client.query<Updated>(`${increment} ${eligible}`, [groupId])).rows[0];
    }
  });
  if (row?.triage_failures === 3)
    await line.notify(null, "triage", `triage:${groupId}:${d.batchId}`,
      `群組「${row.name}」已停止判讀。原因：${triageReason(d)}。仍有 ${row.pending} 則訊息等待。${triageNextStep(d)} 批次編號：${d.batchId}`);
}
