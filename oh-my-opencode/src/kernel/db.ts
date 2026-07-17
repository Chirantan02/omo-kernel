/**
 * Kernel — bun:sqlite Database Connection & Schema
 *
 * Opens an in-memory SQLite database with performance-tuned PRAGMAs
 * and creates the virtual_files, symbols, dependencies, and locks tables.
 */

import { Database } from "bun:sqlite"
import type { KernelOptions } from "./types"

/**
 * Performance PRAGMAs for sub-millisecond in-memory operation.
 * These trade durability for speed — safe since we flush to disk in Phase 6.
 */
const MEMORY_PRAGMAS = [
  ["journal_mode", "MEMORY"],     // No WAL/rollback journal — pure RAM writes
  ["synchronous", "OFF"],         // No fsync on commit — 10-100x faster
  ["temp_store", "MEMORY"],       // Temp tables/indexes in RAM, not files
  ["mmap_size", "268435456"],     // 256MB memory-mapped I/O
  ["page_size", "8192"],          // 8KB pages — better for large BLOBs (file content)
  ["cache_size", "-64000"],       // 64MB page cache (negative = KB)
] as const

/** SQL schema for all kernel tables */
const SCHEMA_SQL = `
-- Virtual files table: tracks file state in memory
CREATE TABLE IF NOT EXISTS virtual_files (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  path        TEXT    UNIQUE NOT NULL,
  content     TEXT    NOT NULL DEFAULT '',
  is_dirty    INTEGER NOT NULL DEFAULT 0,
  original_content TEXT,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Symbols table: function/class/interface/etc. definitions
CREATE TABLE IF NOT EXISTS symbols (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path         TEXT    NOT NULL,
  name              TEXT    NOT NULL,
  kind              TEXT    NOT NULL CHECK (kind IN (
    'function', 'class', 'interface', 'type', 'const', 'variable', 'method', 'enum', 'import', 'export'
  )),
  start_line        INTEGER NOT NULL,
  end_line          INTEGER NOT NULL,
  parent_symbol_id  INTEGER,
  FOREIGN KEY (file_path) REFERENCES virtual_files(path)
);

-- Index for fast symbol lookups by name
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
-- Index for fast symbol lookups by file
CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_path);

-- Dependencies table: caller/callee relationships
CREATE TABLE IF NOT EXISTS dependencies (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  caller_file     TEXT    NOT NULL,
  caller_symbol   TEXT    NOT NULL,
  callee_file     TEXT,
  callee_symbol   TEXT    NOT NULL,
  kind            TEXT    NOT NULL DEFAULT 'import' CHECK (kind IN (
    'import', 'call', 'reference', 'extends', 'implements'
  )),
  FOREIGN KEY (caller_file) REFERENCES virtual_files(path)
);

-- Index for reverse-dependency lookups (who calls this?)
CREATE INDEX IF NOT EXISTS idx_dependencies_callee ON dependencies(callee_symbol);
-- Index for forward-dependency lookups (what does this file call?)
CREATE INDEX IF NOT EXISTS idx_dependencies_caller_file ON dependencies(caller_file);

-- Locks table: parallel agent collision prevention
CREATE TABLE IF NOT EXISTS locks (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol_id     INTEGER NOT NULL,
  lock_type     TEXT    NOT NULL DEFAULT 'exclusive' CHECK (lock_type IN ('exclusive', 'shared')),
  agent_id      TEXT    NOT NULL,
  acquired_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (symbol_id) REFERENCES symbols(id),
  UNIQUE(symbol_id, lock_type)
);

-- Index for lock lookups by agent
CREATE INDEX IF NOT EXISTS idx_locks_agent ON locks(agent_id);
`

/**
 * Creates and returns a configured bun:sqlite :memory: database
 * with performance PRAGMAs and all kernel tables initialized.
 */
export function createDatabase(options: KernelOptions = {}): Database {
  const db = new Database(options.dbPath ?? ":memory:")

  // Apply in-memory performance PRAGMAs
  for (const [key, value] of MEMORY_PRAGMAS) {
    db.run(`PRAGMA ${key} = ${value}`)
  }

  if (options.cacheSize) {
    db.run(`PRAGMA cache_size = ${options.cacheSize}`)
  }

  return db
}

/**
 * Runs all schema migrations on the given database (idempotent).
 */
export function runMigrations(db: Database): void {
  db.run(SCHEMA_SQL)
}

/**
 * Verifies all tables exist — throws if any are missing.
 */
export function verifySchema(db: Database): void {
  const tables = ["virtual_files", "symbols", "dependencies", "locks"]
  for (const table of tables) {
    const row = db
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get(table) as { name: string } | undefined
    if (!row) {
      throw new Error(`Kernel schema missing table: ${table}`)
    }
  }
}
