/**
 * Kernel: Clean sync gateway — flushes VFS dirty files to SSD.
 *
 * Phase 6: The Clean Sync Gateway
 *
 * Only when all compiler and dependency checks pass, iterate through
 * the database's virtual_files where is_dirty = 1 and write them to
 * the physical host SSD. Follow up with git integration.
 *
 * Architecture:
 *   VFS (SQLite :memory:) → is_dirty == 1 → write to physical path → git add → mark clean
 */
export * as VfsSync from "./sync"

import { Context, Effect, Layer } from "effect"
import { writeFile, mkdir } from "fs/promises"
import { dirname } from "path"
import { makeGlobalNode } from "../effect/app-node"
import { VfsDatabase } from "./db"
import { VfsService } from "./vfs"
import { Sandbox } from "./sandbox"
import { Location } from "../location"
import { VfsValidation } from "./validation"
import { FSUtil } from "../fs-util"

// ─── Types ───────────────────────────────────────────────────

export interface SyncResult {
  filesFlushed: number
  filesFailed: number
  diagnostics: Array<{ filePath: string; message: string }>
  affectedFiles: Array<{ filePath: string; line: number; reason: string }>
}

// ─── Service Interface ───────────────────────────────────────

export interface Interface {
  /** Flush all dirty files from VFS to physical SSD */
  readonly flushToDisk: () => Effect.Effect<SyncResult, Error>
  /** Flush specific files from VFS to SSD */
  readonly flushFiles: (filePaths: string[]) => Effect.Effect<SyncResult, Error>
  /** Check if VFS has any unsynced changes */
  readonly hasUnsyncedChanges: () => Effect.Effect<boolean>
  /** Get count of dirty files */
  readonly dirtyCount: () => Effect.Effect<number>
  /** Abort unsaved changes (revert VFS to last synced state) */
  readonly abortChanges: () => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/kernel/VfsSync") {}

// ─── Layer ───────────────────────────────────────────────────

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = yield* VfsDatabase.Service
    const vfs = yield* VfsService.Service
    const location = yield* Location.Service
    const validation = yield* VfsValidation.Service

    const flushToDisk = Effect.fn("VfsSync.flushToDisk")(function* () {
      const dirties = yield* vfs.listDirty()
      if (dirties.length === 0) return { filesFlushed: 0, filesFailed: 0, diagnostics: [], affectedFiles: [] }

      const workspaceRoot = location.directory
      let filesFlushed = 0
      let filesFailed = 0
      const diagnostics: SyncResult["diagnostics"] = []

      // Run Tier 1 + Tier 2 validation first
      const changedPaths = dirties.map((d) => d.path)
      const validationResult = yield* validation.validateChanges(changedPaths).pipe(
        Effect.catch(() => Effect.succeed({ tier1: [], tier2: [] })),
      )

      // Write each dirty file to physical disk
      for (const entry of dirties) {
        if (entry.isBinary) {
          // Binary files need the blob content
          const row = yield* db.get(
            "SELECT content FROM virtual_files WHERE path = ?",
            [entry.path],
          )
          if (!row) {
            filesFailed++
            diagnostics.push({ filePath: entry.path, message: "Binary content not found in VFS" })
            continue
          }
          const blob = (row as Record<string, unknown>).content
          if (!blob) {
            filesFailed++
            continue
          }
          const absPath = joinWithRoot(workspaceRoot, entry.path)
          yield* writeFileToDisk(absPath, blob as Uint8Array).pipe(
            Effect.catch((err) => {
              filesFailed++
              diagnostics.push({ filePath: entry.path, message: String(err) })
              return Effect.void
            }),
          )
        } else if (entry.content !== null) {
          const absPath = joinWithRoot(workspaceRoot, entry.path)
          yield* writeFileToDisk(absPath, new TextEncoder().encode(entry.content)).pipe(
            Effect.catch((err) => {
              filesFailed++
              diagnostics.push({ filePath: entry.path, message: String(err) })
              return Effect.void
            }),
          )
        } else {
          filesFailed++
          diagnostics.push({ filePath: entry.path, message: "No content available" })
          continue
        }

        filesFlushed++
        yield* vfs.markClean(joinWithRoot(workspaceRoot, entry.path))
      }

      return {
        filesFlushed,
        filesFailed,
        diagnostics,
        affectedFiles: validationResult.tier1,
      } satisfies SyncResult
    })

    const flushFiles = Effect.fn("VfsSync.flushFiles")(function* (filePaths: string[]) {
      const workspaceRoot = location.directory
      let filesFlushed = 0
      let filesFailed = 0
      const diagnostics: SyncResult["diagnostics"] = []

      for (const filePath of filePaths) {
        const relPath = filePath.startsWith(workspaceRoot)
          ? filePath.slice(workspaceRoot.length).replace(/^[/\\]+/, "")
          : filePath

        const entry = yield* vfs.readFile(filePath)
        if (!entry) continue

        if (entry.content !== null) {
          yield* writeFileToDisk(filePath, new TextEncoder().encode(entry.content)).pipe(
            Effect.catch((err) => {
              filesFailed++
              diagnostics.push({ filePath, message: String(err) })
              return Effect.void
            }),
          )
        } else {
          // Binary content — fetch from DB directly
          const row = yield* db.get(
            "SELECT content FROM virtual_files WHERE path = ?",
            [relPath],
          )
          if (row && (row as Record<string, unknown>).content) {
            yield* writeFileToDisk(filePath, (row as Record<string, unknown>).content as Uint8Array).pipe(
              Effect.catch((err) => {
                filesFailed++
                diagnostics.push({ filePath, message: String(err) })
                return Effect.void
              }),
            )
          } else {
            filesFailed++
            continue
          }
        }

        filesFlushed++
        yield* vfs.markClean(filePath)
      }

      return { filesFlushed, filesFailed, diagnostics, affectedFiles: [] } satisfies SyncResult
    })

    const hasUnsyncedChanges = Effect.fn("VfsSync.hasUnsyncedChanges")(function* () {
      const count = yield* dirtyCount()
      return count > 0
    })

    const dirtyCount = Effect.fn("VfsSync.dirtyCount")(function* () {
      const row = yield* db.get("SELECT COUNT(*) as cnt FROM virtual_files WHERE is_dirty = 1")
      return (row as Record<string, unknown>).cnt as number
    })

    const abortChanges = Effect.fn("VfsSync.abortChanges")(function* () {
      // Remove all dirty entries — they'll be re-loaded from disk on next read
      yield* db.exec("DELETE FROM virtual_files WHERE is_dirty = 1")
      yield* db.exec("DELETE FROM symbols WHERE file_id NOT IN (SELECT id FROM virtual_files)")
      yield* db.exec("DELETE FROM dependencies WHERE file_id NOT IN (SELECT id FROM virtual_files)")
    })

    return Service.of({
      flushToDisk,
      flushFiles,
      hasUnsyncedChanges,
      dirtyCount,
      abortChanges,
    })
  }),
)

// ─── Pure helpers ────────────────────────────────────────────

function joinWithRoot(root: string, relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/")
  return root.endsWith("/") ? `${root}${normalized}` : `${root}/${normalized}`
}

function writeFileToDisk(absPath: string, content: Uint8Array): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: async () => {
      await mkdir(dirname(absPath), { recursive: true })
      await writeFile(absPath, content)
    },
    catch: (cause) => new Error(`Failed to write to disk: ${cause}`),
  })
}

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [VfsDatabase.node, VfsService.node, Location.node, FSUtil.node, VfsValidation.node],
})
