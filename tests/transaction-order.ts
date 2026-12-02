import { expect, vi } from "vitest";
import { db } from "./helpers.js";

/** 經真正的入口提交交易，記錄語句順序；不記錄參數與查詢結果。 */
export async function withTransactionOrder<T>(
  run: () => PromiseLike<T>,
  ...steps: RegExp[]
) {
  const transactions: string[][] = [];
  const transaction = db.transaction.bind(db);
  const spy = vi.spyOn(db, "transaction").mockImplementation((work) =>
    transaction(async (client) => {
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
    }),
  );
  try {
    const result = await run();
    const matched = transactions.some((statements) => {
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
  const held =
    await db.query(`SELECT DISTINCT l.relation::regclass AS relation,l.mode
    FROM pg_stat_activity a JOIN pg_locks l USING(pid)
    WHERE a.datname=current_database() AND a.application_name<>'FixtureGroupGate329' AND a.state='idle in transaction' AND l.granted
      AND l.locktype='relation' AND l.mode<>'AccessShareLock'`);
  expect(held).toEqual([]);
}

/** 確認測試的單一停點已有等待者，只讀取測試資料庫的鎖與語句。 */
export async function waitForBlockedStatement(owner: number, expected: RegExp) {
  return vi.waitFor(
    async () => {
      const waiting = await db.query<{ query: string }>(
        `SELECT a.query FROM pg_stat_activity a
      JOIN pg_locks l ON l.pid=a.pid AND NOT l.granted
      WHERE a.datname=current_database() AND $1=ANY(pg_blocking_pids(a.pid))`,
        [owner],
      );
      expect(waiting.some((row) => expected.test(row.query))).toBe(true);
    },
    { timeout: 5000 },
  );
}

export const groupsBeforeProject = [
  /FROM groups g .*ORDER BY g.id FOR NO KEY UPDATE OF g/i,
  /FROM projects WHERE id=\$1 FOR UPDATE/i,
];

/** 所有交易都抵達停點後才放行。探查失敗時保留當下各連線的鎖，仍讓另一筆進入。 */
export function queuedAt(
  sql: string,
  key: string | null,
  first: () => PromiseLike<unknown>,
  second: () => PromiseLike<unknown>,
  probe?: () => Promise<unknown>,
) {
  return queuedOperations(sql, key, [first, second], probe);
}

export async function queuedOperations(
  sql: string,
  key: string | null,
  operations: readonly (() => PromiseLike<unknown>)[],
  probe?: () => Promise<unknown>,
  stopOnProbeFailure = false,
) {
  const gate = await db.pool.connect();
  const pending: Promise<unknown>[] = [];
  const conflicts: unknown[] = [];
  try {
    await gate.query("BEGIN");
    await gate.query("SET LOCAL application_name='FixtureGroupGate329'");
    const {
      rows: [owner],
    } = await gate.query("SELECT pg_backend_pid() AS pid");
    await gate.query(sql, key === null ? [] : [key]);
    for (const work of operations) {
      pending.push(Promise.resolve(work()));
      void pending.at(-1)!.catch(() => {});
      const locks = await vi.waitFor(
        async () => {
          const rows = await db.query<{ pid: number; waiting: string[] }>(
            `
          WITH RECURSIVE waiting(pid) AS (
            VALUES ($1::int) UNION SELECT a.pid FROM pg_stat_activity a
            JOIN waiting w ON w.pid=ANY(pg_blocking_pids(a.pid)) WHERE a.datname=current_database()
          ) SELECT w.pid,pg_blocking_pids(w.pid) AS blockers,
              array_agg(concat_ws(' ',l.locktype,l.relation::regclass,l.mode,l.transactionid) ORDER BY l.locktype,l.relation,l.mode)
                FILTER (WHERE l.granted) AS held,
              coalesce(array_agg(concat_ws(' ',l.locktype,l.relation::regclass,l.mode,l.transactionid))
                FILTER (WHERE NOT l.granted),'{}') AS waiting
            FROM waiting w JOIN pg_locks l USING(pid) GROUP BY w.pid ORDER BY w.pid`,
            [owner.pid],
          );
          expect(rows.filter((row) => row.waiting.length)).toHaveLength(
            pending.length,
          );
          return rows;
        },
        { timeout: 5000 },
      );
      try {
        await probe?.();
      } catch (error) {
        if (stopOnProbeFailure) throw error;
        conflicts.push({
          operation: pending.length,
          error: String(error),
          locks,
        });
      }
    }
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
    await Promise.allSettled(pending);
  }
  expect(conflicts).toEqual([]);
  return Promise.all(pending);
}

export const groupGate =
  "SELECT pg_backend_pid() AS pid FROM groups WHERE id=$1 FOR UPDATE";

/** 記錄交易丟出的資料庫錯誤代碼，HTTP 回應換成一般錯誤時也看得到死結。 */
export function databaseErrors() {
  const codes: string[] = [];
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, "transaction").mockImplementation(async (work) => {
    try {
      return await transaction(work);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code) codes.push(code);
      throw error;
    }
  });
  return codes;
}
