import { describe, expect, it } from "vitest";
import { pickRoots } from "../server/pick-lists.js";
import type { Message, TriageDecision } from "../shared/types.js";

const messages = [
  { id: "meeting", type: "text" },
  { id: "reply-a", type: "text", quoted_id: "meeting" },
  { id: "reply-b", type: "text", quoted_id: "meeting" },
  { id: "other", type: "text" },
  { id: "history", type: "text", contextOnly: true },
] as Message[];

const change = (i: number, ...sourceIds: string[]): TriageDecision => ({
  kind: "request",
  title: `調整範例欄位 ${i}`,
  summary: `更新範例欄位 ${i}。`,
  sourceIds,
  projectId: null,
  acceptance: [],
  risks: [],
  missing: [],
  relatedTaskId: null,
  suggestions: [],
});

describe("從同一則根訊息收成待挑選清單", () => {
  it("六項修改共用一個根訊息", () => {
    const items = Array.from({ length: 6 }, (_, i) => change(i, "meeting"));
    const result = pickRoots("auto", messages, items);
    expect([...result.keys()]).toEqual(items);
    expect(new Set(result.values())).toEqual(new Set(["meeting"]));
  });

  it("同一段回覆可以共用根訊息，獨立的需求仍照原流程", () => {
    const list = [
      change(1, "meeting"),
      change(2, "reply-a"),
      change(3, "reply-b"),
    ];
    const result = pickRoots("auto", messages, [...list, change(4, "other")]);
    expect([...result.keys()]).toEqual(list);
    expect(new Set(result.values())).toEqual(new Set(["meeting"]));
  });

  it.each([1, 2])("只有 %i 項修改時照舊", (count) => {
    const items = Array.from({ length: count }, (_, i) => change(i, "meeting"));
    expect(pickRoots("auto", messages, items).size).toBe(0);
  });

  it("無正文、擷取失敗的文件、圖片及只供參考的舊文件不會自行成為清單", () => {
    for (const source of [
      { type: "document", text: null },
      { type: "document", text: "錯誤說明", document_error: "文件無法讀取" },
      { type: "image", text: "範例圖片", image: Buffer.from("example") },
      { type: "document", text: "先前規格", contextOnly: true },
    ]) {
      const doc = { ...messages[0], ...source };
      expect(pickRoots("auto", [doc], [1, 2, 3].map((i) => change(i, doc.id))).size).toBe(0);
    }
  });

  it("說明文字同時提到兩份文件時，只引用說明的項目不歸入任一份文件", () => {
    const docs = ["a", "b"].map((id) => ({ ...messages[0], id, type: "document", text: "範例規格" }));
    const items = docs.flatMap(({ id }) => [
      change(1, id), change(2, id), change(3, "meeting", id),
    ]);
    const note = change(4, "meeting");
    const roots = pickRoots("auto", [...messages, ...docs], [...items, note]);
    expect([...roots.values()]).toEqual(["a", "a", "a", "b", "b", "b"]);
    expect(roots.has(note)).toBe(false);
  });

  it("兩份規格各自回覆同一則文字時，保留各自的文件來源", () => {
    const docs = ["a", "b"].map((id) => ({
      ...messages[0], id, type: "document", text: "範例規格", quoted_id: "meeting",
    }));
    const items = docs.flatMap(({ id }) => [1, 2, 3].map((i) => change(i, id)));
    expect([...pickRoots("auto", [...messages, ...docs], items).values()])
      .toEqual(["a", "a", "a", "b", "b", "b"]);
  });

  it("查詢、補充、重複結果、歷史來源與指令模式都不補足門檻", () => {
    const first = change(1, "meeting");
    const second = change(2, "meeting");
    expect(
      pickRoots("auto", messages, [
        first,
        second,
        { ...first },
        { ...change(3, "meeting"), taskType: "query" },
        { ...change(4, "meeting"), relatedListItemId: "existing-item" },
        { ...change(5, "meeting"), relatedTaskId: "existing-task" },
        ...[1, 2, 3].map((i) => change(i, "history")),
      ]).size,
    ).toBe(0);
    expect(
      pickRoots("command", messages, [first, second, change(3, "meeting")])
        .size,
    ).toBe(0);
  });
});
