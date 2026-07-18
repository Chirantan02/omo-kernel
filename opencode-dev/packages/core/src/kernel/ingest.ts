/**
 * Kernel: Bootstrap ingestion — loads the workspace into the VFS on startup.
 *
 * Phase 3: The RAM-Load
 *   - Recursively scan the workspace directory
 *   - Skip binaries and files >500KB
 *   - Load code files into virtual_files table
 *   - Parse AST to populate symbols and dependencies tables
 */
export * as VfsIngest from "./ingest"

import { Context, Effect, Layer } from "effect"
import { readdir, stat as fsStat } from "fs/promises"
import { join, relative } from "path"
import { existsSync } from "fs"
import { readFileSync } from "fs"
import { makeGlobalNode } from "../effect/app-node"
import { VfsDatabase } from "./db"
import { Sandbox } from "./sandbox"
import { Location } from "../location"
import { FSUtil } from "../fs-util"
import { VfsAst } from "./ast"

// ─── Constants ───────────────────────────────────────────────

const MAX_FILE_BYTES = 500 * 1024
const IGNORE_DIRS = new Set([
  "node_modules", ".git", ".svn", ".hg",
  "dist", "build", ".next", ".nuxt",
  "target", "out", ".turbo", ".cache",
  "__pycache__", ".venv", "venv", ".tox",
  "coverage", ".nyc_output",
])
const IGNORE_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico",
  ".woff", ".woff2", ".ttf", ".eot",
  ".zip", ".tar", ".gz", ".7z", ".rar",
  ".exe", ".dll", ".so", ".dylib", ".wasm",
  ".mp3", ".mp4", ".avi", ".mov",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx",
  ".o", ".a", ".lib", ".obj",
  ".pyc", ".pyo",
])

// ─── Service Interface ───────────────────────────────────────

export interface IngestStats {
  totalFiles: number
  skippedLarge: number
  skippedBinary: number
  loaded: number
  symbolsExtracted: number
  durationMs: number
}

export interface Interface {
  /** Full workspace ingestion */
  readonly ingestWorkspace: (workspaceRoot: string) => Effect.Effect<IngestStats, Error>
  /** Ingest a single file into VFS */
  readonly ingestFile: (absPath: string) => Effect.Effect<void, Error>
  /** Check if ingestion is complete */
  readonly isComplete: () => boolean
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/kernel/VfsIngest") {}

// ─── Layer ───────────────────────────────────────────────────

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = yield* VfsDatabase.Service
    const sandbox = yield* Sandbox.Service
    const location = yield* Location.Service
    const ast = yield* VfsAst.Service
    let _complete = false

    const shouldSkip = (name: string): boolean => {
      if (IGNORE_DIRS.has(name)) return true
      if (name.startsWith(".") && name !== ".") return true // hidden files/dirs
      return false
    }

    const isCodeExtension = (filePath: string): boolean => {
      const codeExts = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|vue|svelte|astro|py|rs|go|java|rb|php|swift|kt|css|scss|less|html|json|yaml|yml|toml|md|sql|graphql|prisma|sh|bash|zsh|fish)$/
      return codeExts.test(filePath)
    }

    const scanDir = Effect.fnUntraced(function* (
      dirPath: string,
      workspaceRoot: string,
      stats: IngestStats,
    ): Effect.Effect<void, Error> {
      let entries: string[]
      try {
        entries = yield* Effect.tryPromise({
          try: async () => {
            const items = await readdir(dirPath, { withFileTypes: true })
            return items.map((item) => item.name)
          },
          catch: () => [],
        })
      } catch {
        return // Permission denied, etc.
      }

      for (const name of entries) {
        if (shouldSkip(name)) continue

        const fullPath = join(dirPath, name)

        try {
          const info = yield* Effect.tryPromise({
            try: async () => await fsStat(fullPath),
            catch: () => null,
          })
          if (!info) continue

          if (info.isDirectory()) {
            yield* scanDir(fullPath, workspaceRoot, stats)
            continue
          }

          if (!info.isFile()) continue

          stats.totalFiles++

          // Size guard
          if (info.size > MAX_FILE_BYTES) {
            stats.skippedLarge++
            continue
          }

          // Extension guard
          const ext = name.toLowerCase().split(".").pop()
          if (ext && IGNORE_EXTENSIONS.has(`.${ext}`)) {
            stats.skippedBinary++
            continue
          }

          // Read and load into VFS
          const relPath = relative(workspaceRoot, fullPath).replaceAll("\\", "/")
          const content = yield* Effect.tryPromise({
            try: () => readFileSync(fullPath),
            catch: () => null,
          })
          if (!content) continue

          const isBinary = content.includes(0)
          const contentText = isBinary ? null : new TextDecoder("utf-8", { fatal: false }).decode(content)
          const now = Date.now()
          const mime = isCodeExtension(fullPath) ? `text/${ext}` : "text/plain"

          yield* db.exec(
            `INSERT OR IGNORE INTO virtual_files (path, content, content_text, mime, size, is_binary, is_dirty, is_synced, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?)`,
            [relPath, isBinary ? content : null, contentText, mime, content.length, isBinary ? 1 : 0, now, now],
          )
          stats.loaded++

          // Write to sandbox as well
          yield* sandbox.write(fullPath, content)

          // AST scan for code files
          if (contentText) {
            yield* ast.scanAndPersist(relPath, contentText)
            stats.symbolsExtracted++
          }
        } catch {
          continue // Skip unreadable files
        }
      }
    })

    const ingestWorkspace = Effect.fn("VfsIngest.ingestWorkspace")(function* (workspaceRoot: string) {
      const start = Date.now()
      const stats: IngestStats = {
        totalFiles: 0,
        skippedLarge: 0,
        skippedBinary: 0,
        loaded: 0,
        symbolsExtracted: 0,
        durationMs: 0,
      }

      if (!existsSync(workspaceRoot)) {
        _complete = true
        stats.durationMs = Date.now() - start
        return stats
      }

      // Initialize sandbox
      yield* sandbox.init(workspaceRoot)

      // Store the workspace root in VFS meta for path resolution
      yield* db.exec("INSERT OR REPLACE INTO vfs_meta (key, value) VALUES ('workspace_root', ?)", [workspaceRoot.replaceAll("\\", "/")])

      // Scan workspace
      yield* scanDir(workspaceRoot, workspaceRoot, stats)
      _complete = true
      stats.durationMs = Date.now() - start

      return stats
    })

    const ingestFile = Effect.fn("VfsIngest.ingestFile")(function* (absPath: string) {
      const workspaceRoot = location.directory
      const relPath = relative(workspaceRoot, absPath).replaceAll("\\", "/")

      const content = yield* Effect.tryPromise({
        try: () => readFileSync(absPath),
        catch: () => null,
      })
      if (!content) return

      const isBinary = content.includes(0)
      const contentText = isBinary ? null : new TextDecoder("utf-8", { fatal: false }).decode(content)
      const now = Date.now()

      yield* db.exec(
        `INSERT OR REPLACE INTO virtual_files (path, content, content_text, mime, size, is_binary, is_dirty, is_synced, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?)`,
        [relPath, isBinary ? content : null, contentText, "text/plain", content.length, isBinary ? 1 : 0, now, now],
      )

      if (contentText) {
        yield* ast.scanAndPersist(relPath, contentText)
      }
    })

    const isComplete = () => _complete

    return Service.of({ ingestWorkspace, ingestFile, isComplete })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [VfsDatabase.node, Sandbox.node, Location.node, FSUtil.node, VfsAst.node],
})
