import { upstreamFailureText, type UpstreamFailure } from "./upstream-failure.js";

export const triageStages = {
  collect: "取得訊息", documents: "讀取文件", images: "準備圖片", retrieve: "取得判讀參考資料",
  budget: "檢查判讀預算", model: "呼叫模型", validate: "驗證模型回覆", write: "寫入判讀結果",
} as const;
export type TriageStage = keyof typeof triageStages;

export const triageReasons = {
  missing_sources: "模型漏判來源訊息",
  image_observations: "圖片觀察與實際提供的圖片不符",
  invalid_output: "模型回覆格式錯誤",
  invalid_reference: "模型引用了不適用的來源或項目",
  timeout: "判讀服務逾時",
  service_unavailable: "判讀服務暫時無法使用",
  image_count: "服務拒絕這次提供的圖片張數",
  image_size: "服務拒絕這次提供的圖片大小",
  image_file_size: "單張圖片超過讀取上限",
  image_format: "圖片格式或內容無法讀取",
  model_config: "判讀模型設定無法使用",
  model_rate_limit: "模型服務限制請求（429）",
  model_conflict: "模型服務回報請求衝突（409）",
  input_budget: "此批輸入超過單次預估預算",
  upstream_failure: "訂閱推論失敗",
  worker_exit: "判讀工作異常結束",
  worker_oom: "判讀容器因記憶體不足終止",
  runner_error: "執行器無法完成判讀",
  worker_image_missing: "找不到判讀工作映像",
  worker_image_invalid: "工作映像版本或標記不符",
  unknown: "未知原因",
} as const;
export type TriageCode = keyof typeof triageReasons;
const nextSteps: Record<TriageCode, string> = {
  missing_sources: "請查看漏判的來源類型與數量。手動重新辨識可能成功，也可能再次漏判。",
  image_observations: "請查看備妥的張數及觀察漏掉、多出、重複的筆數，將這些數字與批次編號提供給維護者。",
  invalid_output: "請查看批次的回覆格式與欄位錯誤，再將批次編號提供給維護者。",
  invalid_reference: "請將批次編號、發生時間與來源數量提供給維護者。",
  timeout: "請確認判讀服務已可正常回應，再重新辨識。",
  service_unavailable: "請在服務連線恢復後重新辨識。",
  image_count: "請維護者核對模型可接受的圖片張數與這一批的用量。",
  image_size: "請查看本批備妥圖片的總容量，將數字與批次編號提供給維護者。",
  image_file_size: "請查看已取得的來源圖檔張數與總容量，將批次編號提供給維護者。",
  image_format: "請將批次編號與發生時間提供給維護者，說明判讀停在圖片讀取階段。",
  model_rate_limit: "請確認模型服務的用量與請求限制，限制解除後再重新辨識。",
  model_conflict: "請維護者確認模型服務的請求衝突已解除，再重新辨識。",
  model_config: "請確認模型、登入或金鑰設定可用後，再重新辨識。",
  input_budget: "請在系統設定核對單次預算，並查看本批的訊息與圖片數量。",
  upstream_failure: "請查看批次的上游原因與狀態碼，將批次編號提供給維護者。",
  worker_exit: "請將批次編號與工作結束碼提供給維護者。",
  worker_oom: "請維護者檢查容器記憶體限制與主機可用記憶體，再重新辨識。",
  runner_error: "請將批次編號與執行器狀態碼提供給維護者。",
  worker_image_missing: "請維護者重建判讀工作映像，再重新辨識。",
  worker_image_invalid: "請維護者以目前版本重建工作映像，再重新辨識。",
  unknown: "請將批次編號及發生時間交給維護者查核。",
};
const usageSteps: Partial<Record<UpstreamFailure["kind"], string>> = {
  quota: "請在系統頁查看訂閱額度，額度恢復後再手動重新辨識。",
  quota_unavailable: "請先在系統頁確認能讀取訂閱額度，且額度可用後再手動重新辨識。",
  usage_limit: "請將批次編號提供給維護者，核對本次工作用量上限。",
  request_limit: "請將批次編號提供給維護者，核對請求的大小與輸入用量。",
  response_limit: "請將批次編號提供給維護者，核對訂閱代理的回應大小上限。",
  frame_limit: "請將批次編號提供給維護者，核對回應串流的單一事件大小上限。",
  output_limit: "請將批次編號提供給維護者，核對本次工作的輸出用量上限。",
  tool_limit: "請將批次編號提供給維護者，核對工具宣告數量上限。",
};
export function triageNextStep(d: { code: TriageCode } & TriageEvidence) {
  if (d.code === "upstream_failure") {
    const usage = d.upstreamKind && usageSteps[d.upstreamKind];
    if (usage) return usage;
    if (d.upstreamStatus === undefined) return "請查看批次的上游原因，將批次編號提供給維護者。";
  }
  return nextSteps[d.code];
}
export type SourceCounts = Record<"text" | "image" | "document" | "other", number>;
export const connectionCodes = ["TIMEOUT", "ETIMEDOUT", "UND_ERR_HEADERS_TIMEOUT", "ECONNRESET", "ECONNREFUSED", "EPIPE", "EAI_AGAIN", "ENOTFOUND", "ENOENT"] as const;
export const parseConnectionCode = (value: unknown) => connectionCodes.find(code => code === value);
export const outputProblems = { empty: "模型回覆空白", envelope: "執行器回覆的外層格式錯誤", json: "無法解析模型回覆的 JSON", fields: "模型回覆的欄位不符" } as const;
export const schemaCodes = {
  invalid_type: "型別不符", too_big: "超過上限", too_small: "低於下限", invalid_format: "格式不符",
  not_multiple_of: "數值不符", unrecognized_keys: "含未允許的欄位", invalid_union: "資料結構不符",
  invalid_key: "索引不符", invalid_element: "項目不符", invalid_value: "值不符", custom: "未通過驗證",
} as const;
export type SchemaIssue = { field?: "decisions" | "imageObservations"; code: keyof typeof schemaCodes };
export interface TriageEvidence {
  observations?: { missing: number; extra: number; duplicate: number };
  outputProblem?: keyof typeof outputProblems;
  schemaIssues?: SchemaIssue[];
  decisionCount?: number;
  decisionLimit?: number;
  upstreamKind?: UpstreamFailure["kind"];
  upstreamStatus?: number;
  runnerStatus?: number;
  exitCode?: number;
  oomKilled?: boolean;
  connectionCode?: typeof connectionCodes[number];
}
export function triageReason(d: { code: TriageCode } & TriageEvidence) {
  const upstream = d.upstreamKind && upstreamFailureText({ kind: d.upstreamKind, status: d.upstreamStatus });
  const cancelled = d.upstreamKind === "phase_cancelled";
  const local = d.code === "worker_oom" || (cancelled && (d.code === "timeout" || d.code === "worker_exit"));
  const reason = local ? triageReasons[d.code] : upstream ?? triageReasons[d.code];
  return [d.outputProblem ? outputProblems[d.outputProblem] : reason,
    d.observations && `圖片觀察漏掉 ${d.observations.missing} 筆、多出 ${d.observations.extra} 筆、重複 ${d.observations.duplicate} 筆`,
    ...(d.schemaIssues ?? []).map(i => `${i.field === "decisions" ? "判讀決定" : i.field === "imageObservations" ? "圖片觀察" : "回覆"}：${schemaCodes[i.code]}`),
    d.decisionCount !== undefined && d.decisionLimit !== undefined && `共 ${d.decisionCount} 個決定，上限 ${d.decisionLimit} 個`,
    d.runnerStatus !== undefined && `執行器 HTTP ${d.runnerStatus}`,
    d.exitCode !== undefined && `工作結束碼 ${d.exitCode}`,
    d.oomKilled !== undefined && `記憶體不足終止：${d.oomKilled ? "是" : "否"}`,
    d.connectionCode && `連線代碼 ${d.connectionCode}`, local && upstream,
    cancelled && (d.code === "worker_exit" || d.code === "upstream_failure") && "連線取消前的失敗原因未確認"].filter(Boolean).join("，");
}
export interface TriageDiagnostic extends TriageEvidence {
  at: string;
  batchId: string;
  elapsedMs: number;
  stage: TriageStage;
  code: TriageCode;
  sources: SourceCounts;
  sourceImagesWithBytes: number;
  sourceImageBytes: number;
  suppliedImages: number;
  imageBytes: number;
  documentTexts: number;
  omittedByCount: number;
  omittedByBytes: number;
  retrievalOmittedByCount?: number;
  retrievalOmittedByBytes?: number;
  retrievalOmittedBeforeLoad?: number;
  missing?: SourceCounts;
}
export const noTriageDiagnostic = "當時沒有保留原因";
export const legacyTriageStep = "請先核對服務狀態。服務可用時，管理者可手動重新辨識以取得本次診斷。";
