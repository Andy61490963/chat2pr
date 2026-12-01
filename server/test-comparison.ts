import type { ChangeEntry } from "../worker/trusted-changes.mjs";

export function comparisonConclusion(
  completeTests: boolean, baselineExit: number | null, candidateExit: number,
  baselineImage: string | null, candidateImage: string | undefined,
  files: {path: string; mode: string; content: string | null}[], manifest: ChangeEntry[] | undefined,
) {
  if (!completeTests || baselineExit !== 0 || candidateExit !== 0 || !baselineImage ||
      !/^sha256:[0-9a-f]{64}$/.test(baselineImage) || candidateImage !== baselineImage ||
      !Array.isArray(manifest) || manifest.length !== files.length || !files.length) return null;
  const allowed = files.every((file, index) => {
    const entry = manifest[index];
    return entry?.path === file.path && entry.before === null && entry.after?.mode === "100644" &&
      file.mode === "100644" && file.content !== null;
  });
  return allowed ? "兩邊完整命令成功，差異僅新增一般檔案" : null;
}

export function unsupportedComparison(basis: unknown, passed: boolean, request: unknown, findings: unknown[], acceptance: string[]) {
  if (basis === "individualCases") {
    if (passed || request !== "unavailable") return {invalid:true,detail:"逐項報告的審查判決無效：系統未取得逐項報告"};
    const normalize = (value:string) => value.trim().replace(/\s+/g," ");
    const criterion = acceptance.find(value=>normalize(value) && findings.some(finding=>typeof finding==="string" && normalize(finding).includes(normalize(value))));
    if (!criterion)
      return {invalid:true, detail:"逐項測試判決沒有對應的驗收條件，請核對審查紀錄與核准內容"};
    return {invalid:false, detail:`驗收條件「${criterion}」要求既有測試的逐項結果；系統未取得逐項報告`};
  }
  if (basis !== undefined && basis !== "none" && basis !== "commandPair" && basis !== "selectionReviewed") return {invalid:true, detail:"審查使用了系統無法核對的測試依據"};
  return null;
}
