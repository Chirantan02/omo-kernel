import { NodeFileSystem } from "@effect/platform-node"
import { dirname, isAbsolute, join, relative, resolve as pathResolve, sep } from "path"
import { realpathSync } from "fs"
import * as NFS from "fs/promises"
import { lookup } from "mime-types"
import { Context, Effect, FileSystem, Layer, Option, Schema } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { Glob } from "./util/glob"
import { serviceUse } from "./effect/service-use"
import { makeGlobalNode } from "./effect/app-node"
import { filesystem } from "./effect/app-node-platform"
import { Flag } from "./flag/flag"
import { VfsDatabase } from "./kernel/db"
import type { Interface as VfsDbInterface } from "./kernel/db"

export namespace FSUtil {
  export class FileSystemError extends Schema.TaggedErrorClass<FileSystemError>()("FileSystemError", {
    method: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }) {
    override get message() {
      const detail = this.cause instanceof Error ? this.cause.message : this.cause && String(this.cause)
      return `Filesystem operation failed: ${this.method}${detail ? `: ${detail}` : ""}`
    }
  }

  export type Error = PlatformError | FileSystemError

  export interface DirEntry {
    readonly name: string
    readonly type: "file" | "directory" | "symlink" | "other"
  }

  export interface Interface extends FileSystem.FileSystem {
    readonly isDir: (path: string) => Effect.Effect<boolean>
    readonly isFile: (path: string) => Effect.Effect<boolean>
    readonly existsSafe: (path: string) => Effect.Effect<boolean>
    readonly readFileStringSafe: (path: string) => Effect.Effect<string | undefined, Error>
    readonly readJson: (path: string) => Effect.Effect<unknown, Error>
    readonly writeJson: (path: string, data: unknown, mode?: number) => Effect.Effect<void, Error>
    readonly ensureDir: (path: string) => Effect.Effect<void, Error>
    readonly writeWithDirs: (path: string, content: string | Uint8Array, mode?: number) => Effect.Effect<void, Error>
    readonly readDirectoryEntries: (path: string) => Effect.Effect<DirEntry[], Error>
    readonly resolve: (path: string) => Effect.Effect<string>
    readonly findUp: (target: string, start: string, stop?: string) => Effect.Effect<string[], Error>
    readonly up: (options: { targets: string[]; start: string; stop?: string }) => Effect.Effect<string[], Error>
    readonly globUp: (pattern: string, start: string, stop?: string) => Effect.Effect<string[], Error>
    readonly glob: (pattern: string, options?: Glob.Options) => Effect.Effect<string[], Error>
    readonly globMatch: (pattern: string, filepath: string) => boolean
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/FileSystem") {}

  export const use = serviceUse(Service)

  const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const vfsEnabled = Flag.OPENCODE_VFS_ENABLED

