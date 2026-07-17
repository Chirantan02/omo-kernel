/**
 * Kernel: Virtual File System service.
 *
 * The VFS decorates the real FSUtil.Service with an in-memory caching
 * layer backed by the VFS SQLite database. Reads check the virtual_files
 * table first; writes go to the database (and optionally the sandbox).
 *
 * This is the SSD bypass: tools read/write through VFS without touching
 * the physical disk until an explicit sync flush.
 *
 * Architecture:
 *   Tool → FileMutation → FSUtil.Service → VFS (SQLite :memory:) → [Real FS fallback]
 *                                                                    → [Sandbox /dev/shm mirror]
 */
export * as VfsService from "./vfs"

import { Context, Effect, Layer } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { Location } from "../location"
import { VfsDatabase } from "./db"
import { Sandbox } from "./sandbox"
import { FSUtil } from "../fs-util"
import path from "path"

// ─── Constants ───────────────────────────────────────────────

const MAX_FILE_BYTES = 500 * 1024 // 500 KiB — larger files bypass VFS
const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".svg",
  ".woff", ".woff2", ".ttf", ".eot",
  ".zip", ".tar", ".gz", ".7z", ".rar",
  ".exe", ".dll", ".so", ".dylib", ".wasm",
  ".mp3", ".mp4", ".avi", ".mov", ".mkv",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx",
  ".o", ".a", ".lib", ".obj",
  ".pyc", ".pyo",
])

// ─── VFS Entry ───────────────────────────────────────────────

export interface VfsEntry {
  path: string
  content: string | null
  mime: string
  size: number
  isDirty: boolean
  isBinary: boolean
}

// ─── Service Interface ───────────────────────────────────────

export interface Interface {
  /** Check if a path is managed by the VFS */
  readonly isManaged: (absPath: string) => Effect.Effect<boolean>
  /** Get a file from VFS (falls back to real FS on miss) */
  readonly readFile: (absPath: string) => Effect.Effect<VfsEntry | undefined, Error>
  /** Write a file to VFS (marks dirty) */
  readonly writeFile: (absPath: string, content: string | Uint8Array) => Effect.Effect<VfsEntry, Error>
  /** Read file content as string from VFS */
  readonly readFileString: (absPath: string) => Effect.Effect<string | undefined, Error>
  /** Remove a file from VFS */
  readonly removeFile: (absPath: string) => Effect.Effect<boolean, Error>
  /** Check if a path exists in VFS (not physical FS) */
  readonly exists: (absPath: string) => Effect.Effect<boolean>
  /** List all managed files */
  readonly listFiles: () => Effect.Effect<string[]>
  /** Get all dirty files */
  readonly listDirty: () => Effect.Effect<VfsEntry[]>
  /** Mark a file as clean (after sync) */
  readonly markClean: (absPath: string) => Effect.Effect<void>
  /** Search VFS files by content (LIKE or regex) */
  readonly grep: (pattern: string, opts?: { path?: string; include?: string; limit?: number }) => Effect.Effect<GrepMatch[]>
  /** Glob files in VFS by pattern */
  readonly glob: (pattern: string, opts?: { path?: string; limit?: number }) => Effect.Effect<string[]>
}

export interface GrepMatch {
  path: string
  line: number
  lineContent: string
  column: number
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/kernel/VfsService") {}

// ─── Helpers ─────────────────────────────────────────────────

function isBinaryExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase()
  return BINARY_EXTENSIONS.has(ext)
}

function isBinaryContent(content: Uint8Array): boolean {
  if (content.length === 0) return false
  let nonPrintable = 0
  for (const byte of content) {
    if (byte === 0) return true
    if (byte < 9 || (byte > 13 && byte < 32)) nonPrintable++
  }
  return nonPrintable / content.length > 0.3
}

function detectMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  const mimeMap: Record<string, string> = {
    ".ts": "text/typescript",
    ".tsx": "text/typescript-jsx",
    ".js": "text/javascript",
    ".jsx": "text/javascript-jsx",
    ".json": "application/json",
    ".md": "text/markdown",
    ".css": "text/css",
    ".html": "text/html",
    ".yaml": "text/yaml",
    ".yml": "text/yaml",
    ".toml": "text/toml",
    ".rs": "text/rust",
    ".py": "text/python",
    ".go": "text/go",
    ".java": "text/java",
    ".c": "text/c",
    ".cpp": "text/cpp",
    ".h": "text/c",
    ".hpp": "text/cpp",
    ".rb": "text/ruby",
    ".php": "text/php",
    ".swift": "text/swift",
    ".kt": "text/kotlin",
    ".sh": "text/shell",
    ".bash": "text/shell",
    ".zsh": "text/shell",
    ".fish": "text/shell",
    ".sql": "text/sql",
    ".graphql": "text/graphql",
    ".svelte": "text/svelte",
    ".vue": "text/vue",
    ".astro": "text/astro",
    ".prisma": "text/prisma",
    ".env": "text/plain",
    ".gitignore": "text/plain",
    ".dockerignore": "text/plain",
    ".editorconfig": "text/plain",
  }
  return mimeMap[ext] ?? "text/plain"
}

