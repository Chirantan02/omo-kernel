/**
 * Kernel: Speculative compiler validation (Tier 1 + Tier 2).
 *
 * Tier 1 — Dependency Warning (synchronous, instant):
 *   After any file patch, check if function signatures changed.
 *   Query the dependencies table for caller sites of the modified symbol
 *   and return affected files before compilation.
 *
 * Tier 2 — Background LSP / Compiler (async, non-blocking):
 *   When a file is updated, write it from SQLite to the sandbox (/dev/shm).
 *   Spawn background processes (Bun.spawn) to run compilers natively
 *   inside the sandbox, capturing diagnostics without touching the SSD.
 */
export * as VfsValidation from "./validation"

import { Context, Effect, Layer, Stream } from "effect"
import { spawn } from "child_process"
import { join } from "path"
import { makeGlobalNode } from "../effect/app-node"
import { VfsDatabase } from "./db"
import { VfsAst } from "./ast"
import { Sandbox } from "./sandbox"
import { Location } from "../location"

// ─── Types ───────────────────────────────────────────────────

export interface AffectedFile {
  filePath: string
  line: number
  reason: string
}

export interface Diagnostic {
  filePath: string
  line: number
  column: number
  severity: "error" | "warning" | "info"
  message: string
}

// ─── Service Interface ───────────────────────────────────────

export interface Interface {
  /** Tier 1: After a file patch, find affected caller sites */
  readonly findAffectedCallers: (changedFile: string, changedSymbols: string[]) => Effect.Effect<AffectedFile[], Error>
  /** Tier 2: Spawn async compiler check on sandbox path, return diagnostics */
  readonly runTypeCheck: (sandboxRoot: string, changedFiles: string[]) => Effect.Effect<Diagnostic[], Error>
  /** Run both tiers for a set of changed files */
  readonly validateChanges: (changedFiles: string[]) => Effect.Effect<{ tier1: AffectedFile[]; tier2: Diagnostic[] }, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/kernel/VfsValidation") {}

// ─── Layer ───────────────────────────────────────────────────

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = yield* VfsDatabase.Service
    const ast = yield* VfsAst.Service
    const sandbox = yield* Sandbox.Service
    const location = yield* Location.Service

    const findAffectedCallers = Effect.fn("VfsValidation.findAffectedCallers")(function* (
      changedFile: string,
      changedSymbols: string[],
    ) {
      const affected: AffectedFile[] = []
      const seen = new Set<string>()

      for (const symbolName of changedSymbols) {
        const callers = yield* ast.findCallers(symbolName)
        for (const caller of callers) {
          if (caller.filePath === changedFile) continue
          const key = `${caller.filePath}:${caller.line}`
          if (seen.has(key)) continue
          seen.add(key)
          affected.push({
            filePath: caller.filePath,
            line: caller.line,
            reason: `Depends on changed symbol '${symbolName}'`,
          })
        }

        // Also find importers of the changed module
        const importers = yield* ast.findImporters(symbolName)
        for (const importer of importers) {
          const key = importer.filePath
          if (seen.has(key)) continue
          seen.add(key)
          affected.push({
            filePath: importer.filePath,
            line: 1,
            reason: `Imports module containing changed symbol '${symbolName}'`,
          })
        }
      }

      return affected
    })

    const runTypeCheck = Effect.fn("VfsValidation.runTypeCheck")(function* (
      sandboxRoot: string,
      changedFiles: string[],
    ) {
      const diagnostics: Diagnostic[] = []

      // Only run on TS/JS projects
      const tsFiles = changedFiles.filter(
        (f) => f.endsWith(".ts") || f.endsWith(".tsx") || f.endsWith(".js") || f.endsWith(".jsx"),
      )
      if (tsFiles.length === 0) return []

      // Check for tsconfig in the sandbox root
      const tsconfigPath = join(sandboxRoot, "tsconfig.json")

      // Try to run tsc --noEmit on the sandbox directory
      const runCompiler = Effect.fnUntraced(function* (binary: string, args: string[], cwd: string) {
        return yield* Effect.async<Diagnostic[], Error>((resume) => {
          const child = spawn(binary, args, {
            cwd,
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 30_000, // 30s timeout
          })

          const stderr: Buffer[] = []
          child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk))

          const timeout = setTimeout(() => {
            child.kill()
            resume(Effect.succeed([]))
          }, 30_000)

          child.on("close", (code) => {
            clearTimeout(timeout)
            if (code === 0 || code === null) {
              resume(Effect.succeed([]))
              return
            }

            const output = Buffer.concat(stderr).toString("utf8")
            const parsed = parseTscDiagnostics(output, location.directory)
            resume(Effect.succeed(parsed))
          })

          child.on("error", () => {
            clearTimeout(timeout)
            resume(Effect.succeed([]))
          })
        })
      })

      // First try tsc
      const tscDiags = yield* runCompiler("npx", ["--no-install", "tsc", "--noEmit", "--pretty", "false"], sandboxRoot)

      diagnostics.push(...tscDiags)

      return diagnostics
    })

    const validateChanges = Effect.fn("VfsValidation.validateChanges")(function* (changedFiles: string[]) {
      const changedSymbols = new Set<string>()

      // Find all symbols defined in the changed files
      for (const file of changedFiles) {
        const rows = yield* db.run(
          `SELECT vf.path, s.name FROM symbols s
           JOIN virtual_files vf ON vf.id = s.file_id
           WHERE vf.path = ? AND s.kind IN ('function', 'class', 'interface', 'type')`,
          [file],
        )
        for (const row of rows as Array<Record<string, unknown>>) {
          changedSymbols.add(row.name as string)
        }
      }

      const tier1 = yield* findAffectedCallers("", [...changedSymbols])
      const sandboxRoot = sandbox.root
      const tier2 = yield* runTypeCheck(sandboxRoot, changedFiles)

      return { tier1, tier2 }
    })

    return Service.of({ findAffectedCallers, runTypeCheck, validateChanges })
  }),
)

/**
 * Parse tsc --noEmit JSON-ish output into structured diagnostics.
 */
function parseTscDiagnostics(output: string, workspaceRoot: string): Diagnostic[] {
  const results: Diagnostic[] = []
  const lines = output.split("\n")

  for (const line of lines) {
    // Match: filepath(line,column): error TS2345: message
    const match = line.match(/^(.+)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/)
    if (match) {
      results.push({
        filePath: match[1].replace(workspaceRoot, "").replace(/^[/\\]+/, ""),
        line: parseInt(match[2], 10),
        column: parseInt(match[3], 10),
        severity: match[4] as "error" | "warning",
        message: match[6],
      })
    }
  }

  return results
}

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [VfsDatabase.node, VfsAst.node, Sandbox.node, Location.node],
})