      // ─── VFS path resolution ─────────────────────────────────
      // Resolve an absolute path to a VFS relative path by querying the
      // workspace root stored in vfs_meta during ingestion.
      const vfsResolveRelPath = (db: VfsDbInterface, absPath: string) =>
        Effect.gen(function* () {
          const normalized = absPath.replaceAll("\\", "/")
          const rootRow = yield* db.get("SELECT value FROM vfs_meta WHERE key = 'workspace_root'")
          if (!rootRow) return Option.none<string>()
          const workspaceRoot = (rootRow as Record<string, unknown>).value as string
          if (!normalized.startsWith(workspaceRoot)) return Option.none<string>()
          const rel = normalized.slice(workspaceRoot.length).replace(/^\//, "")
          return Option.some(rel)
        })

      // ─── VFS lookups ──────────────────────────────────────────
      const vfsReadRow = (db: VfsDbInterface, absPath: string) =>
        Effect.gen(function* () {
          const relOpt = yield* vfsResolveRelPath(db, absPath)
          if (Option.isNone(relOpt)) return Option.none<Record<string, unknown>>()
          return yield* Effect.gen(function* () {
            const row = yield* db.get(
              "SELECT content, content_text, is_binary FROM virtual_files WHERE path = ?",
              [relOpt.value],
            )
            if (!row) return Option.none<Record<string, unknown>>()
            return Option.some(row as Record<string, unknown>)
          })
        })

      const vfsStatRow = (db: VfsDbInterface, absPath: string) =>
        Effect.gen(function* () {
          const relOpt = yield* vfsResolveRelPath(db, absPath)
          if (Option.isNone(relOpt)) return Option.none<Record<string, unknown>>()
          return yield* Effect.gen(function* () {
            const row = yield* db.get(
              "SELECT path, size, is_binary, mime FROM virtual_files WHERE path = ?",
              [relOpt.value],
            )
            if (!row) return Option.none<Record<string, unknown>>()
            return Option.some(row as Record<string, unknown>)
          })
        })

      // ─── Wrapped read operations ─────────────────────────────

      const readFile = Effect.fn("FileSystem.readFile")(function* (path: string) {
        if (vfsEnabled) {
          const dbOpt = yield* Effect.serviceOption(VfsDatabase.Service)
          if (Option.isSome(dbOpt)) {
            const rowOpt = yield* vfsReadRow(dbOpt.value, path)
            if (Option.isSome(rowOpt)) {
              const r = rowOpt.value
              if ((r.is_binary as number) === 1 && r.content) {
                return r.content as Uint8Array
              }
              if (r.content_text) {
                return new TextEncoder().encode(r.content_text as string)
              }
            }
          }
        }
        return yield* fs.readFile(path)
      })

      const readFileString = Effect.fn("FileSystem.readFileString")(function* (path: string) {
        if (vfsEnabled) {
          const dbOpt = yield* Effect.serviceOption(VfsDatabase.Service)
          if (Option.isSome(dbOpt)) {
            const rowOpt = yield* vfsReadRow(dbOpt.value, path)
            if (Option.isSome(rowOpt)) {
              const r = rowOpt.value
              if ((r.is_binary as number) === 1) {
                return yield* Effect.fail(FileSystem.PlatformError({ reason: "NotFound", method: "readFileString", path }))
              }
              if (r.content_text) {
                return r.content_text as string
              }
            }
          }
        }
        return yield* fs.readFileString(path)
      })

      const stat = Effect.fn("FileSystem.stat")(function* (path: string) {
        if (vfsEnabled) {
          const dbOpt = yield* Effect.serviceOption(VfsDatabase.Service)
          if (Option.isSome(dbOpt)) {
            const rowOpt = yield* vfsStatRow(dbOpt.value, path)
            if (Option.isSome(rowOpt)) {
              const r = rowOpt.value
              return {
                type: "File" as const,
                size: BigInt(r.size as number),
                mtime: new Date(0),
                atime: new Date(0),
                birthtime: new Date(0),
                mode: 0o644,
                deviceId: 0,
                fileId: 0,
                ino: 0,
                nlink: 1,
                uid: 0,
                gid: 0,
                isDirectory: () => false,
                isFile: () => true,
              } satisfies FileSystem.File.Info
            }
          }
        }
        return yield* fs.stat(path)
      })

      const exists = Effect.fn("FileSystem.exists")(function* (path: string) {
        if (vfsEnabled) {
          const dbOpt = yield* Effect.serviceOption(VfsDatabase.Service)
          if (Option.isSome(dbOpt)) {
            const relOpt = yield* vfsResolveRelPath(dbOpt.value, path)
            if (Option.isSome(relOpt)) {
              const row = yield* dbOpt.value.get(
                "SELECT 1 FROM virtual_files WHERE path = ?",
                [relOpt.value],
              )
              if (row) return true
            }
          }
        }
        return yield* fs.exists(path)
      })

      const existsSafe = Effect.fn("FileSystem.existsSafe")(function* (path: string) {
        if (vfsEnabled) {
          const dbOpt = yield* Effect.serviceOption(VfsDatabase.Service)
          if (Option.isSome(dbOpt)) {
            const relOpt = yield* vfsResolveRelPath(dbOpt.value, path)
            if (Option.isSome(relOpt)) {
              const row = yield* dbOpt.value.get(
                "SELECT 1 FROM virtual_files WHERE path = ?",
                [relOpt.value],
              )
              if (row) return true
            }
          }
        }
        return yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))
      })

      const readFileStringSafe = Effect.fn("FileSystem.readFileStringSafe")(function* (path: string) {
        if (vfsEnabled) {
          const dbOpt = yield* Effect.serviceOption(VfsDatabase.Service)
          if (Option.isSome(dbOpt)) {
            const rowOpt = yield* vfsReadRow(dbOpt.value, path)
            if (Option.isSome(rowOpt)) {
              const r = rowOpt.value
              if ((r.is_binary as number) === 1) return undefined
              if (r.content_text) return r.content_text as string
            }
          }
        }
        return yield* fs.readFileString(path).pipe(
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
          Effect.catchReason("PlatformError", "PermissionDenied", () => Effect.succeed(undefined)),
        )
      })

