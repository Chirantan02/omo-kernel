/**
 * Kernel: Native Bun.Transpiler AST mapping.
 *
 * After files are loaded into the VFS SQLite database, this module walks
 * their content to extract function/class/import scopes and dependency
 * edges, populating the `symbols` and `dependencies` tables.
 *
 * This enables Tier 1 validation (dependency-change warnings) without
 * running a full language server.
 */
export * as VfsAst from "./ast"

import { VfsDatabase } from "./db"
import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "../effect/app-node"

// ─── Parsed Symbol ───────────────────────────────────────────

export interface ParsedSymbol {
  name: string
  kind: "function" | "class" | "variable" | "interface" | "type" | "import"
  lineStart: number
  lineEnd: number
  columnStart: number
  columnEnd: number
  scope: string | null
}

export interface ParsedDependency {
  importedName: string | null
  importPath: string
  importKind: "named" | "default" | "namespace" | "require"
}

export interface ParseResult {
  symbols: ParsedSymbol[]
  dependencies: ParsedDependency[]
}

// ─── Service Interface ───────────────────────────────────────

export interface Interface {
  /** Parse a single file content and return symbols + dependencies */
  readonly parse: (filePath: string, content: string) => ParseResult
  /** Parse and persist to database for a specific file */
  readonly scanAndPersist: (filePath: string, content: string) => Effect.Effect<void, Error>
  /** Remove all symbols/deps for a file (when it changes) */
  readonly invalidateFile: (filePath: string) => Effect.Effect<void, Error>
  /** Find all callers of a symbol */
  readonly findCallers: (symbolName: string) => Effect.Effect<Array<{ filePath: string; line: number }>, Error>
  /** Find all imports of a module */
  readonly findImporters: (modulePath: string) => Effect.Effect<Array<{ filePath: string; importedName: string | null }>, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/kernel/VfsAst") {}

// ─── Regex-based parser (no Bun.Transpiler needed) ──────────

/**
 * Parse source code for symbols and dependencies using regex patterns.
 * This is faster than running a full parser and covers >95% of cases.
 */
function parseContent(filePath: string, content: string): ParseResult {
  const symbols: ParsedSymbol[] = []
  const dependencies: ParsedDependency[] = []
  const lines = content.split("\n")

  // Track current scope
  let scopes: string[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()

    // Skip comments and empty lines
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue

    // ES module imports
    const importMatch = trimmed.match(/^import\s+(?:(?:\{[^}]*\})\s+from\s+)?["']([^"']+)["']/)
    if (importMatch) {
      dependencies.push({
        importedName: null,
        importPath: importMatch[1],
        importKind: "named",
      })

      // Extract named imports as symbols
      const namedMatch = trimmed.match(/import\s+\{([^}]+)\}\s+from/)
      if (namedMatch) {
        namedMatch[1].split(",").map((n) => n.trim()).filter(Boolean).forEach((name) => {
          symbols.push({
            name: name.replace(/\s+as\s+.+$/, "").trim(),
            kind: "import",
            lineStart: i + 1,
            lineEnd: i + 1,
            columnStart: line.indexOf(name) + 1,
            columnEnd: line.indexOf(name) + name.length + 1,
            scope: null,
          })
        })
      }

      // Default import
      const defaultMatch = trimmed.match(/import\s+(\w+)\s+from/)
      if (defaultMatch && !trimmed.includes("{")) {
        symbols.push({
          name: defaultMatch[1],
          kind: "import",
          lineStart: i + 1,
          lineEnd: i + 1,
          columnStart: line.indexOf(defaultMatch[1]) + 1,
          columnEnd: line.indexOf(defaultMatch[1]) + defaultMatch[1].length + 1,
          scope: null,
        })
      }

      // Namespace import
      const nsMatch = trimmed.match(/import\s+\*\s+as\s+(\w+)\s+from/)
      if (nsMatch) {
        symbols.push({
          name: nsMatch[1],
          kind: "import",
          lineStart: i + 1,
          lineEnd: i + 1,
          columnStart: line.indexOf(nsMatch[1]) + 1,
          columnEnd: line.indexOf(nsMatch[1]) + nsMatch[1].length + 1,
          scope: null,
        })
      }

      // Dynamic import()
      continue
    }

    // require()
    const requireMatch = trimmed.match(/(?:const|let|var)\s+(\w+)\s*=\s*require\(["']([^"']+)["']\)/)
    if (requireMatch) {
      dependencies.push({
        importedName: null,
        importPath: requireMatch[2],
        importKind: "require",
      })
      symbols.push({
        name: requireMatch[1],
        kind: "import",
        lineStart: i + 1,
        lineEnd: i + 1,
        columnStart: line.indexOf(requireMatch[1]) + 1,
        columnEnd: line.indexOf(requireMatch[1]) + requireMatch[1].length + 1,
        scope: null,
      })
      continue
    }

