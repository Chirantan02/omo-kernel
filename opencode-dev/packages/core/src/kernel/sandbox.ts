/**
 * Kernel: Shared-memory sandbox directory (/dev/shm/opencode-sandbox/).
 *
 * This module mounts a mirror of the workspace directory tree inside
 * /dev/shm (on Linux/WSL) or uses a temp directory on other platforms.
 * Files are written here during the session and flushed to SSD on sync.
 *
 * This is the "write-through cache": VFS writes go to RAM (SQLite) AND
 * to the sandbox simultaneously. Compilers and LSP run against the sandbox
 * path, avoiding SSD I/O for intermediate compilation steps.
 */
export * as Sandbox from "./sandbox"

import { Context, Effect, Layer } from "effect"
import { mkdir, writeFile, readFile, unlink, rm, stat } from "fs/promises"
import { existsSync, mkdirSync } from "fs"
import { join, dirname, sep } from "path"
import { homedir, tmpdir } from "os"
import { makeGlobalNode } from "../effect/app-node"

// ─── Service Interface ───────────────────────────────────────

export interface Interface {
  /** Root path of the sandbox directory */
  readonly root: string
  /** Initialize the sandbox (create root, set up mirrors) */
  readonly init: (workspaceRoot: string) => Effect.Effect<void, Error>
  /** Get the sandbox path for a given absolute workspace path */
  readonly resolve: (absPath: string) => string
  /** Write a file to the sandbox (creates parent dirs) */
  readonly write: (absPath: string, content: string | Uint8Array) => Effect.Effect<void, Error>
  /** Read a file from the sandbox */
  readonly read: (absPath: string) => Effect.Effect<Uint8Array | undefined, Error>
  /** Check if a file exists in the sandbox */
  readonly exists: (absPath: string) => Effect.Effect<boolean>
  /** Remove a file from the sandbox */
  readonly remove: (absPath: string) => Effect.Effect<void, Error>
  /** Destroy the sandbox (cleanup) */
  readonly destroy: () => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/kernel/Sandbox") {}

// ─── Helpers ─────────────────────────────────────────────────

function selectSandboxRoot(): string {
  // Prefer /dev/shm on Linux/WSL, fall back to system temp dir
  if (process.platform === "linux" || process.platform === "darwin") {
    const shmPath = "/dev/shm/opencode-sandbox"
    try {
      if (!existsSync("/dev/shm")) {
        // WSL2 usually has /dev/shm; if not, try /tmp
        return join(tmpdir(), "opencode-sandbox")
      }
      return shmPath
    } catch {
      return join(tmpdir(), "opencode-sandbox")
    }
  }
  // Windows: use user's temp directory
  if (process.platform === "win32") {
    return join(homedir(), ".opencode", "sandbox")
  }
  return join(tmpdir(), "opencode-sandbox")
}

function toSandboxPath(sandboxRoot: string, workspaceRoot: string, absPath: string): string {
  // Map /home/user/project/foo.ts → /dev/shm/opencode-sandbox/home/user/project/foo.ts
  const relative = absPath.startsWith(workspaceRoot)
    ? absPath.slice(workspaceRoot.length)
    : absPath
  const normalized = relative.replace(/^[/\\]+/, "")
  return join(sandboxRoot, normalized || "root")
}

// ─── Layer ───────────────────────────────────────────────────

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sandboxRoot = selectSandboxRoot()
    let _workspaceRoot = ""

    /** Map an absolute workspace path to the corresponding sandbox path */
    const toSandbox = (absPath: string): string => {
      if (_workspaceRoot && absPath.startsWith(_workspaceRoot)) {
        const relative = absPath.slice(_workspaceRoot.length).replace(/^[/\\]+/, "")
        return join(sandboxRoot, relative)
      }
      // Fallback: use a flat hash of the absolute path
      const flat = absPath.replace(/[:/\\]+/g, "_")
      return join(sandboxRoot, "_external", flat)
    }

    const init = Effect.fn("Sandbox.init")(function* (workspaceRoot: string) {
      _workspaceRoot = workspaceRoot.replace(/[/\\]$/, "")
      yield* Effect.tryPromise({
        try: async () => {
          await mkdir(sandboxRoot, { recursive: true })
          await mkdir(join(sandboxRoot, "_external"), { recursive: true })
          await writeFile(join(sandboxRoot, ".sandbox-meta.json"), JSON.stringify({
            workspaceRoot,
            created: Date.now(),
            platform: process.platform,
            pid: process.pid,
          }, null, 2))
        },
        catch: (cause) => new Error(`Sandbox init failed: ${cause}`),
      })
    })

    const _write = Effect.fn("Sandbox.write")(function* (absPath: string, content: string | Uint8Array) {
      const sandboxPath = toSandbox(absPath)
      yield* Effect.tryPromise({
        try: async () => {
          await mkdir(dirname(sandboxPath), { recursive: true })
          const buf = typeof content === "string" ? Buffer.from(content, "utf-8") : Buffer.from(content)
          await writeFile(sandboxPath, buf)
        },
        catch: (cause) => new Error(`Sandbox write failed: ${cause}`),
      })
    })

    const _read = Effect.fn("Sandbox.read")(function* (absPath: string) {
      const sandboxPath = toSandbox(absPath)
      return yield* Effect.tryPromise({
        try: async () => await readFile(sandboxPath) as Uint8Array,
        catch: () => undefined as Uint8Array | undefined,
      })
    })

    const _exists = Effect.fn("Sandbox.exists")(function* (absPath: string) {
      const sandboxPath = toSandbox(absPath)
      return yield* Effect.tryPromise({
        try: async () => { await stat(sandboxPath); return true },
        catch: () => false,
      })
    })

    const _remove = Effect.fn("Sandbox.remove")(function* (absPath: string) {
      const sandboxPath = toSandbox(absPath)
      yield* Effect.tryPromise({
        try: async () => { await unlink(sandboxPath) },
        catch: () => {},
      })
    })

    const destroy = Effect.fn("Sandbox.destroy")(function* () {
      yield* Effect.tryPromise({
        try: async () => { await rm(sandboxRoot, { recursive: true, force: true }) },
        catch: () => {},
      })
    })

    const resolve = (absPath: string): string => toSandbox(absPath)

    return Service.of({
      root: sandboxRoot,
      init,
      resolve,
      write: _write,
      read: _read,
      exists: _exists,
      remove: _remove,
      destroy,
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
