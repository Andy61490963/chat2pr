import { createServer } from "node:http";
import { once } from "node:events";
import { createModelUpstreamHandler, inputFailure, type ModelStep } from "./model-upstream.js";
import { modelAccount, modelToken } from "./subscription.js";

export type ModelFault = (Extract<ModelStep, { kind: "error" | "disconnect" }> | { kind: "stall" }) & { maxRequests?: number; expect?: Pick<ModelStep, "prompt" | "reviewTests"> };

export async function startModelService(alwaysUnavailable: boolean) {
  let failure: string | undefined;
  const failed = new AbortController();
  const reject = (reason: string) => {
    failure ??= reason;
    failed.abort(failure);
  };
  let handler = createModelUpstreamHandler([], reject), requests = 0;
  let prefix = 0, hits = 0, exhausted = false, repeat: ModelFault | undefined;
  function verify() {
    if (failure) throw new Error(failure);
    if (prefix) throw new Error("模型劇本仍有 " + prefix + " 個未使用步驟");
    if (repeat && !hits) throw new Error("指定故障沒有收到請求");
  }
  const server = createServer(async (request, reply) => {
    if (request.method === "GET" && request.url === "/account") {
      const models = ["gpt-6.1-sol", "gpt-5.4-mini"].map((id, index) => ({ id, name: id, description: "驗收用模型", isDefault: index === 0, efforts: ["low", "medium", "high"], defaultEffort: "medium" }));
      reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ plan: "驗收", allowed: !exhausted, limits: [{ id: "驗收", name: "時段", reached: exhausted ? "時段" : null, windows: [{ usedPercent: exhausted ? 100 : 0, minutes: 300, resetsAt: null }] }], models, checkedAt: new Date().toISOString() }));
      return;
    }
    if (request.headers.authorization !== `Bearer ${modelToken}` || request.headers["chatgpt-account-id"] !== modelAccount) {
      request.resume(); reply.writeHead(401).end(); return;
    }
    let body: Buffer | undefined;
    if (request.method === "POST" && request.url === "/backend-api/codex/responses") {
      const parts: Buffer[] = [];
      let length = 0;
      let payload;
      try {
        for await (const part of request) {
          length += part.length;
          if (length > 1024 * 1024) { reply.writeHead(413).end(); return; }
          parts.push(part);
        }
        body = Buffer.concat(parts);
        payload = body.length ? JSON.parse(body.toString("utf8")) : {};
        const [probe] = Array.isArray(payload?.input) ? payload.input : [];
        if (!alwaysUnavailable && payload.instructions === "只輸出數字 1。" && payload.input?.length === 1 &&
            probe?.role === "user" && probe.content?.length === 1 && probe.content[0]?.type === "input_text" && probe.content[0].text === "1") {
          await createModelUpstreamHandler([{ kind: "text", text: "1" }])(request, reply);
          return;
        }
      } catch { reject("模型請求格式錯誤"); reply.writeHead(400).end(); return; }
      requests++;
      if (prefix > 0) prefix--;
      else if (repeat) {
        const reason = repeat.expect && inputFailure(repeat.expect, payload);
        if (reason) { reject("故障階段：" + reason); reply.writeHead(422).end(); return; }
        hits++;
        if (hits > (repeat.maxRequests ?? 1)) {
          reject("故障階段收到超出預期的模型請求");
          reply.writeHead(422).end();
          return;
        }
        if (repeat.kind === "stall") { request.resume(); return; }
        if (repeat.kind === "error" && repeat.status === 429) exhausted = true;
        createModelUpstreamHandler([repeat])(request, reply);
        return;
      }
    }
    if (alwaysUnavailable) { request.resume(); reply.writeHead(502).end(); return; }
    await handler(request, reply, body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("無法取得模型替身的專屬埠");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    script(steps: readonly ModelStep[], fault?: ModelFault) {
      verify();
      handler = createModelUpstreamHandler(steps, reject); prefix = steps.length; repeat = fault; hits = 0; exhausted = false;
    },
    verify, failed: failed.signal,
    faultHits: () => hits,
    requests: () => requests,
    close: () => new Promise<void>((done, fail) => { server.close(error => error ? fail(error) : done()); server.closeAllConnections(); }),
  };
}
