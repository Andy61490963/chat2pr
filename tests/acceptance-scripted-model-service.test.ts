import { expect, it } from "vitest";
import { startModelService } from "../scripts/acceptance/flows/model-service.js";
import { modelAccount, modelToken } from "../scripts/acceptance/flows/subscription.js";

it("背景推論檢查不會吃掉下一個需求的判讀結果或觸發故障", async () => {
  const model = await startModelService(false);
  const send = (body: object) => fetch(model.origin + "/backend-api/codex/responses", { method: "POST", headers: { authorization: `Bearer ${modelToken}`, "chatgpt-account-id": modelAccount }, body: JSON.stringify(body) });
  try {
    model.script([{ kind: "text", text: "劇本專屬結果" }], { kind: "error", status: 502 });
    const probe = { instructions: "只輸出數字 1。", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "1" }] }] };
    expect(await (await send(probe)).text()).not.toContain("劇本專屬結果");
    expect(await (await send({})).text()).toContain("劇本專屬結果");
    expect((await send(probe)).status).toBe(200);
    expect(model.faultHits()).toBe(0);
    expect((await send({})).status).toBe(502);
  } finally { await model.close(); }
});

it("僅在合法模型請求抵達故障階段才耗盡額度，重新裝入劇本會恢復", async () => {
  const model = await startModelService(false);
  const headers = { authorization: `Bearer ${modelToken}`, "chatgpt-account-id": modelAccount };
  const request = (valid = true) => fetch(model.origin + "/backend-api/codex/responses", { method: "POST", headers: valid ? headers : {} });
  const allowed = async () => (await (await fetch(model.origin + "/account")).json()).allowed;
  try {
    model.script([{ kind: "text", text: "完成" }], { kind: "error", status: 429, maxRequests: 2 });
    expect((await request(false)).status).toBe(401);
    expect((await request()).status).toBe(200);
    expect(await allowed()).toBe(true);
    expect(model.faultHits()).toBe(0);
    expect((await request()).status).toBe(429);
    expect((await request()).status).toBe(429);
    expect(model.faultHits()).toBe(2);
    expect(await allowed()).toBe(false);
    model.script([]);
    expect(await allowed()).toBe(true);
    expect(model.faultHits()).toBe(0);
  } finally { await model.close(); }
});

it("無關的需求和錯誤工具結果都不能換得成功答案", async () => {
  const { lineQuerySteps } = await import("../scripts/acceptance/flows/basic.js");
  for (const wrong of ["提示", "工具"]) {
    const model = await startModelService(false);
    const steps = lineQuerySteps("fixture");
    const post = (input: unknown[]) => fetch(model.origin + "/backend-api/codex/responses", { method: "POST",
      headers: { authorization: "Bearer " + modelToken, "chatgpt-account-id": modelAccount }, body: JSON.stringify({ input }) });
    try {
      model.script([steps[wrong === "提示" ? 1 : 2]]);
      const res = await post(wrong === "提示" ? [{ role: "user", content: "無關問題" }] :
        [{ type: "function_call_output", call_id: "call_2", output: "tickets.mjs: No such file" }]);
      expect(res.status).toBe(422);
      expect(await res.text()).not.toContain("No such file");
    } finally { await model.close(); }
  }
});
it("更換或結束劇本會揭露未用步驟與額外請求", async () => {
  const model = await startModelService(false);
  try {
    model.script([{ kind: "text", text: "必要" }]);
    expect(() => model.script([])).toThrow("未使用");
  } finally { await model.close(); }
});

it("審查只接受對應呼叫產生的完整清單與修改內容，錯誤不會被後來的請求抹掉", async () => {
  const { discordChangeSteps } = await import("../scripts/acceptance/flows/basic.js");
  const schema = discordChangeSteps("票務");
  const review = schema[3], pass = schema[4];
  for (const damage of ["完整", "錯誤呼叫", "缺少差異", "執行失敗", "額外請求"]) {
    const model = await startModelService(false);
    const post = async (input: unknown[]) => fetch(model.origin + "/backend-api/codex/responses", {
      method: "POST", headers: { authorization: "Bearer " + modelToken, "chatgpt-account-id": modelAccount }, body: JSON.stringify({ input }),
    });
    try {
      model.script([review, pass]);
      const prompt = { role: "user", content: [{ type: "input_text", text: [...review.prompt!, "實際測試結果：", ...review.reviewTests!].join("\n") }] };
      const response = await post([prompt]);
      const call = /"call_id":"([^"]+)"/.exec(await response.text())?.[1];
      expect(call).toBeTruthy();
      const output = "Process exited with code " + (damage === "執行失敗" ? 1 : 0) + "\n" + (damage === "缺少差異" ? "找不到 manifest" : pass.output!.join("\n"));
      const result = await post([prompt, { type: "function_call_output", call_id: damage === "錯誤呼叫" ? "其他" : call, output }]);
      if (damage === "完整" || damage === "額外請求") {
        expect(result.status).toBe(200);
        model.verify();
        if (damage === "額外請求") { await post([prompt]); expect(() => model.verify()).toThrow("超出"); }
      } else {
        expect(result.status).toBe(422);
        expect(() => model.verify()).toThrow("工具結果");
      }
    } finally { await model.close(); }
  }
});

it("規格獨有條件只來自附件，開發與審查的模型都會拒絕遺失的條件", async () => {
  const { discordChangeSteps, specification } = await import("../scripts/acceptance/flows/basic.js");
  const [triage, code, , review] = discordChangeSteps("票務", true);
  expect(triage.kind === "text" && triage.text).not.toContain(specification.condition);
  for (const step of [code, review]) {
    const model = await startModelService(false);
    try {
      model.script([step]);
      const incomplete = step.prompt!.filter(x => x !== specification.condition).join("\n");
      const response = await fetch(model.origin + "/backend-api/codex/responses", { method: "POST",
        headers: { authorization: "Bearer " + modelToken, "chatgpt-account-id": modelAccount },
        body: JSON.stringify({ input: [{ role: "user", content: incomplete + "\n實際測試結果：" + (step.reviewTests ?? []).join("\n") }] }) });
      expect(response.status).toBe(422);
    } finally { await model.close(); }
  }
});
