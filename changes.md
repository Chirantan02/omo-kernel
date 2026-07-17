# Changes Log — Zero-Latency Agentic Kernel

## Files Created

### `oh-my-opencode/src/kernel/db.ts`
- In-memory `bun:sqlite` database with performance PRAGMAs (WAL, synchronous=NORMAL, cache=-8000, mmap_size, temp_store=MEMORY)
- 4 tables: `virtual_files`, `symbols`, `dependencies`, `locks`
- Pre-compiled prepared statements for all CRUD operations
- `createDatabase()` factory returning typed DB API

### `oh-my-opencode/src/kernel/types.ts`
- All TypeScript interfaces: `KernelApi`, `KernelOptions`, `VirtualFile`, `Symbol`, `Dependency`, `Lock`
- Enums: `LockType` (exclusive/shared), `DirtyFlag` (clean/dirty)
- Exported via barrel `index.ts`

### `oh-my-opencode/src/kernel/telemetry.ts`
- WebSocket broadcaster using `Bun.serve` on `localhost:8080/ws`
- Singleton pattern (`createTelemetry()`) with idempotent start
- JSON frame types: `INIT_GRAPH`, `AGENT_MOVE`, `LOCK_CHANGE`, `SYMBOL_UPDATE`
- `start()`, `stop()`, `broadcast()` methods

### `oh-my-opencode/src/kernel/scheduler.ts`
- Lock-aware sub-agent scheduling
- `checkDelegation()` — parses agent prompt for file paths, queries kernel lock table, returns blocking info if targets are locked
- `extractFilePaths()` — regex-based path extraction from known source directories
- Emits `AGENT_MOVE` telemetry frame on delegation attempt

### `oh-my-opencode/src/kernel/index.ts`
- `createKernel()` factory — assembles DB + telemetry + lock emit + symbol emit
- Wires telemetry into lock `acquire`/`release` (`LOCK_CHANGE` events)
- Wires telemetry into symbol `upsert` (`SYMBOL_UPDATE` events)
- `kernel.close()` cleans up DB and telemetry server
- Barrel export of all public types

### `oh-my-opencode/src/kernel/index.test.ts` (26 tests)
- Database initialization (3) — table creation, custom path, close
- Virtual Files (6) — upsert, dirty flag, clean, update, list, delete, count
- Symbols (4) — insert, retrieve by file, search by name pattern, delete by file
- Dependencies (4) — callers of symbol, callees of file, affected files on change, delete by file
- Locks (9) — acquire, prevent duplicate exclusive, release, isLocked, lock info, release by agent, get all by agent

### `oh-my-opencode/src/kernel/telemetry.test.ts` (9 tests)
- Broadcasting (7) — clientCount, start/stop, idempotent start, all 4 frame types emit without crash
- With WebSocket Server (2) — accepts connections, delivers broadcast to connected client

---

## Files Modified

### `oh-my-opencode/src/tools/delegate-task/tools.ts`
- Added optional `kernel` param to `DelegateTaskToolOptions`
- Lock check runs right after parameter validation, before session creation
- If blocked, returns message telling Sisyphus to wait, re-target, or force-unlock
- Emits `AGENT_MOVE` telemetry on successful delegation
- Graceful degradation when kernel is not provided

### `oh-my-opencode/src/index.ts` (plugin entry)
- Imported `createKernel` from `./kernel`
- Initializes kernel after plugin config load with telemetry on port 8080
- Passes `kernel` to `createDelegateTask({...kernel})`
- Registers process lifecycle cleanup: `SIGINT`, `SIGTERM`, `exit` all call `kernel.close()` with idempotent guard (prevents `EADDRINUSE` on port 8080)

---

## Architecture

```
oh-my-opencode/src/index.ts        Plugin entry — creates kernel, wires to delegate_task
       │
       ├── kernel/index.ts          createKernel() — assembles DB + telemetry + wiring
       │     ├── db.ts              bun:sqlite :memory: — 4 tables, prepared statements
       │     ├── telemetry.ts       WebSocket broadcaster on :8080/ws
       │     ├── scheduler.ts       Lock-aware checkDelegation() + extractFilePaths()
       │     └── types.ts           All TypeScript interfaces & enums
       │
       └── tools/delegate-task/     Lock check before spawning sub-agents
```

### Data Flow

```
Session Start
    │
    ▼
createKernel()           ───  inits SQLite :memory: + WS server on :8080
    │
    ▼
createDelegateTask({kernel})  ───  kernel passed as optional dependency
    │
    ▼
delegate_task tool fires
    │
    ├── checkDelegation(prompt)  ───  extractFilePaths() → locks query
    │       │
    │       ├── locked?  ──  return "blocked by agent X, wait/re-target"
    │       └── free?     ──  acquire lock → emit AGENT_MOVE → spawn sub-agent
    │
    ▼
Sub-agent completes
    │
    ├── release locks for agent
    ├── emit LOCK_CHANGE
    └── symbol upserts emit SYMBOL_UPDATE
```

### Telemetry Frame Types

| Frame | Trigger | Payload |
|-------|---------|---------|
| `INIT_GRAPH` | Kernel start | Agent count, file count |
| `AGENT_MOVE` | delegation attempt | Agent ID, target files |
| `LOCK_CHANGE` | Lock acquire/release | Symbol, lock type, agent |
| `SYMBOL_UPDATE` | Symbol upsert | File, symbol name, kind |

### Lifecycle

```
Plugin Load → createKernel() → WS server starts on :8080
       │
       ├── SIGINT   → kernel.close() → WS server stops, SQLite freed
       ├── SIGTERM  → kernel.close()
       └── exit     → kernel.close()  (idempotent guard)
```

---

## Verification

| Check | Result |
|-------|--------|
| `bun run typecheck` | Clean — 0 errors |
| `bun test src/kernel/` | 35 pass, 0 fail, 66 expect() calls |
| Diagnostics on changed files | Clean |
