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

export function unsupportedComparison(basis: unknown, conclusion: string | null | undefined, requirements: string[]) {
  if (basis === "individualCases" || requirements.some(text =>
    /(?:^|[，。；：\s])(?:必須|務必|須|需)(?:提供|附上|交付|產生)逐項(?:測試)?報告/u.test(text)))
    return "需求或審查結論需要逐項報告，但系統未取得可比對的逐項報告";
  if (basis === "commandPair" && !conclusion) return "兩次退出碼與候選差異不足以支持既有測試未退步的結論";
  if (basis !== undefined && basis !== "none" && basis !== "commandPair") return "審查使用了系統無法核對的測試依據";
  return null;
}
