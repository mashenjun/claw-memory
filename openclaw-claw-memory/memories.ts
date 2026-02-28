import type { Connection } from "./db.js";
import { query, execute } from "./db.js";
import type { Embedder } from "./embedder.js";
import { vecToString } from "./embedder.js";
import type {
  Memory,
  MemoryResult,
  CreateMemoryInput,
  UpdateMemoryInput,
  SearchInput,
  SearchResult,
} from "./types.js";

const MAX_CONTENT_LENGTH = 50_000;
const MAX_TAGS = 20;
const MAX_BULK_SIZE = 200;
const MAX_KEY_LENGTH = 255;
const MAX_SOURCE_LENGTH = 100;

function generateId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function formatMemory(row: Memory, score?: number): MemoryResult {
  return {
    id: row.id,
    key: row.key_name,
    content: row.content,
    source: row.source,
    tags: typeof row.tags === "string" ? JSON.parse(row.tags) : row.tags,
    metadata: typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(score !== undefined ? { score } : {}),
  };
}

export function validateCreateInput(
  input: unknown
): { valid: true; data: CreateMemoryInput } | { valid: false; error: string } {
  if (!input || typeof input !== "object") {
    return { valid: false, error: "input must be a JSON object" };
  }
  const b = input as Record<string, unknown>;

  if (typeof b.content !== "string" || !b.content.trim()) {
    return { valid: false, error: "content is required and must be a non-empty string" };
  }
  if (b.content.length > MAX_CONTENT_LENGTH) {
    return { valid: false, error: `content must be <= ${MAX_CONTENT_LENGTH} characters` };
  }
  if (b.key !== undefined && (typeof b.key !== "string" || b.key.length > MAX_KEY_LENGTH)) {
    return { valid: false, error: `key must be a string <= ${MAX_KEY_LENGTH} characters` };
  }
  if (b.source !== undefined && (typeof b.source !== "string" || b.source.length > MAX_SOURCE_LENGTH)) {
    return { valid: false, error: `source must be a string <= ${MAX_SOURCE_LENGTH} characters` };
  }
  if (b.tags !== undefined) {
    if (!Array.isArray(b.tags) || !b.tags.every((t: unknown) => typeof t === "string")) {
      return { valid: false, error: "tags must be an array of strings" };
    }
    if (b.tags.length > MAX_TAGS) {
      return { valid: false, error: `tags array must have <= ${MAX_TAGS} items` };
    }
  }
  if (b.metadata !== undefined && (typeof b.metadata !== "object" || b.metadata === null || Array.isArray(b.metadata))) {
    return { valid: false, error: "metadata must be a JSON object" };
  }

  return { valid: true, data: b as unknown as CreateMemoryInput };
}

export async function storeMemory(
  conn: Connection,
  spaceToken: string,
  input: CreateMemoryInput,
  embedder: Embedder | null
): Promise<MemoryResult> {
  const id = generateId();
  const embedding = embedder ? await embedder.embed(input.content) : null;

  await execute(
    conn,
    `INSERT INTO memories (id, space_token, key_name, content, source, tags, metadata, embedding)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      spaceToken,
      input.key ?? null,
      input.content,
      input.source ?? null,
      input.tags ? JSON.stringify(input.tags) : null,
      input.metadata ? JSON.stringify(input.metadata) : null,
      embedding ? vecToString(embedding) : null,
    ]
  );

  const rows = await query<Memory>(conn, "SELECT * FROM memories WHERE id = ?", [id]);
  return formatMemory(rows[0]);
}

export async function searchMemories(
  conn: Connection,
  spaceToken: string,
  input: SearchInput,
  embedder: Embedder | null
): Promise<SearchResult> {
  const limit = clamp(input.limit ?? 20, 1, 200);
  const offset = Math.max(input.offset ?? 0, 0);

  if (input.q && embedder) {
    return hybridSearch(conn, spaceToken, input.q, input, limit, offset, embedder);
  }

  return keywordSearch(conn, spaceToken, input, limit, offset);
}

async function keywordSearch(
  conn: Connection,
  spaceToken: string,
  input: SearchInput,
  limit: number,
  offset: number
): Promise<SearchResult> {
  const conditions: string[] = ["space_token = ?"];
  const values: unknown[] = [spaceToken];

  if (input.source) { conditions.push("source = ?"); values.push(input.source); }
  if (input.key)    { conditions.push("key_name = ?"); values.push(input.key); }

  if (input.tags) {
    for (const tag of input.tags.split(",").map((t) => t.trim()).filter(Boolean)) {
      conditions.push("JSON_CONTAINS(tags, ?)");
      values.push(JSON.stringify(tag));
    }
  }

  if (input.q) {
    conditions.push("content LIKE CONCAT('%', ?, '%')");
    values.push(input.q);
  }

  const where = conditions.join(" AND ");

  const countRows = await query<{ cnt: number }>(
    conn,
    `SELECT COUNT(*) as cnt FROM memories WHERE ${where}`,
    values
  );
  const total = Number(countRows[0]?.cnt ?? 0);

  const rows = await query<Memory>(
    conn,
    `SELECT * FROM memories WHERE ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
    [...values, limit, offset]
  );

  return { data: rows.map((r) => formatMemory(r)), total, limit, offset };
}

