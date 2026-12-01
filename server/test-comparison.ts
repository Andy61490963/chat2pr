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
    if (entry?.path !== file.path || entry.before !== null || entry.after?.mode !== "100644" ||
        file.mode !== "100644" || file.content === null || /(?:^|\/)AGENTS\.md$/i.test(file.path)) return false;
    return /^(?:docs\/.+\.md|tests?\/.+Tests?\.cs)$/i.test(file.path);
  });
  return allowed ? "沒有觀察到既有測試由通過變成失敗" : null;
}

export function unsupportedComparison(basis: unknown, passed: boolean, request: unknown, findings: unknown[], acceptance: string[]) {
  if (basis === "individualCases") {
    if (passed || request !== "unavailable") return "系統未取得逐項報告，審查判決卻採用逐項測試結果";
    const criterion = findings[0];
    if (typeof criterion !== "string" || !criterion.trim() || !acceptance.includes(criterion))
      return "逐項測試判決沒有對應的驗收條件，請核對審查紀錄與核准內容";
    return `驗收條件「${criterion}」要求既有測試的逐項結果；系統未取得逐項報告`;
  }
  if (basis !== undefined && basis !== "none" && basis !== "commandPair") return "審查使用了系統無法核對的測試依據";
  return null;
}
