import { formatBytes, type ExcludedSummary } from "../shared/build-output.js";
import type { InstallReport } from "../shared/install-plan.js";
import { z } from "zod";

/** 服務與工作程式共用的審查協定；判決格式或意義改變時，和 worker/review-prompt.mjs 一起改名。 */
export const reviewProtocol = "review-verdict-v2";

/** 與 worker/review-prompt.mjs 的 reviewSchema 相同。 */
export const reviewFormat = z.strictObject({
  passed: z.boolean(),
  blocker: z.enum(["none", "change", "evidence"]),
  evidenceBasis: z.enum(["none", "commandPair", "selectionReviewed", "individualCases"]),
  findings: z.array(z.string()),
  notes: z.array(z.string()),
});

// 組成給人閱讀的 PR 說明：先說做了什麼，再用一行交代測試結果，
// 完整測試輸出收進可展開區塊並略過編譯警告，避免警告洗版蓋掉重點。
const noise = /\bwarning\b|^\s+at\s|^npm (notice|warn)\b|^\s*$/i;
const keyLine =
  /(Passed!|Failed!|Total tests|Test Files|^\s*Tests\s+\d|\d+\s+(passed|failed)\b|built in|\berror\b|\bFAIL\b|^ok\b|^FAILED|Ran \d+ tests?|^OK\b)/i;

export function testHighlights(output: string) {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => !noise.test(l));
  return {
    headline: lines
      .filter((l) => keyLine.test(l))
      .slice(-4)
      .map((l) => l.trim()),
    tail: lines.slice(-40),
  };
}

// 截短給人看的文字時停在句尾或換行，並標示還有內容，避免斷在半句。
export function clip(text: string, max: number, more = "…") {
  const t = text.trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  const cut = Math.max(
    ...["。", "；", "\n", "！", "？", ". "].map((p) => head.lastIndexOf(p)),
  );
  return `${(cut > max * 0.5 ? head.slice(0, cut + 1) : head).trimEnd()}${more}`;
}

// 驗證失敗的簡短說明：有審查意見就列意見，否則列測試輸出的關鍵行。
export function failureSummary(findings: string[], testOutput: string) {
  if (findings.length) return findings.join("\n");
  const { headline, tail } = testHighlights(testOutput);
  return `測試未通過：${(headline.length ? headline : tail.slice(-5)).join("；")}`;
}

function verificationLine(o: {
  verification?: string;
  dataSource?: string;
  limitations?: string;
}) {
  // 與 shared/project-setup.ts 的 verificationLabel 同規則：部分驗證或只建置時也標出推測結構。
  const inferred =
    o.dataSource === "inferred"
      ? "；資料庫結構由 AI 推測，可能和真實資料庫不同"
      : "";
  if (o.verification === "build")
    return `建置：通過；未執行自動測試${inferred}`;
  if (o.verification === "partial")
    return `測試：部分通過；AI 依環境限制縮小了範圍，未涵蓋：${o.limitations?.trim().slice(0, 300) || "未說明"}${inferred}`;
  if (o.dataSource === "inferred")
    return "測試：通過；資料庫結構由 AI 從程式碼推測，可能和真實資料庫不同";
  if (o.dataSource === "snapshot") return "測試：通過；資料庫以結構快照模擬";
  return "測試：通過";
}