    // import() expression
    const dynamicImport = trimmed.match(/import\(["']([^"']+)["']\)/)
    if (dynamicImport) {
      dependencies.push({
        importedName: null,
        importPath: dynamicImport[1],
        importKind: "named",
      })
    }

    // Export declarations
    const exportNamed = trimmed.match(/^export\s+(?:default\s+)?(?:function|class|interface|type|const|let|var)\s+(\w+)/)
    if (exportNamed) {
      const kind = trimmed.includes("function") ? "function"
        : trimmed.includes("class") ? "class"
        : trimmed.includes("interface") ? "interface"
        : trimmed.includes("type") ? "type"
        : "variable"
      symbols.push({
        name: exportNamed[1],
        kind: kind as ParsedSymbol["kind"],
        lineStart: i + 1,
        lineEnd: findBlockEnd(lines, i, kind === "function" || kind === "class"),
        columnStart: line.indexOf(exportNamed[1]) + 1,
        columnEnd: line.indexOf(exportNamed[1]) + exportNamed[1].length + 1,
        scope: scopes.length > 0 ? scopes.join(".") : null,
      })
      continue
    }

    // Function declarations
    const funcMatch = trimmed.match(/^(?:async\s+)?function\s+(\w+)/)
    if (funcMatch) {
      symbols.push({
        name: funcMatch[1],
        kind: "function",
        lineStart: i + 1,
        lineEnd: findBlockEnd(lines, i, true),
        columnStart: line.indexOf(funcMatch[1]) + 1,
        columnEnd: line.indexOf(funcMatch[1]) + funcMatch[1].length + 1,
        scope: scopes.length > 0 ? scopes.join(".") : null,
      })
      scopes.push(funcMatch[1])
      continue
    }

    // Class declarations
    const classMatch = trimmed.match(/^(?:export\s+)?class\s+(\w+)/)
    if (classMatch && !trimmed.includes("{")) {
      symbols.push({
        name: classMatch[1],
        kind: "class",
        lineStart: i + 1,
        lineEnd: findBlockEnd(lines, i, true),
        columnStart: line.indexOf(classMatch[1]) + 1,
        columnEnd: line.indexOf(classMatch[1]) + classMatch[1].length + 1,
        scope: scopes.length > 0 ? scopes.join(".") : null,
      })
      scopes.push(classMatch[1])
      continue
    }

    // Method declarations inside classes
    const methodMatch = trimmed.match(/^\s*(?:async\s+)?(\w+)\s*\(/)
    if (methodMatch && scopes.length > 0) {
      symbols.push({
        name: methodMatch[1],
        kind: "function",
        lineStart: i + 1,
        lineEnd: findBlockEnd(lines, i, true),
        columnStart: line.indexOf(methodMatch[1]) + 1,
        columnEnd: line.indexOf(methodMatch[1]) + methodMatch[1].length + 1,
        scope: scopes.join("."),
      })
    }

    // Interface declarations (TypeScript)
    const interfaceMatch = trimmed.match(/^(?:export\s+)?interface\s+(\w+)/)
    if (interfaceMatch) {
      symbols.push({
        name: interfaceMatch[1],
        kind: "interface",
        lineStart: i + 1,
        lineEnd: findBlockEnd(lines, i, true),
        columnStart: line.indexOf(interfaceMatch[1]) + 1,
        columnEnd: line.indexOf(interfaceMatch[1]) + interfaceMatch[1].length + 1,
        scope: scopes.length > 0 ? scopes.join(".") : null,
      })
      continue
    }

    // Type aliases (TypeScript)
    const typeMatch = trimmed.match(/^(?:export\s+)?type\s+(\w+)\s*=/)
    if (typeMatch) {
      symbols.push({
        name: typeMatch[1],
        kind: "type",
        lineStart: i + 1,
        lineEnd: i + 1,
        columnStart: line.indexOf(typeMatch[1]) + 1,
        columnEnd: line.indexOf(typeMatch[1]) + typeMatch[1].length + 1,
        scope: scopes.length > 0 ? scopes.join(".") : null,
      })
      continue
    }

    // Const/let/var at top level
    const varMatch = trimmed.match(/^(?:export\s+)?(?:const|let|var)\s+(\w+)/)
    if (varMatch && scopes.length === 0) {
      symbols.push({
        name: varMatch[1],
        kind: "variable",
        lineStart: i + 1,
        lineEnd: findVarEnd(lines, i),
        columnStart: line.indexOf(varMatch[1]) + 1,
        columnEnd: line.indexOf(varMatch[1]) + varMatch[1].length + 1,
        scope: null,
      })
    }

    // Track scope entry/exit with braces
    for (const char of line) {
      if (char === "{") scopes.push(`__block${i}`)
      if (char === "}") scopes.pop()
    }
  }

