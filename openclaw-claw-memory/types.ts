export interface PluginConfig {
  host: string;
  username: string;
  password: string;
  database: string;
  spaceToken: string;
  embedding?: EmbedConfig;
}

export interface EmbedConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  dims?: number;
}

export interface Memory {
  id: string;
  space_token: string;
  key_name: string | null;
  content: string;
  source: string | null;
  tags: string[] | string | null;
  metadata: Record<string, unknown> | string | null;
  embedding: string | null; // @tidbcloud/serverless returns VECTOR columns as raw strings
  created_at: string;
  updated_at: string;
}

export interface MemoryResult {
  id: string;
  key: string | null;
  content: string;
  source: string | null;
  tags: string[] | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  score?: number;
}

export interface CreateMemoryInput {
  content: string;
  key?: string;
  source?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface UpdateMemoryInput {
  content?: string;
  key?: string;
  source?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface SearchInput {
  q?: string;
  tags?: string;
  source?: string;
  limit?: number;
  offset?: number;
  key?: string;
}

export interface SearchResult {
  data: MemoryResult[];
  total: number;
  limit: number;
  offset: number;
}
