import { expect, it } from "vitest";
import * as verdict from "../scripts/acceptance/flows/known-failures.js";

const signature = { number: 2, step: "等待合併", cause: "缺少合併通知", issue: 266 };
it("已知失敗只加標籤，單獨或混有其他失敗都回傳非零", () => {
  const failure = { step: signature.step, cause: signature.cause };
  expect(verdict.classifyFlowFailure(2, failure, [signature])).toBe(266);
  const known = verdict.flowVerdict(2, false, failure, [signature]);
  const unknown = verdict.flowVerdict(1, false, failure, [signature]);
  const passed = verdict.flowVerdict(1, true);
  expect(known).toEqual({ status: "failed", label: "已知失敗（#266）" });
  expect(unknown.label).toBe("失敗");
  for (const results of [[known], [known, unknown], [passed, known]]) expect(verdict.flowExitCode(results)).toBe(1);
  expect(verdict.flowExitCode([passed])).toBe(0);
});
it("群組用換行插入相同原因不能冒充已知故障", () => {
  const failure = { step: signature.step, cause: "其他失敗", messages: ["收到\n缺少合併通知"] };
  expect(verdict.classifyFlowFailure(2, failure, [signature])).toBeUndefined();
});
