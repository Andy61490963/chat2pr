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

/** 單一入口測試在外部替身內呼叫，只查專屬測試資料庫持有的寫入與列鎖。 */
export async function expectNoWriteTransaction() {
  const held = await db.query(`SELECT DISTINCT l.relation::regclass AS relation,l.mode
    FROM pg_stat_activity a JOIN pg_locks l USING(pid)
    WHERE a.datname=current_database() AND a.state='idle in transaction' AND l.granted
      AND l.locktype='relation' AND l.mode<>'AccessShareLock'`);
  expect(held).toEqual([]);
}

/** 確認測試的單一停點已有等待者，只讀取測試資料庫的鎖與語句。 */
export async function waitForBlockedStatement(owner: number, expected: RegExp) {
  return vi.waitFor(async () => {
    const waiting = await db.query<{ query: string }>(`SELECT a.query FROM pg_stat_activity a
      JOIN pg_locks l ON l.pid=a.pid AND NOT l.granted
      WHERE a.datname=current_database() AND $1=ANY(pg_blocking_pids(a.pid))`, [owner]);
    expect(waiting.some(row => expected.test(row.query))).toBe(true);
  }, { timeout: 5000 });
}

export const groupsBeforeProject = [
  /FROM groups g .*ORDER BY g.id FOR NO KEY UPDATE OF g/i,
  /FROM projects WHERE id=\$1 FOR UPDATE/i,
];
