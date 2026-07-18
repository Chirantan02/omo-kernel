/**
 * Kernel: In-memory SQLite database for the virtual filesystem sandbox.
 *
 * This module owns the :memory: database that replaces physical disk I/O
 * during an OpenCode session. Virtual files, parsed symbols, dependency
 * edges, and active file locks all live here.
 *
 * Tables:
 *   virtual_files   — file paths, content, dirty state
 *   symbols         — parsed function/class/import scopes
 *   dependencies    — import/require edges between symbols
 *   active_locks    — advisory file-lock state (concurrency guard)
 */
export * as VfsDatabase from "./db"

import { Database } from "bun:sqlite"
import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "../effect/app-node"

// ─── Row types ───────────────────────────────────────────────

export interface VirtualFileRow {
  id: number
  path: string
  content: Uint8Array | null
  content_text: string | null
  mime: string
  size: number
  is_binary: number
  is_dirty: number
  is_synced: number
  created_at: number
  updated_at: number
}

export interface SymbolRow {
  id: number
  file_id: number
  name: string
  kind: "function" | "class" | "variable" | "interface" | "type" | "import"
  line_start: number
  line_end: number
  column_start: number
  column_end: number
  scope: string | null
}

export interface DependencyRow {
  id: number
  file_id: number
  symbol_id: number | null
  imported_name: string | null
  import_path: string
  import_kind: "named" | "default" | "namespace" | "require"
}

export interface ActiveLockRow {
  id: number
  file_path: string
  lock_type: "read" | "write"
  acquired_at: number
}

// ─── SQL Schema ──────────────────────────────────────────────

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS virtual_files (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  path       TEXT    NOT NULL UNIQUE,
  content    BLOB,
  content_text TEXT,
  mime       TEXT    NOT NULL DEFAULT 'text/plain',
  size       INTEGER NOT NULL DEFAULT 0,
  is_binary  INTEGER NOT NULL DEFAULT 0,
  is_dirty   INTEGER NOT NULL DEFAULT 0,
  is_synced  INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_virtual_files_path   ON virtual_files(path);
CREATE INDEX IF NOT EXISTS idx_virtual_files_dirty  ON virtual_files(is_dirty);

CREATE TABLE IF NOT EXISTS symbols (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id      INTEGER NOT NULL REFERENCES virtual_files(id) ON DELETE CASCADE,
  name         TEXT    NOT NULL,
  kind         TEXT    NOT NULL CHECK(kind IN ('function','class','variable','interface','type','import')),
  line_start   INTEGER NOT NULL,
  line_end     INTEGER NOT NULL,
  column_start INTEGER NOT NULL DEFAULT 0,
  column_end   INTEGER NOT NULL DEFAULT 0,
  scope        TEXT
);

CREATE INDEX IF NOT EXISTS idx_symbols_file_id ON symbols(file_id);
CREATE INDEX IF NOT EXISTS idx_symbols_name    ON symbols(name);

CREATE TABLE IF NOT EXISTS dependencies (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id       INTEGER NOT NULL REFERENCES virtual_files(id) ON DELETE CASCADE,
  symbol_id     INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
  imported_name TEXT,
  import_path   TEXT    NOT NULL,
  import_kind   TEXT    NOT NULL CHECK(import_kind IN ('named','default','namespace','require'))
);

CREATE INDEX IF NOT EXISTS idx_dependencies_file_id  ON dependencies(file_id);
CREATE INDEX IF NOT EXISTS idx_dependencies_import   ON dependencies(import_path);

CREATE TABLE IF NOT EXISTS active_locks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path  TEXT    NOT NULL UNIQUE,
  lock_type  TEXT    NOT NULL CHECK(lock_type IN ('read','write')),
  acquired_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vfs_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

PRAGMA journal_mode = OFF;
PRAGMA synchronous = OFF;
PRAGMA cache_size  = -64000;
PRAGMA temp_store  = MEMORY;
`

// ─── Service Interface ───────────────────────────────────────

export interface Interface {
  /** Raw bun:sqlite Database handle */
  readonly raw: Database

  /** Run a query with parameters, returning rows as arrays */
  readonly run: (sql: string, params?: unknown[]) => Effect.Effect<unknown[], Error>
  /** Run a query, return single row or undefined */
  readonly get: (sql: string, params?: unknown[]) => Effect.Effect<unknown | undefined, Error>
  /** Execute a statement (INSERT/UPDATE/DELETE) */
  readonly exec: (sql: string, params?: unknown[]) => Effect.Effect<number, Error>
  /** Execute raw SQL with no result */
  readonly executeRaw: (sql: string) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/kernel/VfsDatabase") {}

// ─── Layer ───────────────────────────────────────────────────

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const raw = new Database(":memory:")

    // Apply PRAGMAs and schema in one shot
    raw.exec(SCHEMA_SQL)

    const run =
      (sql: string, params?: unknown[]) =>
        Effect.try({
          try: () => {
            const stmt = raw.prepare(sql)
            if (params) return stmt.all(...params) as unknown[]
            return stmt.all() as unknown[]
          },
          catch: (cause) => new Error(`VFS DB query failed: ${cause}`),
        })

    const get =
      (sql: string, params?: unknown[]) =>
        Effect.try({
          try: () => {
            const stmt = raw.prepare(sql)
            const row = params ? stmt.get(...params) : stmt.get()
            return (row ?? undefined) as unknown | undefined
          },
          catch: (cause) => new Error(`VFS DB get failed: ${cause}`),
        })

    const exec =
      (sql: string, params?: unknown[]) =>
        Effect.try({
          try: () => {
            const stmt = raw.prepare(sql)
            const result = params ? stmt.run(...params) : stmt.run()
            return result.changes
          },
          catch: (cause) => new Error(`VFS DB exec failed: ${cause}`),
        })

    const executeRaw = (sql: string) =>
      Effect.try({
        try: () => { raw.exec(sql) },
        catch: (cause) => new Error(`VFS DB raw exec failed: ${cause}`),
      })

    return Service.of({ raw, run, get, exec, executeRaw })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
