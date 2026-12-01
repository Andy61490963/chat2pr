import pg from "pg";
import { readFile } from "node:fs/promises";
import type { Settings } from "../shared/types.js";
import { containsCredential } from "../shared/credentials.js";
import { linePrivateDefaults } from "../shared/line-private.js";
export type DbClient = Pick<pg.PoolClient, "query">;
export class Database {
  pool: pg.Pool;
  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url, max: 12 });
  }
  async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    return (await this.pool.query(sql, params)).rows as T[];
  }
  async one<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T> {
    const rows = await this.query<T>(sql, params);
    return rows[0];
  }
  async transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const result = await fn(c);
      await c.query("COMMIT");
      return result;
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
  }
  async migrate() {
    await this.pool.query(
      await readFile(new URL("./schema.sql", import.meta.url), "utf8"),
    );
  }
  async settings(): Promise<Settings> {
    return (await this.settingsSnapshot()).value;
  }
  async settingsSnapshot() {
    const { value: stored, revision } = await this.one<{
      value: Settings;
      revision: string;
    }>("SELECT value,revision FROM settings WHERE id=1");
    return {
      revision,
      value: {
        ...stored,
        // 舊版誤存的憑證不能成為看板欄位、判讀或執行送出的模型名稱。
        codex_model:
          stored.codex_model && containsCredential(stored.codex_model)
            ? null
            : stored.codex_model,
        triage_paused: stored.triage_paused ?? false,
        auto_memory: stored.auto_memory ?? true,
        code_downloads: stored.code_downloads ?? true,
        group_replies: stored.group_replies ?? true,
        admin_notify_platform: stored.admin_notify_platform ?? "line",
        line_private_mode:
          stored.line_private_mode ?? linePrivateDefaults.line_private_mode,
        line_group_reserve_percent:
          stored.line_group_reserve_percent ??
          linePrivateDefaults.line_group_reserve_percent,
        container_network: stored.container_network ?? "isolated",
        codex_reserve_percent: stored.codex_reserve_percent ?? 0,
      },
    };
  }
  async audit(
    taskId: string | null,
    kind: string,
    detail: string,
    client: DbClient = this.pool,
  ) {
    await client.query(
      "INSERT INTO audit(task_id,kind,detail) VALUES($1,$2,$3)",
      [taskId, kind, detail],
    );
  }
  close() {
    return this.pool.end();
  }
}

// audit.detail 在這兩種紀錄保存可查詢的補測識別碼；看板與任務歷程只傳回中文說明。
export const auditDisplayColumns = `a.id,a.task_id,a.kind,a.created_at,CASE a.kind
  WHEN 'candidate_replay' THEN '已登記同一候選與命令的單次補測'
  WHEN 'candidate_replay_not_started' THEN '期限不足，本次補測未派送'
  ELSE a.detail END AS detail`;
