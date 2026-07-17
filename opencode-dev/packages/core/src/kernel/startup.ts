/**
 * Kernel: Session startup integration.
 *
 * This module provides a startup hook that initializes the VFS kernel
 * when a workspace session begins. It's designed to be called from
 * the session runner or workspace initialization code.
 */
export * as VfsStartup from "./startup"

import { Effect, Layer } from "effect"
import { Flag } from "../flag/flag"
import { Location } from "../location"
import { Kernel } from "./index"

/**
 * Initialize the VFS kernel for the given workspace location.
 * Returns true if VFS was initialized, false if disabled or failed.
 */
export const initializeForLocation = Effect.fn("VfsStartup.initializeForLocation")(function* (
  loc: Location.Ref,
) {
  if (!Flag.OPENCODE_VFS_ENABLED) {
    Effect.logDebug("VFS disabled (set OPENCODE_VFS_ENABLED=true)")
    return false
  }

  const kernel = yield* Kernel.Service
  const dir = loc.directory

  if (kernel.isInitialized()) {
    Effect.logDebug("VFS already initialized for", dir)
    return true
  }

  Effect.logInfo(`VFS: Initializing kernel for workspace: ${dir}`)
  const start = Date.now()

  const stats = yield* kernel.init(dir).pipe(
    Effect.catch((err) => {
      Effect.logError("VFS: Kernel init failed", { error: String(err) })
      return Effect.succeed(null as never)
    }),
  )

  if (stats) {
    const elapsed = Date.now() - start
    Effect.logInfo(
      `VFS: Initialized in ${elapsed}ms — ` +
      `${stats.loaded} files loaded, ` +
      `${stats.symbolsExtracted} files AST-scanned, ` +
      `${stats.skippedLarge} large skipped, ` +
      `${stats.skippedBinary} binary skipped`,
    )
    return true
  }

  return false
})

/**
 * Layer that auto-initializes VFS when Location is available.
 * Use this in the session runner's dependency tree.
 */
export const autoInitLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const location = yield* Location.Service
    yield* initializeForLocation(location)
  }),
)
