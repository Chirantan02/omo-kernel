/**
 * Kernel — Zero-Latency Agentic Memory
 *
 * bun:sqlite-backed in-memory database that serves as transactional memory
 * for parallel agent operations. Provides virtual file storage, symbol indexing,
 * dependency tracking, and concurrency locks.
 *
 * Usage:
 *   const kernel = createKernel()
 *   kernel.files.upsert("src/main.ts", "const x = 1")
 *   kernel.files.get("src/main.ts") // => { path: "src/main.ts", content: "const x = 1", ... }
 *   kernel.close()
 *
 * Phases:
 *   2 — Database foundation (this module)
 *   3 — Codebase ingestion (directory scanning, AST parsing)
 *   4 — File operation interception (hook into Read/Write/Edit)
 *   5 — Lock manager & validation loops
 *   6 — Sync back to disk (gateway flush)
 */

import { createDatabase, runMigrations, verifySchema } from "./db"
import { createTelemetry, type TelemetryBroadcaster } from "./telemetry"
import type {
  KernelApi,
  KernelOptions,
  VirtualFile,
  Symbol,
  Dependency,
  Lock,
  SymbolKind,
} from "./types"

interface GraphNode {
  id: string
  label: string
  type: "file" | "function" | "class" | "symbol"
  path?: string
}

interface GraphEdge {
  id: string
  source: string
  target: string
  label?: string
}

function toNodeType(kind: SymbolKind): GraphNode["type"] {
  switch (kind) {
    case "class": return "class"
    case "function":
    case "method": return "function"
    default: return "symbol"
  }
}

// Re-export types so consumers can import from "src/kernel"
export type {
  KernelApi,
  KernelOptions,
  VirtualFile,
  Symbol,
  Dependency,
  Lock,
  SymbolKind,
  DependencyKind,
  LockType,
} from "./types"
export type { TelemetryBroadcaster, TelemetryFrame } from "./telemetry"
export { checkDelegation, extractFilePaths } from "./scheduler"
export type { LockCheckResult } from "./scheduler"

/**
 * Creates the kernel — initializes an in-memory SQLite database with
 * performance PRAGMAs, runs schema migrations, and returns the full API.
 *
 * @param options - Database path, cache size, debug logging
 * @returns KernelApi — the complete transactional memory interface
 */
