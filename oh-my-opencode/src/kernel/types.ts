/**
 * Kernel — Zero-Latency Agentic Memory types
 *
 * bun:sqlite-backed transactional memory for parallel agent operations.
 */

/** A virtual file tracked in-memory instead of on disk */
export interface VirtualFile {
  id: number
  path: string
  content: string
  is_dirty: 0 | 1
  original_content: string | null
  created_at: string
  updated_at: string
}

/** A parsed symbol (function, class, interface, etc.) from the codebase */
export interface Symbol {
  id: number
  file_path: string
  name: string
  kind: SymbolKind
  start_line: number
  end_line: number
  parent_symbol_id: number | null
}

export type SymbolKind =
  | "function"
  | "class"
  | "interface"
  | "type"
  | "const"
  | "variable"
  | "method"
  | "enum"
  | "import"
  | "export"

/** A caller/callee dependency relationship */
export interface Dependency {
  id: number
  caller_file: string
  caller_symbol: string
  callee_file: string | null
  callee_symbol: string
  kind: DependencyKind
}

export type DependencyKind =
  | "import"
  | "call"
  | "reference"
  | "extends"
  | "implements"

/** A lock held by an agent on a symbol to prevent parallel collisions */
export interface Lock {
  id: number
  symbol_id: number
  lock_type: LockType
  agent_id: string
  acquired_at: string
}

export type LockType = "exclusive" | "shared"

/** Options for createKernel() */
export interface KernelOptions {
  /** Path to persist the database (default: :memory:). Pass a file path for persistence. */
  dbPath?: string
  /** Max cache size in KB (default: -64000 = 64MB) */
  cacheSize?: number
  /** Enable verbose SQL logging (default: false) */
  debug?: boolean
  /** Start telemetry WebSocket server (default: true). Set false to disable. */
  telemetry?: boolean
  /** Port for telemetry WebSocket server (default: 8081) */
  telemetryPort?: number
}

/** Public API returned by createKernel() */
export interface KernelApi {
  /** The raw bun:sqlite Database instance */
  readonly db: import("bun:sqlite").Database

  /** Telemetry WebSocket broadcaster for live graph dashboard */
  readonly telemetry: import("../kernel/telemetry").TelemetryBroadcaster

  /** Run all pending migrations (idempotent) */
  migrate(): void

  /** Rebuild and broadcast the graph snapshot to all dashboard clients */
  refreshGraph(): void

  /** Close the database connection */
  close(): void

  /** Virtual file operations */
  files: {
    upsert(path: string, content: string): void
    get(path: string): VirtualFile | null
    getAll(): VirtualFile[]
    getDirty(): VirtualFile[]
    markClean(path: string): void
    delete(path: string): void
    count(): number
  }

  /** Symbol operations */
  symbols: {
    upsert(symbol: Omit<Symbol, "id">): number
    getByFile(filePath: string): Symbol[]
    getByName(name: string): Symbol[]
    search(query: string): Symbol[]
    deleteByFile(filePath: string): void
  }

  /** Dependency operations */
  dependencies: {
    insert(dep: Omit<Dependency, "id">): number
    getCallers(calleeSymbol: string): Dependency[]
    getCallees(callerFile: string): Dependency[]
    getAffectedFiles(changedSymbol: string): string[]
    deleteByFile(filePath: string): void
  }

  /** Lock operations */
  locks: {
    acquire(symbolId: number, agentId: string, lockType?: LockType): boolean
    release(symbolId: number, agentId: string): boolean
    releaseAll(agentId: string): void
    isLocked(symbolId: number): Lock | null
    getByAgent(agentId: string): Lock[]
  }
}
