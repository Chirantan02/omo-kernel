/**
 * Tests for Kernel — Zero-Latency Agentic Memory
 *
 * #given: A fresh in-memory SQLite kernel
 * #when:  Performing CRUD operations on virtual_files, symbols, dependencies, locks
 * #then:  Data is stored, retrieved, and deleted correctly
 */

import { describe, expect, it, beforeEach } from "bun:test"
import { createKernel } from "./index"
import type { KernelApi } from "./types"

let kernel: KernelApi

beforeEach(() => {
  kernel = createKernel()
})

describe("Kernel — Database Initialization", () => {
  it("creates all four tables on init", () => {
      // #given
    const tables = ["virtual_files", "symbols", "dependencies", "locks"]

    // #when
    for (const table of tables) {
      const row = kernel.db
        .query("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
        .get(table) as { name: string } | undefined

      // #then
      expect(row).toBeDefined()
      expect(row!.name).toBe(table)
    }
  })

  it("accepts a custom dbPath", () => {
    // #given
    const dbPath = ":memory:"

    // #when
    const custom = createKernel({ dbPath })

    // #then
    expect(custom.db).toBeDefined()
    custom.close()
  })

  it("can be closed without error", () => {
    // #given #when #then
    expect(() => kernel.close()).not.toThrow()
  })
})

describe("Kernel — Virtual Files", () => {
  it("upserts a file and retrieves it", () => {
    // #given
    const path = "src/main.ts"
    const content = 'console.log("hello")'

    // #when
    kernel.files.upsert(path, content)
    const file = kernel.files.get(path)

    // #then
    expect(file).not.toBeNull()
    expect(file!.path).toBe(path)
    expect(file!.content).toBe(content)
    expect(file!.is_dirty).toBe(1)
  })

  it("marks a file as dirty on upsert", () => {
    // #given
    kernel.files.upsert("a.ts", "v1")

    // #when
    const dirty = kernel.files.getDirty()

    // #then
    expect(dirty.length).toBe(1)
    expect(dirty[0].path).toBe("a.ts")
  })

  it("marks a file as dirty on upsert", () => {
    // #given
    kernel.files.upsert("a.ts", "v1")

    // #when
    const dirty = kernel.files.getDirty()

    // #then
    expect(dirty.length).toBe(1)
    expect(dirty[0].path).toBe("a.ts")
  })

  it("clears dirty flag on markClean", () => {
    // #given
    kernel.files.upsert("a.ts", "content")

    // #when
    kernel.files.markClean("a.ts")
    const file = kernel.files.get("a.ts")

    // #then
    expect(file!.is_dirty).toBe(0)
  })

  it("updates existing file content", () => {
    // #given
    kernel.files.upsert("a.ts", "v1")

    // #when
    kernel.files.upsert("a.ts", "v2")
    const file = kernel.files.get("a.ts")

    // #then
    expect(file!.content).toBe("v2")
    expect(kernel.files.count()).toBe(1)
  })

  it("returns all files", () => {
    // #given
    kernel.files.upsert("a.ts", "1")
    kernel.files.upsert("b.ts", "2")

    // #when
    const all = kernel.files.getAll()

    // #then
    expect(all.length).toBe(2)
  })

  it("deletes a file", () => {
    // #given
    kernel.files.upsert("a.ts", "content")

    // #when
    kernel.files.delete("a.ts")

    // #then
    expect(kernel.files.get("a.ts")).toBeNull()
    expect(kernel.files.count()).toBe(0)
  })

  it("counts correctly", () => {
    // #given
    kernel.files.upsert("a.ts", "")
    kernel.files.upsert("b.ts", "")

    // #when #then
    expect(kernel.files.count()).toBe(2)
  })
})

describe("Kernel — Symbols", () => {
  it("inserts a symbol and retrieves by file", () => {
    // #given
    kernel.symbols.upsert({
      file_path: "src/main.ts",
      name: "greet",
      kind: "function",
      start_line: 1,
      end_line: 5,
      parent_symbol_id: null,
    })

    // #when
    const symbols = kernel.symbols.getByFile("src/main.ts")

    // #then
    expect(symbols.length).toBe(1)
    expect(symbols[0].name).toBe("greet")
    expect(symbols[0].kind).toBe("function")
  })

  it("retrieves symbols by name", () => {
    // #given
    kernel.symbols.upsert({
      file_path: "a.ts",
      name: "validate",
      kind: "function",
      start_line: 1,
      end_line: 10,
      parent_symbol_id: null,
    })

    // #when
    const found = kernel.symbols.getByName("validate")

    // #then
    expect(found.length).toBe(1)
    expect(found[0].file_path).toBe("a.ts")
  })

  it("searches symbols by name pattern", () => {
    // #given
    kernel.symbols.upsert({
      file_path: "a.ts",
      name: "validateEmail",
      kind: "function",
      start_line: 1,
      end_line: 5,
      parent_symbol_id: null,
    })
    kernel.symbols.upsert({
      file_path: "b.ts",
      name: "validatePhone",
      kind: "function",
      start_line: 1,
      end_line: 5,
      parent_symbol_id: null,
    })

    // #when
    const results = kernel.symbols.search("validate")

    // #then
    expect(results.length).toBe(2)
  })

  it("deletes all symbols for a file", () => {
    // #given
    kernel.symbols.upsert({
      file_path: "a.ts",
      name: "foo",
      kind: "function",
      start_line: 1,
      end_line: 3,
      parent_symbol_id: null,
    })

    // #when
    kernel.symbols.deleteByFile("a.ts")

    // #then
    expect(kernel.symbols.getByFile("a.ts").length).toBe(0)
  })
})

describe("Kernel — Dependencies", () => {
  it("inserts and retrieves callers of a symbol", () => {
    // #given
    kernel.dependencies.insert({
      caller_file: "main.ts",
      caller_symbol: "run",
      callee_file: "utils.ts",
      callee_symbol: "helper",
      kind: "call",
    })

    // #when
    const callers = kernel.dependencies.getCallers("helper")

    // #then
    expect(callers.length).toBe(1)
    expect(callers[0].caller_file).toBe("main.ts")
  })

  it("retrieves callees of a file", () => {
    // #given
    kernel.dependencies.insert({
      caller_file: "main.ts",
      caller_symbol: "run",
      callee_file: "utils.ts",
      callee_symbol: "helper",
      kind: "call",
    })

    // #when
    const callees = kernel.dependencies.getCallees("main.ts")

    // #then
    expect(callees.length).toBe(1)
    expect(callees[0].callee_symbol).toBe("helper")
  })

  it("returns affected files when a symbol changes", () => {
    // #given
    kernel.dependencies.insert({
      caller_file: "controller.ts",
      caller_symbol: "handleRequest",
      callee_file: "service.ts",
      callee_symbol: "processData",
      kind: "call",
    })
    kernel.dependencies.insert({
      caller_file: "route.ts",
      caller_symbol: "getRoute",
      callee_file: "service.ts",
      callee_symbol: "processData",
      kind: "call",
    })

    // #when
    const affected = kernel.dependencies.getAffectedFiles("processData")

    // #then
    expect(affected.length).toBe(2)
    expect(affected).toContain("controller.ts")
    expect(affected).toContain("route.ts")
  })

  it("deletes dependencies by file", () => {
    // #given
    kernel.dependencies.insert({
      caller_file: "main.ts",
      caller_symbol: "run",
      callee_file: null,
      callee_symbol: "fs",
      kind: "import",
    })

    // #when
    kernel.dependencies.deleteByFile("main.ts")

    // #then
    expect(kernel.dependencies.getCallees("main.ts").length).toBe(0)
  })
})

describe("Kernel — Locks", () => {
  it("acquires an exclusive lock", () => {
    // #given #when
    const acquired = kernel.locks.acquire(1, "agent-1")

    // #then
    expect(acquired).toBe(true)
  })

  it("prevents duplicate exclusive lock on same symbol", () => {
    // #given
    kernel.locks.acquire(1, "agent-1")

    // #when
    const acquired = kernel.locks.acquire(1, "agent-2")

    // #then
    expect(acquired).toBe(false)
  })

  it("releases a lock", () => {
    // #given
    kernel.locks.acquire(1, "agent-1")

    // #when
    const released = kernel.locks.release(1, "agent-1")

    // #then
    expect(released).toBe(true)
    expect(kernel.locks.isLocked(1)).toBeNull()
  })

  it("returns null for isLocked when no lock exists", () => {
    // #given #when #then
    expect(kernel.locks.isLocked(999)).toBeNull()
  })

  it("returns lock info when isLocked", () => {
    // #given
    kernel.locks.acquire(1, "agent-1")

    // #when
    const lock = kernel.locks.isLocked(1)

    // #then
    expect(lock).not.toBeNull()
    expect(lock!.agent_id).toBe("agent-1")
    expect(lock!.lock_type).toBe("exclusive")
  })

  it("releases all locks for an agent", () => {
    // #given
    kernel.locks.acquire(1, "agent-1")
    kernel.locks.acquire(2, "agent-1")

    // #when
    kernel.locks.releaseAll("agent-1")

    // #then
    expect(kernel.locks.getByAgent("agent-1").length).toBe(0)
  })

  it("gets all locks for an agent", () => {
    // #given
    kernel.locks.acquire(1, "agent-1")
    kernel.locks.acquire(2, "agent-1")
    kernel.locks.acquire(3, "agent-2")

    // #when
    const locks = kernel.locks.getByAgent("agent-1")

    // #then
    expect(locks.length).toBe(2)
  })
})