      const isDir = Effect.fn("FileSystem.isDir")(function* (path: string) {
        if (vfsEnabled) {
          const dbOpt = yield* Effect.serviceOption(VfsDatabase.Service)
          if (Option.isSome(dbOpt)) {
            const relOpt = yield* vfsResolveRelPath(dbOpt.value, path)
            if (Option.isSome(relOpt)) {
              // Check if any virtual_files path starts with this directory prefix
              const prefix = relOpt.value.endsWith("/") ? relOpt.value : `${relOpt.value}/`
              const row = yield* dbOpt.value.get(
                "SELECT 1 FROM virtual_files WHERE path LIKE ? LIMIT 1",
                [`${prefix}%`],
              )
              if (row) return true
            }
          }
        }
        const info = yield* fs.stat(path).pipe(Effect.catch(() => Effect.void))
        return info?.type === "Directory"
      })

      const isFile = Effect.fn("FileSystem.isFile")(function* (path: string) {
        if (vfsEnabled) {
          const dbOpt = yield* Effect.serviceOption(VfsDatabase.Service)
          if (Option.isSome(dbOpt)) {
            const relOpt = yield* vfsResolveRelPath(dbOpt.value, path)
            if (Option.isSome(relOpt)) {
              const row = yield* dbOpt.value.get(
                "SELECT 1 FROM virtual_files WHERE path = ?",
                [relOpt.value],
              )
              if (row) return true
            }
          }
        }
        const info = yield* fs.stat(path).pipe(Effect.catch(() => Effect.void))
        return info?.type === "File"
      })

      // ─── Directory listing ───────────────────────────────────

      const readDirectoryEntries = Effect.fn("FileSystem.readDirectoryEntries")(function* (dirPath: string) {
        if (vfsEnabled) {
          const dbOpt = yield* Effect.serviceOption(VfsDatabase.Service)
          if (Option.isSome(dbOpt)) {
            const relOpt = yield* vfsResolveRelPath(dbOpt.value, dirPath)
            if (Option.isSome(relOpt)) {
              const prefix = relOpt.value.endsWith("/") ? relOpt.value : `${relOpt.value}/`
              const rows = yield* dbOpt.value.run(
                "SELECT path FROM virtual_files WHERE path LIKE ?",
                [`${prefix}%`],
              ) as Array<Record<string, unknown>>
              if (rows.length > 0) {
                const seen = new Set<string>()
                const entries: DirEntry[] = []
                for (const row of rows) {
                  const rel = (row.path as string).slice(prefix.length)
                  const firstSlash = rel.indexOf("/")
                  if (firstSlash === -1) {
                    // It's a file directly in this directory
                    if (!seen.has(rel)) {
                      seen.add(rel)
                      entries.push({ name: rel, type: "file" })
                    }
                  } else {
                    // It's in a subdirectory
                    const subdir = rel.slice(0, firstSlash)
                    if (!seen.has(subdir)) {
                      seen.add(subdir)
                      entries.push({ name: subdir, type: "directory" })
                    }
                  }
                }
                return entries
              }
            }
          }
        }
        return yield* Effect.tryPromise({
          try: async () => {
            const entries = await NFS.readdir(dirPath, { withFileTypes: true })
            return entries.map(
              (e): DirEntry => ({
                name: e.name,
                type: e.isDirectory() ? "directory" : e.isSymbolicLink() ? "symlink" : e.isFile() ? "file" : "other",
              }),
            )
          },
          catch: (cause) => new FileSystemError({ method: "readDirectoryEntries", cause }),
        })
      })

      // ─── Path resolution ─────────────────────────────────────

