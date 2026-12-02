import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { IncomingMessage, ServerResponse } from "node:http";

export type ModelStep = (
  | { kind: "text"; text: string }
  | { kind: "tool"; name: string; arguments: Record<string, unknown> }
  | { kind: "error"; status: 400 | 403 | 404 | 429 | 502; message?: string }
  | { kind: "disconnect" }) & { prompt?: readonly string[]; output?: readonly string[]; reviewTests?: readonly string[] };

export function inputFailure(step: Pick<ModelStep, "prompt" | "output" | "reviewTests">, payload: unknown, previousTool?: string) {
  const body = z.object({ input: z.array(z.looseObject({})) }).safeParse(payload);
  if (!body.success) return "模型請求缺少有效的輸入";
  const userText = body.data.input.filter(item => item.role === "user").flatMap(item => {
    if (typeof item.content === "string") return [item.content];
    return Array.isArray(item.content)
      ? item.content.filter(part => part?.type === "input_text" && typeof part.text === "string").map(part => part.text)
      : [];
  }).join("\n");
  const missing = step.prompt?.findIndex(fragment => !userText.includes(fragment)) ?? -1;
  if (missing >= 0) return "提示缺少第 " + (missing + 1) + " 項必要內容";
  if (step.reviewTests) {
    const marker = "實際測試結果：";
    const at = userText.lastIndexOf(marker);
    const report = at < 0 ? "" : userText.slice(at + marker.length);
    if (step.reviewTests.some(fragment => !report.includes(fragment))) return "審查提示缺少本次成功測試結果";
  }
  if (!step.output) return;
  const outputs = body.data.input.filter(item => item.type === "function_call_output" && previousTool && item.call_id === previousTool);
  const value = outputs[0]?.output;
  if (outputs.length !== 1 || typeof value !== "string") return "工具結果沒有對應的呼叫";
  if (value.match(/^Process exited with code (\d+)\s*$/m)?.[1] !== "0") return "工具結果缺少成功結束碼";
  const absent = step.output.findIndex(fragment => !value.includes(fragment));
  if (absent >= 0) return "工具結果缺少第 " + (absent + 1) + " 項必要內容";
}

export function createModelUpstreamHandler(
  steps: readonly ModelStep[],
  rejectStep: (reason: string) => void = () => {},
) {
  let position = 0;
  let previousTool: string | undefined;
  return async (request: IncomingMessage, reply: ServerResponse, body?: Buffer) => {
    if (request.url !== "/backend-api/codex/responses") {
      reply.writeHead(404).end();
      return;
    }
    if (request.method !== "POST") {
      reply.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    let step = steps[position];
    if (step && (step.prompt || step.output || step.reviewTests || "recentRejection" in step)) {
      let reason = "模型請求缺少有效的輸入";
      try {
        const parts: Buffer[] = [];
        let length = 0;
        for await (const part of body ? [body] : request) {
          length += part.length;
          if (length > 1024 * 1024) throw new Error();
          parts.push(Buffer.from(part));
        }
        const payload = JSON.parse(Buffer.concat(parts).toString("utf8"));
        const failure = inputFailure(step, payload, previousTool);
        if (failure) {
          reason = failure;
          throw new Error();
        }
        if ("recentRejection" in step) {
          const { resolveConversationStep } = await import("./conversations.js");
          step = resolveConversationStep(step, payload);
        }
      } catch {
        reason = "模型劇本第 " + (position + 1) + " 步：" + reason;
        rejectStep(reason);
        reply.writeHead(422).end(reason);
        return;
      }
    } else request.resume();
    if (!step) rejectStep("模型請求超出劇本");
    if (!step || step.kind === "error") {
      if (step) position++;
      reply
        .writeHead(step?.status ?? 500, { "content-type": "application/json" })
        .end(
          JSON.stringify({
            error: { message: step ? step.message ?? "模擬上游錯誤" : "驗收腳本已用盡" },
          }),
        );
      return;
    }
    position++;
    previousTool = step.kind === "tool" ? "call_" + randomUUID() : undefined;
    const id = "resp_" + position;
    const itemId = (step.kind === "tool" ? "fc_" : "msg_") + position;
    let sequence = 0;
    reply.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
    });
    const emit = (type: string, fields: Record<string, unknown>) =>
      reply.write(
        "data: " +
          JSON.stringify({ type, sequence_number: sequence++, ...fields }) +
          "\n\n",
      );
    emit("response.created", {
      response: { id, status: "in_progress", output: [] },
    });
    if (step.kind === "disconnect") {
      reply.end();
      return;
    }
    const item =
      step.kind === "tool"
        ? {
            id: itemId,
            type: "function_call",
            name: step.name,
            call_id: previousTool,
            arguments: JSON.stringify(step.arguments),
            status: "completed",
          }
        : {
            id: itemId,
            type: "message",
            role: "assistant",
            content: [
              { type: "output_text", text: step.text, annotations: [] },
            ],
            status: "completed",
          };
    emit("response.output_item.added", {
      output_index: 0,
      item: {
        ...item,
        status: "in_progress",
        ...(step.kind === "tool" ? { arguments: "" } : { content: [] }),
      },
    });
    const location = { item_id: itemId, output_index: 0 };
    if (step.kind === "text" && item.content) {
      const part = item.content[0];
      const slot = { ...location, content_index: 0 };
      emit("response.content_part.added", {
        ...slot,
        part: { ...part, text: "" },
      });
      emit("response.output_text.delta", { ...slot, delta: step.text });
      emit("response.output_text.done", { ...slot, text: step.text });
      emit("response.content_part.done", { ...slot, part });
    } else {
      emit("response.function_call_arguments.delta", {
        ...location,
        delta: item.arguments,
      });
      emit("response.function_call_arguments.done", {
        ...location,
        arguments: item.arguments,
      });
    }
    emit("response.output_item.done", { output_index: 0, item });
    emit("response.completed", {
      response: {
        id,
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    });
    reply.end();
  };
}