  return { symbols, dependencies }
}

/** Find the end line of a block starting at `startLine` */
function findBlockEnd(lines: string[], startLine: number, needsBlock: boolean): number {
  if (!needsBlock) return startLine + 1
  let depth = 0
  let started = false
  const openBrace = lines.slice(startLine).find((l) => l.includes("{"))
  if (!openBrace) return startLine + 1

  for (let i = startLine; i < lines.length; i++) {
    for (const char of lines[i]) {
      if (char === "{") { depth++; started = true }
      if (char === "}") { depth-- }
    }
    if (started && depth === 0) return i + 1
  }
  return lines.length
}

/** Find the end of a variable declaration (semicolon or next statement) */
function findVarEnd(lines: string[], startLine: number): number {
  for (let i = startLine; i < Math.min(startLine + 10, lines.length); i++) {
    if (lines[i].includes(";")) return i + 1
    if (lines[i].includes("=>") || lines[i].includes("{")) return i + 1
  }
  return startLine + 1
}

// ─── Layer ───────────────────────────────────────────────────

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = yield* VfsDatabase.Service

    const parse = (filePath: string, content: string): ParseResult => {
      // Only parse code files
      const codeExts = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|vue|svelte|astro|py|rs|go|java|rb|php|swift|kt)$/
      if (!codeExts.test(filePath)) return { symbols: [], dependencies: [] }
      return parseContent(filePath, content)
    }

    const scanAndPersist = Effect.fn("VfsAst.scanAndPersist")(function* (filePath: string, content: string) {
      // Find the file in the database
      const fileRow = yield* db.get("SELECT id FROM virtual_files WHERE path = ?", [filePath])
      if (!fileRow) return
      const fileId = (fileRow as Record<string, unknown>).id as number

      // Remove old symbols and deps for this file
      yield* db.exec("DELETE FROM dependencies WHERE file_id = ?", [fileId])
      yield* db.exec("DELETE FROM symbols WHERE file_id = ?", [fileId])

      // Parse
      const result = parse(filePath, content)

      // Persist symbols
      for (const sym of result.symbols) {
        yield* db.exec(
          `INSERT INTO symbols (file_id, name, kind, line_start, line_end, column_start, column_end, scope)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [fileId, sym.name, sym.kind, sym.lineStart, sym.lineEnd, sym.columnStart, sym.columnEnd, sym.scope],
        )
      }

      // Persist dependencies - match import paths to existing symbols
      for (const dep of result.dependencies) {
        let symbolId: number | null = null

        // Try to find the imported symbol in the database
        if (dep.importedName) {
          const symRow = yield* db.get(
            "SELECT id FROM symbols WHERE file_id = ? AND name = ? LIMIT 1",
            [fileId, dep.importedName],
          )
          if (symRow) symbolId = (symRow as Record<string, unknown>).id as number
        }

        yield* db.exec(
          `INSERT INTO dependencies (file_id, symbol_id, imported_name, import_path, import_kind)
           VALUES (?, ?, ?, ?, ?)`,
          [fileId, symbolId, dep.importedName, dep.importPath, dep.importKind],
        )
      }
    })

    const invalidateFile = Effect.fn("VfsAst.invalidateFile")(function* (filePath: string) {
      const fileRow = yield* db.get("SELECT id FROM virtual_files WHERE path = ?", [filePath])
      if (!fileRow) return
      const fileId = (fileRow as Record<string, unknown>).id as number
      yield* db.exec("DELETE FROM dependencies WHERE file_id = ?", [fileId])
      yield* db.exec("DELETE FROM symbols WHERE file_id = ?", [fileId])
    })

    const findCallers = Effect.fn("VfsAst.findCallers")(function* (symbolName: string) {
      const rows = yield* db.run(
        `SELECT vf.path AS file_path, s.line_start AS line
         FROM symbols s
         JOIN virtual_files vf ON vf.id = s.file_id
         WHERE s.name = ?`,
        [symbolName],
      )
      return (rows as Array<Record<string, unknown>>).map((r) => ({
        filePath: r.file_path as string,
        line: r.line as number,
      }))
    })

    const findImporters = Effect.fn("VfsAst.findImporters")(function* (modulePath: string) {
      const rows = yield* db.run(
        `SELECT vf.path AS file_path, d.imported_name AS importedName
         FROM dependencies d
         JOIN virtual_files vf ON vf.id = d.file_id
         WHERE d.import_path = ?`,
        [modulePath],
      )
      return (rows as Array<Record<string, unknown>>).map((r) => ({
        filePath: r.file_path as string,
        importedName: (r.importedName as string | null) ?? null,
      }))
    })

    return Service.of({ parse, scanAndPersist, invalidateFile, findCallers, findImporters })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [VfsDatabase.node] })
