import { expect, vi } from "vitest";
import { db } from "./helpers.js";

/** 經真正的入口提交交易，記錄語句順序；不記錄參數與查詢結果。 */
export async function withTransactionOrder<T>(run: () => PromiseLike<T>, ...steps: RegExp[]) {
  const transactions: string[][] = [];
  const transaction = db.transaction.bind(db);
  const spy = vi.spyOn(db, "transaction").mockImplementation(work => transaction(async client => {
    const statements: string[] = [];
    transactions.push(statements);
    const traced = new Proxy(client, {
      get(target, property) {
        if (property !== "query") return Reflect.get(target, property);
        return (sql: string, params?: unknown[]) => {
          statements.push(sql.replace(/\s+/g, " ").trim());
          return target.query(sql, params);
        };
      },
    });
    return work(traced);
  }));
  try {
    const result = await run();
    const matched = transactions.some(statements => {
      let next = 0;
      for (const sql of statements) if (steps[next]?.test(sql)) next++;
      return next === steps.length;
    });
    expect(matched, `交易內應依序取得 ${steps.join("、")}`).toBe(true);
    return result;
  } finally {
    spy.mockRestore();
  }
}

export const groupsBeforeProject = [
  /FROM groups g .*ORDER BY g.id FOR NO KEY UPDATE OF g/i,
  /FROM projects WHERE id=\$1 FOR UPDATE/i,
];
