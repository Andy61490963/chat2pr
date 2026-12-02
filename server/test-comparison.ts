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

/** 通過審查後列在 PR 的系統觀測限制；只有系統比對有結論時，才能採用審查核對過的較強說法。 */
export function observationLimits(
  basis: "none" | "commandPair" | "selectionReviewed", conclusion: string | null, hasTests: boolean,
) {
  if (basis === "none") return [];
  return [
    basis === "selectionReviewed" && conclusion
      ? "已核對新增內容的測試選取與執行，沒有觀察到既有測試由通過變成失敗"
      : hasTests
        ? "候選命令成功；現有觀測不能證明既有測試未受影響"
        : "未取得完整測試命令比對，不能證明既有測試未受影響",
    "未取得逐項報告，略過項目是否相同仍待人工確認",
  ];
}