export function createKernel(options: KernelOptions = {}): KernelApi {
  const db = createDatabase(options)
  runMigrations(db)
  verifySchema(db)

  const telemetry = createTelemetry()
  if (options.telemetry !== false) {
    try {
      telemetry.start(options.telemetryPort ?? 8081)
    } catch (err) {
      console.error("[Kernel] Telemetry server failed to start:", err)
    }
  }

  // ── Prepared statements (compiled once for performance) ──────────────

  const stmts = {
    // files
    upsertFile: db.prepare(
      `INSERT INTO virtual_files (path, content, is_dirty, original_content, updated_at)
       VALUES ($path, $content, 1, $originalContent, datetime('now'))
       ON CONFLICT(path) DO UPDATE SET
         content = $content,
         is_dirty = 1,
         original_content = COALESCE(original_content, $originalContent),
         updated_at = datetime('now')`
    ),
    getFile: db.prepare(
      "SELECT * FROM virtual_files WHERE path = $path"
    ),
    getAllFiles: db.prepare("SELECT * FROM virtual_files ORDER BY path"),
    getDirtyFiles: db.prepare(
      "SELECT * FROM virtual_files WHERE is_dirty = 1 ORDER BY path"
    ),
    markClean: db.prepare(
      `UPDATE virtual_files SET is_dirty = 0, original_content = NULL, updated_at = datetime('now')
       WHERE path = $path`
    ),
    deleteFile: db.prepare("DELETE FROM virtual_files WHERE path = $path"),
    countFiles: db.prepare("SELECT COUNT(*) as count FROM virtual_files"),

    // symbols
    upsertSymbol: db.prepare(
      `INSERT INTO symbols (file_path, name, kind, start_line, end_line, parent_symbol_id)
       VALUES ($filePath, $name, $kind, $startLine, $endLine, $parentSymbolId)`
    ),
    getSymbolsByFile: db.prepare(
      "SELECT * FROM symbols WHERE file_path = $filePath ORDER BY start_line"
    ),
    getSymbolsByName: db.prepare(
      "SELECT * FROM symbols WHERE name = $name ORDER BY file_path"
    ),
    searchSymbols: db.prepare(
      "SELECT * FROM symbols WHERE name LIKE $query ORDER BY name LIMIT 100"
    ),
    deleteSymbolsByFile: db.prepare(
      "DELETE FROM symbols WHERE file_path = $filePath"
    ),

    // dependencies
    insertDep: db.prepare(
      `INSERT INTO dependencies (caller_file, caller_symbol, callee_file, callee_symbol, kind)
       VALUES ($callerFile, $callerSymbol, $calleeFile, $calleeSymbol, $kind)`
    ),
    getCallers: db.prepare(
      "SELECT * FROM dependencies WHERE callee_symbol = $calleeSymbol"
    ),
    getCallees: db.prepare(
      "SELECT * FROM dependencies WHERE caller_file = $callerFile"
    ),
    getAffectedFiles: db.prepare(
      `SELECT DISTINCT caller_file FROM dependencies
       WHERE callee_symbol = $changedSymbol
       ORDER BY caller_file`
    ),
    getAllSymbols: db.prepare("SELECT * FROM symbols ORDER BY file_path, start_line"),
    getAllDeps: db.prepare("SELECT * FROM dependencies ORDER BY caller_file"),
    getAllLocks: db.prepare("SELECT * FROM locks ORDER BY symbol_id"),
    deleteDepsByFile: db.prepare(
      "DELETE FROM dependencies WHERE caller_file = $filePath"
    ),

    // locks
    acquireLock: db.prepare(
      `INSERT OR FAIL INTO locks (symbol_id, lock_type, agent_id)
       VALUES ($symbolId, $lockType, $agentId)`
    ),
    releaseLock: db.prepare(
      "DELETE FROM locks WHERE symbol_id = $symbolId AND agent_id = $agentId"
    ),
    releaseAllAgent: db.prepare("DELETE FROM locks WHERE agent_id = $agentId"),
    getLock: db.prepare("SELECT * FROM locks WHERE symbol_id = $symbolId"),
    getLocksByAgent: db.prepare(
      "SELECT * FROM locks WHERE agent_id = $agentId"
    ),
  } as const

  // ── Graph snapshot for telemetry dashboard ────────────────────────────

  function buildGraphSnapshot() {
    const files = stmts.getAllFiles.all() as VirtualFile[]
    const symbols = stmts.getAllSymbols.all() as Symbol[]
    const deps = stmts.getAllDeps.all() as Dependency[]
    const lockRows = stmts.getAllLocks.all() as Lock[]

    const nodes: GraphNode[] = [
      ...files.map((f) => ({
        id: f.path,
        label: f.path.split(/[/\\]/).pop() || f.path,
        type: "file" as const,
        path: f.path,
      })),
      ...symbols.map((s) => ({
        id: `sym_${s.id}`,
        label: s.name,
        type: toNodeType(s.kind),
        path: s.file_path,
      })),
    ]

    const edges: GraphEdge[] = deps.map((d) => ({
      id: `dep_${d.id}`,
      source: d.caller_file,
      target: d.callee_file ?? d.callee_symbol,
      label: d.kind,
    }))

    return { nodes, edges }
  }

  // Emit initial graph state to telemetry clients
  telemetry.initGraph(buildGraphSnapshot())

  // ── Public API ───────────────────────────────────────────────────────

  return {
    db,
    telemetry,

    migrate() {
      runMigrations(db)
    },

    /** Rebuild and broadcast the graph snapshot to all dashboard clients */
    refreshGraph() {
      telemetry.initGraph(buildGraphSnapshot())
    },

    close() {
      telemetry.stop()
      db.close()
    },

    files: {
      upsert(path: string, content: string): void {
        const existing = stmts.getFile.get({ $path: path }) as
          | VirtualFile
          | undefined
        stmts.upsertFile.run({
          $path: path,
          $content: content,
          $originalContent: existing?.original_content ?? existing?.content ?? content,
        })
      },

      get(path: string): VirtualFile | null {
        const row = stmts.getFile.get({ $path: path }) as
          | VirtualFile
          | undefined
        return row ?? null
      },

      getAll(): VirtualFile[] {
        return stmts.getAllFiles.all() as VirtualFile[]
      },

      getDirty(): VirtualFile[] {
        return stmts.getDirtyFiles.all() as VirtualFile[]
      },

      markClean(path: string): void {
        stmts.markClean.run({ $path: path })
      },

      delete(path: string): void {
        stmts.deleteFile.run({ $path: path })
      },

      count(): number {
        const row = stmts.countFiles.get() as { count: number }
        return row.count
      },
    },

    symbols: {
      upsert(symbol: Omit<Symbol, "id">): number {
        const result = stmts.upsertSymbol.run({
          $filePath: symbol.file_path,
          $name: symbol.name,
          $kind: symbol.kind,
          $startLine: symbol.start_line,
          $endLine: symbol.end_line,
          $parentSymbolId: symbol.parent_symbol_id ?? null,
        })
        telemetry.symbolUpdated(symbol.file_path, 1)
        return Number(result.lastInsertRowid)
      },

      getByFile(filePath: string): Symbol[] {
        return stmts.getSymbolsByFile.all({ $filePath: filePath }) as Symbol[]
      },

      getByName(name: string): Symbol[] {
        return stmts.getSymbolsByName.all({ $name: name }) as Symbol[]
      },

      search(query: string): Symbol[] {
        return stmts.searchSymbols.all({
          $query: `%${query}%`,
        }) as Symbol[]
      },

      deleteByFile(filePath: string): void {
        stmts.deleteSymbolsByFile.run({ $filePath: filePath })
      },
    },

    dependencies: {
      insert(dep: Omit<Dependency, "id">): number {
        const result = stmts.insertDep.run({
          $callerFile: dep.caller_file,
          $callerSymbol: dep.caller_symbol,
          $calleeFile: dep.callee_file ?? null,
          $calleeSymbol: dep.callee_symbol,
          $kind: dep.kind,
        })
        return Number(result.lastInsertRowid)
      },

      getCallers(calleeSymbol: string): Dependency[] {
        return stmts.getCallers.all({
          $calleeSymbol: calleeSymbol,
        }) as Dependency[]
      },

      getCallees(callerFile: string): Dependency[] {
        return stmts.getCallees.all({
          $callerFile: callerFile,
        }) as Dependency[]
      },

      getAffectedFiles(changedSymbol: string): string[] {
        const rows = stmts.getAffectedFiles.all({
          $changedSymbol: changedSymbol,
        }) as { caller_file: string }[]
        return rows.map((r) => r.caller_file)
      },

      deleteByFile(filePath: string): void {
        stmts.deleteDepsByFile.run({ $filePath: filePath })
      },
    },

    locks: {
      acquire(
        symbolId: number,
        agentId: string,
        lockType: "exclusive" | "shared" = "exclusive"
      ): boolean {
        try {
          stmts.acquireLock.run({
            $symbolId: symbolId,
            $lockType: lockType,
            $agentId: agentId,
          })
          telemetry.lockChanged(symbolId, agentId, "acquired", lockType)
          return true
        } catch {
          // SQLite UNIQUE constraint violation — lock already held
          return false
        }
      },

      release(symbolId: number, agentId: string): boolean {
        // Look up lock type before releasing so we can report it to telemetry
        const existing = stmts.getLock.get({ $symbolId: symbolId }) as Lock | undefined
        const result = stmts.releaseLock.run({
          $symbolId: symbolId,
          $agentId: agentId,
        })
        if (Number(result.changes) > 0) {
          telemetry.lockChanged(symbolId, agentId, "released", existing?.lock_type)
          return true
        }
        return false
      },

      releaseAll(agentId: string): void {
        stmts.releaseAllAgent.run({ $agentId: agentId })
      },

      isLocked(symbolId: number): Lock | null {
        const row = stmts.getLock.get({ $symbolId: symbolId }) as
          | Lock
          | undefined
        return row ?? null
      },

      getByAgent(agentId: string): Lock[] {
        return stmts.getLocksByAgent.all({ $agentId: agentId }) as Lock[]
      },
    },
  }
}