// ─── Layer ───────────────────────────────────────────────────

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = yield* VfsDatabase.Service
    const realFs = yield* FSUtil.Service
    const location = yield* Location.Service
    const sandbox = yield* Sandbox.Service
    const workspaceRoot = location.directory

    /** Resolve an absolute path relative to the workspace */
    const resolve = (input: string): string => {
      if (path.isAbsolute(input)) return input
      return path.resolve(workspaceRoot, input)
    }

    /** Make a relative path from workspace root */
    const relativeOf = (absPath: string): string => {
      return path.relative(workspaceRoot, absPath).replaceAll("\\", "/")
    }

    const isManaged = Effect.fn("VfsService.isManaged")(function* (absPath: string) {
      const rel = relativeOf(absPath)
      if (rel.startsWith("..") || path.isAbsolute(rel)) return false
      const row = yield* db.get("SELECT id FROM virtual_files WHERE path = ?", [rel])
      return row !== undefined
    })

    const readFile = Effect.fn("VfsService.readFile")(function* (absPath: string) {
      const resolved = resolve(absPath)
      const rel = relativeOf(resolved)

      // First check VFS
      const row = yield* db.get(
        "SELECT id, path, content, content_text, mime, size, is_binary, is_dirty FROM virtual_files WHERE path = ?",
        [rel],
      )
      if (row) {
        const r = row as Record<string, unknown>
        return {
          path: r.path as string,
          content: r.content_text as string | null,
          mime: r.mime as string,
          size: r.size as number,
          isDirty: (r.is_dirty as number) === 1,
          isBinary: (r.is_binary as number) === 1,
        } satisfies VfsEntry
      }

      // Fall back to real FS
      const exists = yield* realFs.exists(resolved).pipe(Effect.orElseSucceed(() => false))
      if (!exists) return undefined

      const info = yield* realFs.stat(resolved).pipe(Effect.catch(() => Effect.void))
      if (!info || info.type !== "File") return undefined

      // Skip large files and binaries for VFS caching
      const isBin = isBinaryExtension(resolved)
      if (isBin || Number(info.size) > MAX_FILE_BYTES) {
        // Store a stub entry
        const now = Date.now()
        yield* db.exec(
          `INSERT OR REPLACE INTO virtual_files (path, mime, size, is_binary, is_dirty, is_synced, created_at, updated_at)
           VALUES (?, ?, ?, 1, 0, 1, ?, ?)`,
          [rel, detectMime(resolved), Number(info.size), now, now],
        )
        return {
          path: rel,
          content: null,
          mime: detectMime(resolved),
          size: Number(info.size),
          isDirty: false,
          isBinary: true,
        }
      }

      // Read from real FS and cache in VFS
      const content = yield* realFs.readFile(resolved).pipe(Effect.catch(() => Effect.void))
      if (!content) return undefined

      const contentArray = content instanceof Uint8Array ? content : new Uint8Array(content)
      const isBinaryCheck = isBinaryContent(contentArray)
      const text = isBinaryCheck ? null : new TextDecoder("utf-8", { fatal: false }).decode(contentArray)
      const now = Date.now()

      yield* db.exec(
        `INSERT OR REPLACE INTO virtual_files (path, content, content_text, mime, size, is_binary, is_dirty, is_synced, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?)`,
        [rel, isBinaryCheck ? contentArray : null, text, detectMime(resolved), contentArray.length, isBinaryCheck ? 1 : 0, now, now],
      )

      return {
        path: rel,
        content: text,
        mime: detectMime(resolved),
        size: contentArray.length,
        isDirty: false,
        isBinary: isBinaryCheck,
      } satisfies VfsEntry
    })

    const writeFile = Effect.fn("VfsService.writeFile")(function* (absPath: string, content: string | Uint8Array) {
      const resolved = resolve(absPath)
      const rel = relativeOf(resolved)
      const isBin = isBinaryExtension(resolved)
      const now = Date.now()

      let contentBytes: Uint8Array
      let contentText: string | null
      let isBinaryCheck: boolean

      if (typeof content === "string") {
        contentBytes = new TextEncoder().encode(content)
        contentText = content
        isBinaryCheck = false
      } else {
        contentBytes = content
        contentText = isBinaryContent(contentBytes) ? null : new TextDecoder("utf-8", { fatal: false }).decode(contentBytes)
        isBinaryCheck = contentText === null
      }

      yield* db.exec(
        `INSERT OR REPLACE INTO virtual_files (path, content, content_text, mime, size, is_binary, is_dirty, is_synced, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
        [rel, isBinaryCheck ? contentBytes : null, contentText, detectMime(resolved), contentBytes.length, isBinaryCheck ? 1 : 0, now, now],
      )

      // Write-through to sandbox
      yield* sandbox.write(resolved, content)

      return {
        path: rel,
        content: contentText,
        mime: detectMime(resolved),
        size: contentBytes.length,
        isDirty: true,
        isBinary: isBinaryCheck,
      } satisfies VfsEntry
    })

    const readFileString = Effect.fn("VfsService.readFileString")(function* (absPath: string) {
      const entry = yield* readFile(absPath)
      return entry?.content ?? undefined
    })

    const removeFile = Effect.fn("VfsService.removeFile")(function* (absPath: string) {
      const resolved = resolve(absPath)
      const rel = relativeOf(resolved)
      const result = yield* db.exec("DELETE FROM virtual_files WHERE path = ?", [rel])
      yield* db.exec("DELETE FROM symbols WHERE file_id NOT IN (SELECT id FROM virtual_files)")
      yield* db.exec("DELETE FROM dependencies WHERE file_id NOT IN (SELECT id FROM virtual_files)")
      return result > 0
    })

    const exists = Effect.fn("VfsService.exists")(function* (absPath: string) {
      const resolved = resolve(absPath)
      const rel = relativeOf(resolved)
      const row = yield* db.get("SELECT 1 FROM virtual_files WHERE path = ?", [rel])
      return row !== undefined
    })

    const listFiles = Effect.fn("VfsService.listFiles")(function* () {
      const rows = yield* db.run("SELECT path FROM virtual_files ORDER BY path")
      return (rows as Array<Record<string, unknown>>).map((r) => r.path as string)
    })

    const listDirty = Effect.fn("VfsService.listDirty")(function* () {
      const rows = yield* db.run(
        "SELECT path, content_text, mime, size, is_binary FROM virtual_files WHERE is_dirty = 1",
      )
      return (rows as Array<Record<string, unknown>>).map(
        (r) =>
          ({
            path: r.path as string,
            content: r.content_text as string | null,
            mime: r.mime as string,
            size: r.size as number,
            isDirty: true,
            isBinary: (r.is_binary as number) === 1,
          }) satisfies VfsEntry,
      )
    })

    const markClean = Effect.fn("VfsService.markClean")(function* (absPath: string) {
      const resolved = resolve(absPath)
      const rel = relativeOf(resolved)
      yield* db.exec("UPDATE virtual_files SET is_dirty = 0, is_synced = 1 WHERE path = ?", [rel])
    })

    const grep = Effect.fn("VfsService.grep")(function* (
      pattern: string,
      opts?: { path?: string; include?: string; limit?: number },
    ) {
      const limit = opts?.limit ?? 200
      const pathFilter = opts?.path ? `${relativeOf(resolve(opts.path))}%` : "%"
      const includeFilter = opts?.include ? opts.include.replace("*", "%") : "%"

      // Use SQL LIKE for simple patterns, fallback to JS regex for complex
      const rows = yield* db.run(
        `SELECT vf.path, vf.content_text, vf.is_binary
         FROM virtual_files vf
         WHERE vf.content_text IS NOT NULL
           AND vf.is_binary = 0
           AND vf.path LIKE ?
           AND vf.path LIKE ?
         LIMIT ?`,
        [pathFilter, includeFilter, limit * 5],
      )

      const results: GrepMatch[] = []
      let regex: RegExp
      try {
        regex = new RegExp(pattern, "gmi")
      } catch {
        // Fall back to LIKE search
        const likePattern = `%${pattern}%`
        const likeRows = yield* db.run(
          `SELECT path, content_text FROM virtual_files
           WHERE content_text IS NOT NULL AND is_binary = 0
             AND content_text LIKE ?
             AND path LIKE ?
             AND path LIKE ?
           LIMIT ?`,
          [likePattern, pathFilter, includeFilter, limit],
        )
        for (const row of likeRows as Array<Record<string, unknown>>) {
          results.push({
            path: row.path as string,
            line: 1,
            lineContent: pattern,
            column: 0,
          })
        }
        return results
      }

      for (const row of rows as Array<Record<string, unknown>>) {
        if (results.length >= limit) break
        const text = row.content_text as string
        if (!text) continue
        const lines = text.split("\n")
        for (let i = 0; i < lines.length && results.length < limit; i++) {
          const match = regex.exec(lines[i])
          if (match) {
            results.push({
              path: row.path as string,
              line: i + 1,
              lineContent: lines[i].length > 2000 ? lines[i].slice(0, 2000) + "..." : lines[i],
              column: match.index,
            })
          }
        }
      }

      return results
    })

    const globCache = new Map<string, string[]>()

    const glob = Effect.fn("VfsService.glob")(function* (pattern: string, opts?: { path?: string; limit?: number }) {
      const limit = opts?.limit ?? 5000
      const cacheKey = `${pattern}:${opts?.path ?? ""}`
      const cached = globCache.get(cacheKey)
      if (cached) return cached.slice(0, limit)

      const sqlPattern = pattern
        .replace(/\*\*\/?/g, "%")
        .replace(/\*/g, "%")
        .replace(/\?/g, "_")

      const pathFilter = opts?.path ? `${relativeOf(resolve(opts.path))}%` : "%"

      const rows = yield* db.run(
        "SELECT path FROM virtual_files WHERE path LIKE ? AND path LIKE ? LIMIT ?",
        [sqlPattern, pathFilter, limit],
      )

      const paths = (rows as Array<Record<string, unknown>>).map((r) => r.path as string)
      globCache.set(cacheKey, paths)
      return paths
    })

    return Service.of({
      isManaged,
      readFile,
      writeFile,
      readFileString,
      removeFile,
      exists,
      listFiles,
      listDirty,
      markClean,
      grep,
      glob,
    })
  }),
)

export const node = makeLocationNode({
  name: "kernel/vfs",
  layer,
  deps: [VfsDatabase.node, FSUtil.node, Location.node, Sandbox.node],
})
