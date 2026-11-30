import OpenAI from "openai";
import type { SourceCounts, TriageCode, TriageDiagnostic, TriageStage } from "../shared/triage-diagnostic.js";
import { triageNextStep, triageReasons } from "../shared/triage-diagnostic.js";
import { parseUpstreamFailure, upstreamFailureCategory } from "../shared/upstream-failure.js";
import { RunnerConnectionError } from "./observation.js";
import { AppError } from "./policy.js";
import { pendingTriageCount } from "./triage-window.js";
import type { Database } from "./db.js";
import type { Line } from "./line.js";

const stages = {
  missing_sources: "validate", image_observations: "validate", invalid_output: "validate", invalid_reference: "validate",
  timeout: "model", service_unavailable: "model", image_count: "model", image_size: "model", image_file_size: "images", image_format: "images",
  model_config: "model", model_rate_limit: "model", model_conflict: "model", input_budget: "budget",
} as const satisfies Record<Exclude<TriageCode, "unknown">, TriageStage>;

export class TriageFailure extends AppError {
  constructor(readonly code: keyof typeof stages, status = 422, message: string = triageReasons[code], readonly missing?: SourceCounts) {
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
export function modelFailure(error: unknown): unknown {
  const status = error instanceof OpenAI.APIError ? error.status : error instanceof AppError ? error.statusCode : undefined;
  if (error instanceof TriageFailure) return error;
  if (status === 409 || status === 429) {
    if (error instanceof OpenAI.APIError)
      return new TriageFailure(status === 429 ? "model_rate_limit" : "model_conflict", status);
    return error;
  }
  const upstream = error && typeof error === "object" && "upstreamFailure" in error
    ? parseUpstreamFailure(error.upstreamFailure) : undefined;
  if (upstream) {
    if (upstream.kind === "phase_deadline") return new TriageFailure("timeout", 408);
    if (upstreamFailureCategory(upstream) === "transient") return new TriageFailure("service_unavailable", 503);
    if (["auth", "model_unavailable", "model_denied"].includes(upstream.kind)) return new TriageFailure("model_config", 403);
    return error;
  }
  if (error instanceof RunnerConnectionError) {
    if (["TIMEOUT", "ETIMEDOUT", "UND_ERR_HEADERS_TIMEOUT"].includes(error.code)) return new TriageFailure("timeout", 408);
    if (["ECONNRESET", "ECONNREFUSED", "EPIPE", "EAI_AGAIN", "ENOTFOUND"].includes(error.code))
      return new TriageFailure("service_unavailable", 503);
  }
  if (error instanceof OpenAI.APIError) {
    if (error.code === "image_too_large") return new TriageFailure("image_size", status);
    if (error.code === "too_many_images") return new TriageFailure("image_count", status);
  }
  if (status === 408 || status === 504 || error instanceof OpenAI.APIConnectionTimeoutError ||
      (error instanceof DOMException && error.name === "TimeoutError")) return new TriageFailure("timeout", status ?? 408);
  if ((status !== undefined && status >= 500 && status < 600) || error instanceof OpenAI.APIConnectionError)
    return new TriageFailure("service_unavailable", status ?? 503);
  if (status === 401 || status === 403) return new TriageFailure("model_config", status);
  return error;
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
      `群組「${row.name}」已停止判讀。原因：${triageReasons[d.code]}。仍有 ${row.pending} 則訊息等待。${triageNextStep[d.code]} 批次編號：${d.batchId}`);
}