      const resolve = Effect.fn("FileSystem.resolve")(function* (path: string) {
        const resolved = pathResolve(windowsPath(path))
        return yield* fs.realPath(resolved).pipe(
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(resolved)),
          Effect.orDie,
        )
      })

      // ─── JSON operations ─────────────────────────────────────

      const readJson = Effect.fn("FileSystem.readJson")(function* (path: string) {
        const text = yield* readFileString(path)
        return yield* Effect.try({
          try: () => JSON.parse(text),
          catch: (cause) => new FileSystemError({ method: "readJson", cause }),
        })
      })

      const writeJson = Effect.fn("FileSystem.writeJson")(function* (path: string, data: unknown, mode?: number) {
        const content = JSON.stringify(data, null, 2)
        yield* fs.writeFileString(path, content)
        if (mode) yield* fs.chmod(path, mode)
      })

      const ensureDir = Effect.fn("FileSystem.ensureDir")(function* (path: string) {
        yield* fs.makeDirectory(path, { recursive: true }).pipe(
          // Bun on Windows can throw EEXIST here despite recursive mode.
          // https://github.com/oven-sh/bun/issues/21901
          Effect.catchIf(
            (error) => error.reason._tag === "AlreadyExists",
            (error) => isDir(path).pipe(Effect.flatMap((exists) => (exists ? Effect.void : Effect.fail(error)))),
          ),
        )
      })

      const writeWithDirs = Effect.fn("FileSystem.writeWithDirs")(function* (
        path: string,
        content: string | Uint8Array,
        mode?: number,
      ) {
        const write = typeof content === "string" ? fs.writeFileString(path, content) : fs.writeFile(path, content)

        yield* write.pipe(
          Effect.catchIf(
            (e) => e.reason._tag === "NotFound",
            () =>
              Effect.gen(function* () {
                yield* fs.makeDirectory(dirname(path), { recursive: true })
                yield* write
              }),
          ),
        )
        if (mode) yield* fs.chmod(path, mode)
      })

      // ─── Glob ────────────────────────────────────────────────

      const glob = Effect.fn("FileSystem.glob")(function* (pattern: string, options?: Glob.Options) {
        return yield* Effect.tryPromise({
          try: () => Glob.scan(pattern, options),
          catch: (cause) => new FileSystemError({ method: "glob", cause }),
        })
      })

      // ─── File discovery ──────────────────────────────────────

      const findUp = Effect.fn("FileSystem.findUp")(function* (target: string, start: string, stop?: string) {
        const result: string[] = []
        let current = start
        while (true) {
          const search = join(current, target)
          if (yield* exists(search)) result.push(search)
          if (stop === current) break
          const parent = dirname(current)
          if (parent === current) break
          current = parent
        }
        return result
      })

      const up = Effect.fn("FileSystem.up")(function* (options: { targets: string[]; start: string; stop?: string }) {
        const result: string[] = []
        let current = options.start
        while (true) {
          for (const target of options.targets) {
            const search = join(current, target)
            if (yield* exists(search)) result.push(search)
          }
          if (options.stop === current) break
          const parent = dirname(current)
          if (parent === current) break
          current = parent
        }
        return result
      })

      const globUp = Effect.fn("FileSystem.globUp")(function* (pattern: string, start: string, stop?: string) {
        const result: string[] = []
        let current = start
        while (true) {
          const matches = yield* glob(pattern, { cwd: current, absolute: true, include: "file", dot: true }).pipe(
            Effect.catch(() => Effect.succeed([] as string[])),
          )
          result.push(...matches)
          if (stop === current) break
          const parent = dirname(current)
          if (parent === current) break
          current = parent
        }
        return result
      })

      // ─── Virtual open (VFS-backed file handle) ──────────────

      const open = Effect.fn("FileSystem.open")(function* (path: string, options?: { flag?: string }) {
        if (vfsEnabled) {
          const dbOpt = yield* Effect.serviceOption(VfsDatabase.Service)
          if (Option.isSome(dbOpt)) {
            const relOpt = yield* vfsResolveRelPath(dbOpt.value, path)
            if (Option.isSome(relOpt)) {
              const row = yield* dbOpt.value.get(
                "SELECT content, content_text, size, is_binary FROM virtual_files WHERE path = ?",
                [relOpt.value],
              )
              if (row) {
                const r = row as Record<string, unknown>
                const size = Number(r.size ?? 0)
                let buffer: Uint8Array
                if ((r.is_binary as number) === 1 && r.content) {
                  buffer = r.content as Uint8Array
                } else if (r.content_text) {
                  buffer = new TextEncoder().encode(r.content_text as string)
                } else {
                  buffer = new Uint8Array(0)
                }
                return new VfsFileHandle(buffer)
              }
            }
          }
        }
        return yield* fs.open(path, options)
      })

      return Service.of({
        ...fs,
        readFile,
        readFileString,
        stat,
        exists,
        open,
        existsSafe,
        readFileStringSafe,
        isDir,
        isFile,
        readDirectoryEntries,
        resolve,
        readJson,
        writeJson,
        ensureDir,
        writeWithDirs,
        findUp,
        up,
        globUp,
        glob,
        globMatch: Glob.match,
      })
    }),
  )

  export const node = makeGlobalNode({ service: Service, layer: layer, deps: [filesystem, VfsDatabase.node] })

  /**
   * In-memory file handle backed by a VFS buffer returned from fs.open()
   * when the file is already loaded in the SQLite :memory: store.
   * Supports the same File.File interface subset used by ReadToolFileSystem:
   * .stat and .readAlloc().
   */
  export class VfsFileHandle {
    readonly buffer: Uint8Array
    private position = 0

    constructor(buffer: Uint8Array) {
      this.buffer = buffer
    }

    get stat(): Effect.Effect<{
      type: "File"
      size: bigint
      mtime: Date
      atime: Date
      birthtime: Date
      mode: number
      deviceId: number
      fileId: number
      ino: number
      nlink: number
      uid: number
      gid: number
      isDirectory: () => false
      isFile: () => true
    }> {
      return Effect.succeed({
        type: "File" as const,
        size: BigInt(this.buffer.length),
        mtime: new Date(0),
        atime: new Date(0),
        birthtime: new Date(0),
        mode: 0o644,
        deviceId: 0,
        fileId: 0,
        ino: 0,
        nlink: 1,
        uid: 0,
        gid: 0,
        isDirectory: () => false,
        isFile: () => true,
      })
    }

    readAlloc(length: number): Effect.Effect<Option.Option<Uint8Array>> {
      if (this.position >= this.buffer.length) {
        return Effect.succeed(Option.none())
      }
      const end = Math.min(this.position + length, this.buffer.length)
      const chunk = this.buffer.subarray(this.position, end)
      this.position = end
      return Effect.succeed(Option.some(chunk))
    }

    close: Effect.Effect<void> = Effect.void

    read(bytes?: Uint8Array, offset?: number, length?: number, position?: number): Effect.Effect<number> {
      if (bytes) {
        const source = position !== undefined ? this.buffer.subarray(position) : this.buffer
        const len = length ?? source.length
        const read = Math.min(len, source.length)
        bytes.set(source.subarray(0, read), offset ?? 0)
        return Effect.succeed(read)
      }
      return Effect.succeed(0)
    }

    readAllocChunk(length: number): Effect.Effect<Option.Option<Uint8Array>> {
      return this.readAlloc(length)
    }
  }

  // Pure helpers that don't need Effect (path manipulation, sync operations)
  export function mimeType(p: string): string {
    return lookup(p) || "application/octet-stream"
  }

  export function normalizePath(p: string): string {
    if (process.platform !== "win32") return p
    const resolved = pathResolve(windowsPath(p))
    try {
      return realpathSync.native(resolved)
    } catch {
      return resolved
    }
  }

  export function normalizePathPattern(p: string): string {
    if (process.platform !== "win32") return p
    if (p === "*") return p
    const match = p.match(/^(.*)[\\/]\*$/)
    if (!match) return normalizePath(p)
    const dir = /^[A-Za-z]:$/.test(match[1]) ? match[1] + "\\" : match[1]
    return join(normalizePath(dir), "*")
  }

  export function resolve(p: string): string {
    const resolved = pathResolve(windowsPath(p))
    try {
      return normalizePath(realpathSync(resolved))
    } catch (e: any) {
      if (e?.code === "ENOENT") return normalizePath(resolved)
      throw e
    }
  }

  export function windowsPath(p: string): string {
    if (process.platform !== "win32") return p
    return p
      .replace(/^\/([a-zA-Z]):(?:[\\/]|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
      .replace(/^\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
      .replace(/^\/cygdrive\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
      .replace(/^\/mnt\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
  }

  export function overlaps(a: string, b: string) {
    return contains(a, b) || contains(b, a)
  }

  export function contains(parent: string, child: string) {
    const result = relative(parent, child)
    return result === "" || (!isAbsolute(result) && result !== ".." && !result.startsWith(`..${sep}`))
  }
}
