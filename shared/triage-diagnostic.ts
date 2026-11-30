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
  unknown: "未知原因",
} as const;
export type TriageCode = keyof typeof triageReasons;
export const triageNextStep: Record<TriageCode, string> = {
  missing_sources: "請將批次編號交給維護者檢查漏判的來源類型。",
  image_observations: "請將批次編號交給維護者核對圖片與觀察結果。",
  invalid_output: "請維護者確認模型能回傳規定格式後，再重新辨識。",
  invalid_reference: "請將批次編號交給維護者核對模型引用與來源範圍。",
  timeout: "請確認判讀服務已可正常回應，再重新辨識。",
  service_unavailable: "請在服務連線恢復後重新辨識。",
  image_count: "請維護者核對模型可接受的圖片張數與這一批的用量。",
  image_size: "請維護者檢查這一批的圖片容量與服務限制。",
  image_file_size: "請維護者核對來源圖檔大小與單檔限制。",
  image_format: "請維護者檢查本批圖片的格式與解碼支援。",
  model_rate_limit: "請確認模型服務的用量與請求限制，限制解除後再重新辨識。",
  model_conflict: "請維護者確認模型服務的請求衝突已解除，再重新辨識。",
  model_config: "請確認模型、登入或金鑰設定可用後，再重新辨識。",
  input_budget: "請核對單次預算與本批輸入用量，確認預算足夠後再重新辨識。",
  unknown: "請將批次編號及發生時間交給維護者查核。",
};
export type SourceCounts = Record<"text" | "image" | "document" | "other", number>;
export interface TriageDiagnostic {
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
  missing?: SourceCounts;
}
export const noTriageDiagnostic = "當時沒有保留原因";
export const legacyTriageStep = "請先核對服務狀態。服務可用時，管理者可手動重新辨識以取得本次診斷。";