async function hybridSearch(
  conn: Connection,
  spaceToken: string,
  q: string,
  input: SearchInput,
  limit: number,
  offset: number,
  embedder: Embedder
): Promise<SearchResult> {
  const queryVec = await embedder.embed(q);
  const vecStr = vecToString(queryVec);

  const filterConditions: string[] = ["space_token = ?"];
  const filterValues: unknown[] = [spaceToken];

  if (input.source) { filterConditions.push("source = ?"); filterValues.push(input.source); }
  if (input.key)    { filterConditions.push("key_name = ?"); filterValues.push(input.key); }
  if (input.tags) {
    for (const tag of input.tags.split(",").map((t) => t.trim()).filter(Boolean)) {
      filterConditions.push("JSON_CONTAINS(tags, ?)");
      filterValues.push(JSON.stringify(tag));
    }
  }

  const filterWhere = filterConditions.join(" AND ");
  const fetchLimit = limit * 3;

  // ANN vector search — ORDER BY must exactly match the VECTOR INDEX definition
  const vecRows = await query<Memory & { distance: string }>(
    conn,
    `SELECT *, VEC_COSINE_DISTANCE(embedding, ?) AS distance
     FROM memories
     WHERE ${filterWhere} AND embedding IS NOT NULL
     ORDER BY VEC_COSINE_DISTANCE(embedding, ?)
     LIMIT ?`,
    [vecStr, ...filterValues, vecStr, fetchLimit]
  );

  // Keyword search over the same filtered set
  const kwConditions = [...filterConditions, "content LIKE CONCAT('%', ?, '%')"];
  const kwRows = await query<Memory>(
    conn,
    `SELECT * FROM memories WHERE ${kwConditions.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`,
    [...filterValues, q, fetchLimit]
  );

  // Merge by id — vector score takes priority; keyword-only results get a neutral score of 0.5
  const byId = new Map<string, { row: Memory; score: number }>();

  for (const r of vecRows) {
    const dist = parseFloat(r.distance ?? "1");
    byId.set(r.id, { row: r, score: 1 - dist }); // cosine distance → similarity
  }
  for (const r of kwRows) {
    if (!byId.has(r.id)) {
      byId.set(r.id, { row: r, score: 0.5 });
    }
  }

  const merged = Array.from(byId.values())
    .sort((a, b) => b.score - a.score)
    .slice(offset, offset + limit);

  return {
    data: merged.map(({ row, score }) => formatMemory(row, score)),
    total: byId.size,
    limit,
    offset,
  };
}

export async function getMemory(
  conn: Connection,
  spaceToken: string,
  id: string
): Promise<MemoryResult | null> {
  const rows = await query<Memory>(
    conn,
    "SELECT * FROM memories WHERE id = ? AND space_token = ?",
    [id, spaceToken]
  );
  return rows.length > 0 ? formatMemory(rows[0]) : null;
}

export async function updateMemory(
  conn: Connection,
  spaceToken: string,
  id: string,
  input: UpdateMemoryInput,
  embedder: Embedder | null
): Promise<MemoryResult | null> {
  const existing = await query<Memory>(
    conn,
    "SELECT id FROM memories WHERE id = ? AND space_token = ?",
    [id, spaceToken]
  );
  if (existing.length === 0) return null;

  const sets: string[] = [];
  const values: unknown[] = [];

  if (input.content !== undefined) {
    if (typeof input.content !== "string" || !input.content.trim()) {
      throw new Error("content must be a non-empty string");
    }
    if (input.content.length > MAX_CONTENT_LENGTH) {
      throw new Error(`content must be <= ${MAX_CONTENT_LENGTH} characters`);
    }
    sets.push("content = ?");
    values.push(input.content);

    if (embedder) {
      const embedding = await embedder.embed(input.content);
      sets.push("embedding = ?");
      values.push(vecToString(embedding));
    }
  }

  if (input.key      !== undefined) { sets.push("key_name = ?"); values.push(input.key); }
  if (input.source   !== undefined) { sets.push("source = ?");   values.push(input.source); }
  if (input.tags     !== undefined) { sets.push("tags = ?");     values.push(JSON.stringify(input.tags)); }
  if (input.metadata !== undefined) { sets.push("metadata = ?"); values.push(JSON.stringify(input.metadata)); }

  if (sets.length === 0) throw new Error("no fields to update");

  await execute(
    conn,
    `UPDATE memories SET ${sets.join(", ")} WHERE id = ? AND space_token = ?`,
    [...values, id, spaceToken]
  );

  const rows = await query<Memory>(conn, "SELECT * FROM memories WHERE id = ?", [id]);
  return formatMemory(rows[0]);
}

export async function deleteMemory(
  conn: Connection,
  spaceToken: string,
  id: string
): Promise<boolean> {
  const existing = await query<Memory>(
    conn,
    "SELECT id FROM memories WHERE id = ? AND space_token = ?",
    [id, spaceToken]
  );
  if (existing.length === 0) return false;

  await execute(conn, "DELETE FROM memories WHERE id = ? AND space_token = ?", [id, spaceToken]);
  return true;
}

export async function bulkStore(
  conn: Connection,
  spaceToken: string,
  inputs: CreateMemoryInput[],
  embedder: Embedder | null
): Promise<number> {
  if (inputs.length > MAX_BULK_SIZE) {
    throw new Error(`max ${MAX_BULK_SIZE} memories per bulk import`);
  }

  let inserted = 0;
  for (const input of inputs) {
    const v = validateCreateInput(input);
    if (!v.valid) throw new Error(v.error);
    await storeMemory(conn, spaceToken, v.data, embedder);
    inserted++;
  }
  return inserted;
}
