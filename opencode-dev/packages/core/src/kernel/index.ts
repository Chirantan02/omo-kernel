/**
 * Kernel: Virtual filesystem sandbox — barrel export and initialization.
 *
 * The kernel is the in-memory virtualization layer that intercepts file I/O
 * during an OpenCode session, replacing physical disk reads/writes with
 * SQLite :memory: operations for near-instant performance.
 *
 * Usage:
 *   import { Kernel } from "../kernel"
 *   const kernel = yield* Kernel.Service
 *   yield* kernel.init(workspaceRoot)
 */
export * as Kernel from "./index"

export { VfsDatabase } from "./db"
export { VfsService } from "./vfs"
export { Sandbox } from "./sandbox"
export { VfsAst } from "./ast"
export { VfsIngest } from "./ingest"
export { VfsValidation } from "./validation"
export { VfsSync } from "./sync"
export { VfsStartup } from "./startup"

import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "../effect/app-node"
import { VfsDatabase } from "./db"
import { VfsService } from "./vfs"
import { Sandbox } from "./sandbox"
import { VfsAst } from "./ast"
import { VfsIngest } from "./ingest"
import { VfsValidation } from "./validation"
import { VfsSync } from "./sync"
import type { IngestStats } from "./ingest"

// ─── Kernel Interface ────────────────────────────────────────

export interface Interface {
  /** Initialize the full kernel stack: DB → Sandbox → Ingest → Validation */
  readonly init: (workspaceRoot: string) => Effect.Effect<IngestStats, Error>
  /** Get ingestion stats */
  readonly stats: () => IngestStats | null
  /** Check if kernel is initialized */
  readonly isInitialized: () => boolean
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/kernel/Kernel") {}

// ─── Layer ───────────────────────────────────────────────────

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = yield* VfsDatabase.Service
    const vfs = yield* VfsService.Service
    const sandbox = yield* Sandbox.Service
    const ast = yield* VfsAst.Service
    const ingest = yield* VfsIngest.Service
    const validation = yield* VfsValidation.Service
    const sync = yield* VfsSync.Service

    let _stats: IngestStats | null = null

    const init = Effect.fn("Kernel.init")(function* (workspaceRoot: string) {
      // Verify database is ready
      yield* db.executeRaw("SELECT 1")

      // Initialize sandbox
      yield* sandbox.init(workspaceRoot)

      // Ingest workspace files into VFS
      _stats = yield* ingest.ingestWorkspace(workspaceRoot)

      return _stats
    })

    const stats = () => _stats

    const isInitialized = () => _stats !== null

    return Service.of({ init, stats, isInitialized })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    VfsDatabase.node,
    VfsService.node,
    Sandbox.node,
    VfsAst.node,
    VfsIngest.node,
    VfsValidation.node,
    VfsSync.node,
  ],
})

/**
 * Convenience: combined layer that provides ALL kernel services.
 */
export const allLayers = Layer.merge(
  VfsDatabase.node.layer,
  Layer.merge(
    Sandbox.node.layer,
    Layer.merge(
      VfsAst.node.layer,
      Layer.merge(
        VfsIngest.node.layer,
        Layer.merge(
          VfsValidation.node.layer,
          Layer.merge(
            VfsSync.node.layer,
            Kernel.node.layer,
          ),
        ),
      ),
    ),
  ),
)
