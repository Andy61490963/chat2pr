import { describe, expect, it } from "vitest";
import { pickGroups } from "../server/pick-lists.js";
import { attachedTo } from "../server/chat-document.js";
import { redact } from "../server/policy.js";
import type { Group, Message, TriageDecision } from "../shared/types.js";

function pickRoots(...args: Parameters<typeof pickGroups>) {
  return new Map([...pickGroups(...args)].map(([d, pick]) => [d, pick.root]));
}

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
      msgs: [
        text("p"),
        { ...text("a"), quoted_id: "b" },
        { ...text("b"), quoted_id: "a" },
        { ...doc("d", "p"), contextOnly: true },
        doc("e", "p"),
        { ...text("i"), type: "image", quoted_id: "a" },
      ],
      refs: [["a", "d"], ["i"], ["b"], ["e", "p"]],
      sizes: [4],
    },
    {
      msgs: [
        text("a"),
        text("b"),
        doc("d"),
        { ...text("history"), contextOnly: true },
      ],
      refs: [["a", "d", "history"], ["b", "history"], ["b"]],
      sizes: [3],
    },
    {
      msgs: [text("t"), doc("d")],
      refs: [["t"], ["t"], ["t"], ["t", "d"]],
      sizes: [4],
    },
    {
      msgs: [doc("a"), doc("b")],
      refs: [["a"], ["a"], ["a"], ["b"], ["b"], ["b"], ["b", "a"]],
      sizes: [7],
    },
    {
      msgs: [doc("a"), doc("b")],
      refs: [["a"], ["a"], ["a"], ["b"], ["b"], ["b"], ["b"]],
      sizes: [3, 4],
    },
    {
      msgs: [
        text("t"),
        { ...doc("a"), quoted_id: "t" },
        { ...doc("b"), quoted_id: "t" },
      ],
      refs: [["a"], ["a"], ["b"], ["b"]],
      sizes: [4],
    },
  ];
  for (const { msgs, refs, sizes } of cases) {
    let baseline: string[][] | undefined;
    for (let i = 0; i < 40; i++) {
      const labels = shuffle(msgs.map((_, j) => String(i * 100 + j)));
      const ids = new Map(msgs.map((m, j) => [m.id, labels[j]]));
      const renamed = shuffle(
        msgs.map((m) => ({
          ...m,
          id: ids.get(m.id)!,
          quoted_id: m.quoted_id ? ids.get(m.quoted_id)! : null,
          discord_message_id: m.discord_message_id
            ? ids.get(m.discord_message_id)!
            : null,
        })),
      );
      const items = shuffle(
        refs.map((sources, j) => {
          const mapped = shuffle(sources.map((id) => ids.get(id)!));
          return {
            ...change(j, ...mapped),
            contextSourceIds: mapped.filter(
              (id) => renamed.find((m) => m.id === id)?.contextOnly,
            ),
          };
        }),
      );
      const result = pickRoots("auto", renamed, items);
      const groups = [...new Set(result.values())]
        .map((root) =>
          items
            .filter((d) => result.get(d) === root)
            .map((d) => d.title)
            .sort(),
        )
        .sort((a, b) => a[0].localeCompare(b[0]));
      expect(groups.map((g) => g.length).sort()).toEqual(sizes);
      expect(groups).toEqual(baseline ?? groups);
      baseline = groups;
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

// 固定主分支 bd575b5 的判斷，讓後續修改也能重跑同一份差分基準。
function mainPickRoots(
  mode: Group["trigger_mode"],
  messages: Message[],
  decisions: TriageDecision[],
) {
  const joined = new Map<TriageDecision, string>();
  if (mode !== "auto") return joined;
  const roots = new Map(
    messages
      .filter((m) => !m.contextOnly && m.type === "text")
      .map((m) => [m.id, m]),
  );
  const buckets = new Map<string, Map<TriageDecision, string>>();
  for (const d of decisions) {
    if (
      !["request", "clarification"].includes(d.kind) ||
      d.taskType === "query" ||
      d.relatedTaskId ||
      d.relatedListItemId
    )
      continue;
    let root = d.sourceIds.find((id) => roots.has(id));
    // 同一段清單的分則訊息可用 LINE 回覆連回同一則根訊息。
    const visited = new Set<string>();
    while (root && !visited.has(root)) {
      visited.add(root);
      const parent = roots.get(root)?.quoted_id;
      if (!parent || !roots.has(parent) || visited.has(parent)) break;
      root = parent;
    }
    if (!root) continue;
    const items = buckets.get(root) ?? new Map<TriageDecision, string>();
    items.set(
      d,
      JSON.stringify([
        redact(d.title.trim()) || "待確認需求",
        redact(d.summary).trim(),
      ]),
    );
    buckets.set(root, items);
  }
  for (const [root, items] of buckets)
    if (new Set(items.values()).size >= 3)
      for (const decision of items.keys()) joined.set(decision, root);
  return joined;
}

// 用集合反覆擴張找出與可讀文件相關的項目，獨立於正式分組選出的成員和根。
function outsideDocumentRegion(messages: Message[], items: TriageDecision[]) {
  const fresh = new Set(
    messages.filter((m) => !m.contextOnly).map((m) => m.id),
  );
  const changes = items.filter(
    (d) =>
      (d.kind === "request" || d.kind === "clarification") &&
      d.taskType !== "query" &&
      !d.relatedTaskId &&
      !d.relatedListItemId &&
      d.sourceIds.some((id) => fresh.has(id)),
  );
  const cited = new Set(changes.flatMap((d) => d.sourceIds));
  const sources = messages.filter(
    (m) => cited.has(m.id) || (!m.contextOnly && m.type !== "document"),
  );
  const inside = new Set(
    sources
      .filter(
        (m) => m.type === "document" && m.text?.trim() && !m.document_error,
      )
      .map((m) => m.id),
  );
  if (!inside.size) return () => true;
  const links = changes.map((d) => d.sourceIds);
  for (const m of sources) {
    const parent =
      sources.find((row) => (row.discord_message_id ?? row.id) === m.quoted_id)
        ?.id ?? m.quoted_id;
    links.push([
      m.id,
      ...sources
        .filter(
          (row) =>
            (row.discord_message_id ?? row.id) ===
            (m.discord_message_id ?? m.id),
        )
        .map((row) => row.id),
    ]);
    if (parent && sources.some((row) => row.id === parent))
      links.push([m.id, parent]);
  }
  let before;
  do {
    before = inside.size;
    for (const link of links)
      if (link.some((id) => inside.has(id)))
        for (const id of link) inside.add(id);
  } while (inside.size !== before);
  return (d: TriageDecision) => !d.sourceIds.some((id) => inside.has(id));
}

it("兩萬組附件、圖片、引用鏈與循環均保留主分支收進清單的項目", () => {
  let seed = 301136;
  function random(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  }
  function sameRoots(
    actual: Map<TriageDecision, string>,
    expected: Map<TriageDecision, string>,
  ) {
    if (
      actual.size !== expected.size ||
      [...expected].some(([d, root]) => actual.get(d) !== root)
    )
      expect(actual).toEqual(expected);
  }
  const counts = {
    查詢: 0,
    關聯任務: 0,
    關聯清單: 0,
    釐清: 0,
    空正文文件: 0,
    混合清單: 0,
    文字: 0,
    圖片: 0,
    可讀文件: 0,
    失敗文件: 0,
    引用: 0,
    循環: 0,
    背景: 0,
    補附件: 0,
    無關文件: 0,
  };
  let mainLists = 0,
    newLists = 0,
    gained = 0;
  for (let i = 0; i < 20000; i++) {
    const msgs: Message[] = Array.from({ length: 7 }, (_, j) => ({
      ...text(String(j)),
      type: j === 0 ? "text" : ["text", "text", "image", "document"][random(4)],
      text: random(5) === 0 ? null : "範例正文",
      document_error: random(5) === 0 ? "讀取失敗" : null,
      contextOnly: j > 3 && random(3) === 0,
      quoted_id: random(3) === 0 ? String(random(7)) : null,
      discord_message_id: j > 1 && random(4) === 0 ? "1" : null,
    }));
    const fresh = msgs.filter((m) => !m.contextOnly);
    const items = Array.from({ length: 3 + random(10) }, (_, j) => {
      const ids = [fresh[random(fresh.length)].id];
      if (random(2)) ids.push(msgs[random(msgs.length)].id);
      const commands = fresh.filter((m) => ids.includes(m.id));
      const attached = msgs.filter((m) =>
        commands.some((c) => attachedTo(c, m)),
      );
      if (attached.some((m) => !ids.includes(m.id))) counts.補附件++;
      const decision = change(
        random(6) ? j : 0,
        ...new Set([...ids, ...attached.map((m) => m.id)]),
      );
      switch (random(12)) {
        case 0:
          decision.taskType = "query";
          break;
        case 1:
          decision.relatedTaskId = "範例任務";
          break;
        case 2:
          decision.relatedListItemId = "範例清單項目";
          break;
        case 3:
          decision.kind = "clarification";
          break;
      }
      return decision;
    });
    // 半數樣本加入互不相連的文件與文字討論，文字項目隨機選根或回覆。
    if (i % 2 === 0) {
      msgs.push(
        text("清單文字"),
        { ...text("文字回覆"), quoted_id: "清單文字" },
        doc("另一份文件"),
      );
      for (let j = 0; j < 3 + random(3); j++) {
        items.push(
          change(20 + j, random(2) ? "清單文字" : "文字回覆"),
          change(30 + j, "另一份文件"),
        );
      }
    }
    const main = mainPickRoots("auto", msgs, items);
    const current = pickRoots("auto", msgs, items);
    counts.查詢 += items.filter((d) => d.taskType === "query").length;
    counts.關聯任務 += items.filter((d) => d.relatedTaskId).length;
    counts.關聯清單 += items.filter((d) => d.relatedListItemId).length;
    counts.釐清 += items.filter((d) => d.kind === "clarification").length;
    for (const m of msgs) {
      if (m.type === "text") counts.文字++;
      if (m.type === "image") counts.圖片++;
      if (m.type === "document") {
        if (m.text === null) counts.空正文文件++;
        if (m.document_error || !m.text) counts.失敗文件++;
        else counts.可讀文件++;
      }
      if (m.contextOnly) counts.背景++;
      if (m.quoted_id) counts.引用++;
      const seen = new Set<string>();
      let next: string | null = m.id;
      while (next && !seen.has(next)) {
        seen.add(next);
        next = msgs.find((row) => row.id === next)?.quoted_id ?? null;
      }
      if (next) counts.循環++;
    }
    const roots = new Set(current.values());
    const hasRoot = (type: string) =>
      msgs.some((m) => m.type === type && roots.has(m.id));
    if (hasRoot("text") && hasRoot("document")) counts.混合清單++;
    const outside = outsideDocumentRegion(msgs, items);
    const textRoots = new Set(
      msgs.filter((m) => m.type === "text").map((m) => m.id),
    );
    sameRoots(
      new Map([...current].filter(([, root]) => textRoots.has(root))),
      new Map([...main].filter(([d]) => outside(d))),
    );
    mainLists += new Set(main.values()).size;
    newLists += new Set(current.values()).size;
    gained += current.size - main.size;
    for (const d of main.keys()) {
      if (!current.has(d))
        throw new Error(
          `第 ${i} 組漏收 ${d.title}：${JSON.stringify({ msgs, items })}`,
        );
    }
    const noise = { ...doc("無關文件", "1"), quoted_id: "0" };
    counts.無關文件++;
    sameRoots(pickRoots("auto", [...msgs, noise], items), current);
    const noDocs = msgs.filter((m) => m.type !== "document");
    const textItems = items.map((d) => ({
      ...d,
      sourceIds: d.sourceIds.filter((id) => noDocs.some((m) => m.id === id)),
    }));
    const expected = mainPickRoots("auto", noDocs, textItems);
    sameRoots(pickRoots("auto", noDocs, textItems), expected);
    sameRoots(pickRoots("auto", [...noDocs, noise], textItems), expected);
  }
  process.stderr.write(`差分類型：${JSON.stringify(counts)}\n`);
  for (const [kind, count] of Object.entries(counts))
    expect.soft(count, kind).toBeGreaterThan(0);
  expect(counts.混合清單).toBeGreaterThanOrEqual(8000);
  expect(mainLists).toBeGreaterThan(1000);
  expect(newLists).toBeGreaterThan(1000);
  expect(gained).toBeGreaterThan(1000);
  process.stderr.write(
    `兩萬組差分：主分支 ${mainLists} 張清單，新版 ${newLists} 張清單，多收 ${gained} 項需求。\n`,
  );
}, 120000);

it("文件區域旁的純文字項目仍由第一個有效文字來源決定", () => {
  const msgs = [text("a"), text("b"), doc("d")];
  for (const [first, second] of [
    ["a", "b"],
    ["b", "a"],
  ]) {
    const shared = change(3, first, second);
    const items = [
      change(1, "a"),
      change(2, "a"),
      shared,
      ...[4, 5, 6].map((i) => change(i, "d")),
    ];
    const main = mainPickRoots("auto", msgs, items);
    const current = pickRoots("auto", msgs, items);
    for (const item of items.slice(0, 3))
      expect(current.get(item)).toBe(main.get(item));
    expect(current.has(shared)).toBe(first === "a");
    expect(items.slice(3).every((d) => current.has(d))).toBe(true);
  }
});
