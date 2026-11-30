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

function permutations(seed: number) {
  return function shuffle<T>(items: T[]) {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
}

const doc = (id: string, parent?: string) =>
  ({
    id,
    type: "document",
    text: "範例規格",
    discord_message_id: parent,
  }) as Message;
const text = (id: string) => ({ id, type: "text" }) as Message;

it("固定種子打亂訊息、項目與引用，清單成員及獨立任務數一致", () => {
  const shuffle = permutations(301);
  const cases = [
    ...[2, 3].map((n) => ({
      msgs: [text("p"), doc("a", "p"), doc("b", "p")],
      refs: [
        ...Array<string[]>(n).fill(["p", "b"]),
        ...Array<string[]>(n).fill(["b"]),
      ],
      sizes: [2 * n],
    })),
    {
      msgs: [{ ...text("p"), type: "image" }, doc("a", "p"), doc("b", "p")],
      refs: [["a"], ["a"], ["b"], ["b"]],
      sizes: [4],
    },
    {
      msgs: [doc("a"), doc("b")],
      refs: [["a"], ["a"], ["b"], ["b"]],
      sizes: [],
    },
    {
      msgs: [doc("a"), doc("b")],
      refs: [["a"], ["a", "b"], ["b"], ["b"]],
      sizes: [4],
    },
    {
      msgs: [text("t"), doc("d")],
      refs: [["t"], ["t"], ["t"], ["t", "d"]],
      sizes: [4],
    },
    {
      msgs: [doc("a"), doc("b")],
      refs: [["a"], ["a"], ["a"], ["b"], ["b"], ["b"], ["b", "a"]],
      sizes: [3, 4],
    },
  ];
  for (const { msgs, refs, sizes } of cases) {
    let baseline: [string, string][] | undefined;
    for (let i = 0; i < 40; i++) {
      const items = shuffle(refs.map((ids, j) => change(j, ...shuffle(ids))));
      const result = pickRoots("auto", shuffle(msgs), items);
      const membership = [...result]
        .map(([d, root]): [string, string] => [d.title, root])
        .sort();
      const counts = [...new Set(result.values())]
        .map((root) => membership.filter(([, r]) => r === root).length)
        .sort();
      expect(counts).toEqual(sizes);
      expect(items.length - result.size).toBe(
        refs.length - sizes.reduce((sum, n) => sum + n, 0),
      );
      expect(membership).toEqual(baseline ?? membership);
      baseline = membership;
    }
  }
});

it("純文字依主分支的第一個新文字引用與回覆鏈分組，每輪都形成三張清單", () => {
  const shuffle = permutations(136);
  for (let i = 0; i < 32; i++) {
    const msgs = shuffle(
      ["a", "b", "c"].flatMap((id) => [
        text(id),
        { ...text(id + "回覆"), quoted_id: id },
      ]),
    );
    const items = shuffle([
      ...msgs.flatMap((m, j) => [
        change(10 * j, m.id),
        change(10 * j + 1, m.id),
      ]),
      ...Array.from({ length: 8 }, (_, j) =>
        change(100 + j, ...shuffle(msgs.map((m) => m.id))),
      ),
      change(200, "背景"),
    ]);
    const result = pickRoots("auto", msgs, items);
    expect(new Set(result.values()).size).toBe(3);
    for (const item of items) {
      const first = msgs.find((m) => m.id === item.sourceIds[0]);
      expect(result.get(item)).toBe(first?.quoted_id ?? first?.id);
    }
  }
});
