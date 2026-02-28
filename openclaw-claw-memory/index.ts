import type { OpenClawPluginApi, AnyAgentTool } from "openclaw/plugin-sdk";
import { jsonResult } from "openclaw/plugin-sdk";
import { getConnection, initSchema } from "./db.js";
import { createEmbedder } from "./embedder.js";
import {
  storeMemory,
  searchMemories,
  getMemory,
  updateMemory,
  deleteMemory,
  validateCreateInput,
} from "./memories.js";
import type { PluginConfig, UpdateMemoryInput, SearchInput } from "./types.js";

const clawMemoryPlugin = {
  id: "claw-memory",
  name: "Claw Memory",
  description: "Cross-instance agent memory via TiDB Serverless — hybrid vector + keyword search",

  register(api: OpenClawPluginApi) {
    const cfg = (api.pluginConfig ?? {}) as unknown as PluginConfig;
    const conn = getConnection(cfg);
    const embedder = createEmbedder(cfg.embedding);
    const dims = cfg.embedding?.dims ?? 1536;

    initSchema(conn, dims).catch((err: unknown) => {
      api.logger.error("[claw-memory] schema init failed: " + String(err));
    });

    const tools: AnyAgentTool[] = [
      {
        name: "memory_store",
        label: "Store Memory",
        description:
          "Store a memory in the shared TiDB memory space. " +
          "Returns the stored memory with its assigned id.",
        parameters: {
          type: "object",
          properties: {
            content:  { type: "string",  description: "Memory content (required)" },
            key:      { type: "string",  description: "Optional named key for upsert-style lookup" },
            source:   { type: "string",  description: "Which agent wrote this memory" },
            tags:     { type: "array", items: { type: "string" }, description: "Filterable tags (max 20)" },
            metadata: { type: "object", description: "Arbitrary structured data" },
          },
          required: ["content"],
        },
        async execute(_id: string, params: unknown) {
          const v = validateCreateInput(params);
          if (!v.valid) return jsonResult({ error: v.error });
          const result = await storeMemory(conn, cfg.spaceToken, v.data, embedder);
          return jsonResult({ ok: true, data: result });
        },
      },

      {
        name: "memory_search",
        label: "Search Memories",
        description:
          "Search memories using hybrid vector + keyword search when an embedding provider " +
          "is configured, otherwise keyword-only. Higher score = more relevant.",
        parameters: {
          type: "object",
          properties: {
            q:      { type: "string",  description: "Search query" },
            tags:   { type: "string",  description: "Comma-separated tags to filter by (AND)" },
            source: { type: "string",  description: "Filter by source agent" },
            key:    { type: "string",  description: "Filter by key name" },
            limit:  { type: "number",  description: "Max results (default 20, max 200)" },
            offset: { type: "number",  description: "Pagination offset" },
          },
          required: [],
        },
        async execute(_id: string, params: unknown) {
          const input = (params ?? {}) as SearchInput;
          const result = await searchMemories(conn, cfg.spaceToken, input, embedder);
          return jsonResult({ ok: true, ...result });
        },
      },

      {
        name: "memory_get",
        label: "Get Memory",
        description: "Retrieve a single memory by its id.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Memory id (UUID)" },
          },
          required: ["id"],
        },
        async execute(_id: string, params: unknown) {
          const { id } = params as { id: string };
          const result = await getMemory(conn, cfg.spaceToken, id);
          if (!result) return jsonResult({ ok: false, error: "memory not found" });
          return jsonResult({ ok: true, data: result });
        },
      },

      {
        name: "memory_update",
        label: "Update Memory",
        description: "Update an existing memory. Only provided fields are changed.",
        parameters: {
          type: "object",
          properties: {
            id:       { type: "string",  description: "Memory id to update" },
            content:  { type: "string",  description: "New content" },
            key:      { type: "string",  description: "New key name" },
            source:   { type: "string",  description: "New source" },
            tags:     { type: "array", items: { type: "string" }, description: "Replacement tags" },
            metadata: { type: "object",  description: "Replacement metadata" },
          },
          required: ["id"],
        },
        async execute(_id: string, params: unknown) {
          const { id, ...input } = params as { id: string } & UpdateMemoryInput;
          try {
            const result = await updateMemory(conn, cfg.spaceToken, id, input, embedder);
            if (!result) return jsonResult({ ok: false, error: "memory not found" });
            return jsonResult({ ok: true, data: result });
          } catch (err) {
            return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        },
      },

      {
        name: "memory_delete",
        label: "Delete Memory",
        description: "Delete a memory by id.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Memory id to delete" },
          },
          required: ["id"],
        },
        async execute(_id: string, params: unknown) {
          const { id } = params as { id: string };
          const deleted = await deleteMemory(conn, cfg.spaceToken, id);
          if (!deleted) return jsonResult({ ok: false, error: "memory not found" });
          return jsonResult({ ok: true });
        },
      },
    ];

    api.registerTool(
      () => tools,
      { names: ["memory_store", "memory_search", "memory_get", "memory_update", "memory_delete"] }
    );
  },
};

export default clawMemoryPlugin;
