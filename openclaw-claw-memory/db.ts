import { connect } from "@tidbcloud/serverless";
import type { Connection } from "@tidbcloud/serverless";
import type { PluginConfig } from "./types.js";

export type { Connection };

let _connection: Connection | null = null;

export function getConnection(cfg: PluginConfig): Connection {
  if (!_connection) {
    _connection = connect({
      host: cfg.host,
      username: cfg.username,
      password: cfg.password,
      database: cfg.database,
    });
  }
  return _connection;
}

export async function query<T = Record<string, unknown>>(
  conn: Connection,
  sql: string,
  params?: unknown[]
): Promise<T[]> {
  const result = await conn.execute(sql, params);
  return (result as unknown as T[]) ?? [];
}

export async function execute(
  conn: Connection,
  sql: string,
  params?: unknown[]
): Promise<void> {
  await conn.execute(sql, params);
}

export async function initSchema(conn: Connection, dims = 1536): Promise<void> {
  await conn.execute(`
    CREATE TABLE IF NOT EXISTS memories (
      id          VARCHAR(36)     PRIMARY KEY,
      space_token VARCHAR(64)     NOT NULL,
      key_name    VARCHAR(255),
      content     TEXT            NOT NULL,
      source      VARCHAR(100),
      tags        JSON,
      metadata    JSON,
      embedding   VECTOR(${dims}) NULL,
      created_at  TIMESTAMP       DEFAULT CURRENT_TIMESTAMP,
      updated_at  TIMESTAMP       DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_space_token (space_token),
      INDEX idx_source      (space_token, source),
      INDEX idx_key         (space_token, key_name)
    )
  `);

  // VECTOR INDEX requires TiFlash and may already exist on re-init.
  // Silent failure preserves keyword-only search as a working fallback.
  try {
    await conn.execute(`
      ALTER TABLE memories
        ADD VECTOR INDEX idx_cosine ((VEC_COSINE_DISTANCE(embedding)))
    `);
  } catch {
    // already exists or TiFlash unavailable
  }
}