export function prReport(o: {
  codexSummary: string;
  testCommand: string;
  testOutput: string;
  verification?: "tests" | "partial" | "build" | "needs_input";
  dataSource?: "project" | "snapshot" | "inferred" | "none";
  limitations?: string;
  reviewNotes?: string[];
  systemNotes?: string[];
  /** 測試在容器內的 SQL Server 執行，LocalDB 連線由系統暫時導向。 */
  sqlServer?: boolean;
  excluded?: ExcludedSummary;
  /** 安裝前審查與專案衍生映像（裝了什麼、為什麼、誰放行）。 */
  systemInstall?: InstallReport | null;
}) {
  const summary =
    o.codexSummary.trim().slice(0, 4000) || "（Codex 未提供說明）";
  const lines = ["## 這次做了什麼", "", summary, "", "## 驗證", ""];
  if (o.testCommand.trim()) {
    const { headline, tail } = testHighlights(o.testOutput);
    lines.push(
      `- ${verificationLine(o)}（\`${o.testCommand.trim().slice(0, 200)}\`）${headline.length ? `\n  - ${headline.join("\n  - ")}` : ""}`,
      "- 獨立審查：通過",
    );
    if (o.sqlServer)
      lines.push(
        "- 測試環境：系統在測試容器內啟動 SQL Server，LocalDB 連線只在容器內暫時導向，未修改專案檔案",
      );
    if (tail.length)
      lines.push(
        "",
        "<details><summary>測試輸出節錄（已略過編譯警告）</summary>",
        "",
        "```text",
        tail.join("\n").replace(/```/g, ""),
        "```",
        "",
        "</details>",
      );
  } else
    lines.push(
      "- 測試：此專案未設定測試命令，未執行自動測試",
      "- 獨立審查：通過",
    );
  if (o.systemInstall) lines.push(...systemInstallLines(o.systemInstall));
  if (o.excluded?.files) lines.push("", ...excludedSection(o.excluded));
  const notes = (o.reviewNotes ?? [])
    .map((n) => n.trim())
    .filter(Boolean)
    .slice(0, 10);
  if (o.systemNotes?.length) lines.push("", "## 系統觀測限制", "", ...o.systemNotes.map(note=>`- ${note}`));
  if (notes.length)
    lines.push(
      "",
      "## 待人工確認",
      "",
      "審查員認為以下項目需要人、正式環境或真實資料才能確認，合併前請自行檢查：",
      "",
      ...notes.map((n) => `- [ ] ${clip(n.replace(/\s+/g, " "), 400)}`),
    );
  return lines.join("\n");
}

// 被拒絕的系統套件照常列出，審查者知道哪些工具沒有裝、為什麼。
function systemInstallLines(r: InstallReport) {
  const lines: string[] = [];
  const approved = r.review.decisions.filter((d) => d.approved);
  const rejected = r.review.decisions.filter((d) => !d.approved);
  if (r.image && approved.length)
    lines.push(
      `- 系統套件：${approved.map((d) => `${d.name}${d.version ? ` ${d.version}` : ""}（${clip(d.purpose, 80)}）`).join("、")}，由${r.review.reviewer}放行，${r.reused ? "重用" : "建立"}專案衍生映像`,
    );
  if (r.error) lines.push(`- 系統套件：${r.error}，本次未使用`);
  if (rejected.length)
    lines.push(
      `- 未安裝的系統套件：${rejected.map((d) => `${d.name}（${clip(d.reason, 120)}）`).join("、")}`,
    );
  return lines;
}

// 被排除的路徑一定列在 PR 說明，誤排除真正的修改時審查者看得到。
function excludedSection(e: ExcludedSummary) {
  // 路徑放在表格的程式碼格內：拿掉會破壞格式的反引號、直線與換行。
  const cell = (text: string) => text.replace(/[|`\r\n]/g, "_");
  const rest = e.totalGroups - e.groups.length;
  return [
    "## 收集時排除的建置產物",
    "",
    `這次新產生、版本控制原本沒有追蹤的 ${e.files} 個檔案（${formatBytes(e.bytes)}）看起來是建置產物，沒有放進這個 PR。若其中有真正的修改，請到看板專案頁進階設定的「收集時排除」移除對應規則後重試。`,
    "",
    "| 路徑 | 檔案數 | 大小 | 規則 |",
    "| --- | ---: | ---: | --- |",
    ...e.groups.map(
      (g) =>
        `| \`${cell(g.path)}\` | ${g.files} | ${formatBytes(g.bytes)} | \`${cell(g.rule)}\` |`,
    ),
    ...(rest > 0 ? ["", `另有 ${rest} 組未列出。`] : []),
  ];
}

// 只認完整的「沒有問題」結論；結論後面必須是標點、換行或結尾，
// 「沒有錯誤處理」「No issues handling」這類開頭相同的缺陷不算。
const noDefect =
  /^(?:經檢查)?(?:未|沒有|無)(?:發現|找到)?(?:任何)?(?:會?阻[擋礙](?:發布)?的?)?(?:缺陷|問題|錯誤)(?=$|[\n。．.，,；;！!（(])|^no (?:blocking )?(?:issues|defects|findings)(?:$|[.,;!]| (?:were )?(?:found|detected|identified)\b)/i;

export type ReviewVerdict =
  | { kind: "passed"; basis: "none" | "commandPair" | "selectionReviewed"; notes: string[] }
  | { kind: "change"; findings: string[] }
  | { kind: "evidence"; reasons: string[]; individualCases: boolean }
  | { kind: "invalid"; reasons: string[] };

/**
 * 解讀工作程式輸出的審查判決。兩個欄位都通過才可能發布；
 * 明確缺證以外，只要列出問題就全部交給修復，欄位矛盾也一樣。
 * 兩個欄位都通過，而且 findings 全是「沒有問題」的結論時才算通過，原文留給人確認。
 */
export function reviewVerdict(stdout: string, acceptance: string[]): ReviewVerdict {
  let decision: unknown;
  try {
    decision = JSON.parse(JSON.parse(stdout).final);
  } catch {
    return { kind: "invalid", reasons: ["審查輸出無效或不完整"] };
  }
  const parsed = reviewFormat.safeParse(decision);
  if (!parsed.success)
    return {
      kind: "invalid",
      reasons: ["審查結果格式不符：必要欄位、欄位型別或判決選項不符合規格"],
    };
  const { passed, blocker, evidenceBasis: basis } = parsed.data;
  const list = (values: string[]) => values.map((v) => v.trim()).filter(Boolean);
  const findings = list(parsed.data.findings);
  const notes = list(parsed.data.notes);
  const invalid = (reason: string): ReviewVerdict => ({
    kind: "invalid",
    reasons: [reason, ...findings, ...notes],
  });
  if (blocker !== "evidence") {
    const clear =
      passed && blocker === "none" && findings.every((f) => noDefect.test(f));
    if (findings.length && !clear) return { kind: "change", findings };
    if (!clear)
      return invalid(
        passed || blocker === "none"
          ? "審查結果與阻擋原因不一致"
          : "審查要求修改，卻沒有列出要修正的項目",
      );
    if (basis === "individualCases")
      return invalid("逐項報告的審查判決無效：系統未取得逐項報告");
    return { kind: "passed", basis, notes: [...notes, ...findings] };
  }
  if (passed) return invalid("審查結果與阻擋原因不一致");
  if (basis !== "individualCases")
    return { kind: "evidence", reasons: [...findings, ...notes], individualCases: false };
  const normalize = (value: string) => value.trim().replace(/\s+/g, " ");
  const criterion = acceptance.find(
    (value) =>
      normalize(value) &&
      findings.some((finding) => normalize(finding).includes(normalize(value))),
  );
  if (!criterion)
    return invalid("逐項測試判決沒有對應的驗收條件，請核對審查紀錄與核准內容");
  return {
    kind: "evidence",
    reasons: [
      `驗收條件「${criterion}」要求既有測試的逐項結果；系統未取得逐項報告`,
      ...findings,
      ...notes,
    ],
    individualCases: true,
  };
}
