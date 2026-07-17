/**
 * Tests for Kernel Telemetry — WebSocket broadcaster
 *
 * #given: A fresh telemetry broadcaster
 * #when:  Broadcasting frames or connecting clients
 * #then:  Events are delivered to connected WebSocket clients
 */

import { describe, expect, it, beforeEach, afterEach } from "bun:test"
import { createTelemetry, resetTelemetry } from "./telemetry"
import type { TelemetryBroadcaster } from "./telemetry"

let telemetry: TelemetryBroadcaster

beforeEach(() => {
  resetTelemetry()
  telemetry = createTelemetry()
})

afterEach(() => {
  resetTelemetry()
})

describe("Telemetry — Broadcasting", () => {
  it("clientCount starts at 0", () => {
    // #given #when #then
    expect(telemetry.clientCount).toBe(0)
  })

  it("start and stop without error", () => {
    // #given #when #then
    expect(() => telemetry.start(0)).not.toThrow()
    expect(() => telemetry.stop()).not.toThrow()
  })

  it("start is idempotent", () => {
    // #given
    telemetry.start(0)

    // #when
    telemetry.start(0)

    // #then (should not throw)
    expect(telemetry.clientCount).toBe(0)
  })

  it("broadcasts AGENT_MOVE frame without connected clients", () => {
    // #given #when #then
    expect(() =>
      telemetry.agentMoved("agent-1", "spawned", { category: "quick" })
    ).not.toThrow()
  })

  it("broadcasts LOCK_CHANGE frame without connected clients", () => {
    // #given #when #then
    expect(() =>
      telemetry.lockChanged(1, "agent-1", "acquired")
    ).not.toThrow()
  })

  it("broadcasts INIT_GRAPH frame without connected clients", () => {
    // #given #when #then
    expect(() =>
      telemetry.initGraph({ agents: [], files: 0 })
    ).not.toThrow()
  })

  it("broadcasts SYMBOL_UPDATE frame without connected clients", () => {
    // #given #when #then
    expect(() =>
      telemetry.symbolUpdated("src/main.ts", 42)
    ).not.toThrow()
  })
})

describe("Telemetry — with WebSocket Server", () => {
  it("accepts connections on specified port", async () => {
    // #given
    telemetry.start(8765)

    // #when
    const ws = new WebSocket("ws://localhost:8765/ws")
    const message = await new Promise<string>((resolve, reject) => {
      ws.onmessage = (event) => {
        resolve(event.data as string)
      }
      ws.onerror = (err) => reject(err)
      ws.onopen = () => {} // connection opened
    })
    ws.close()

    // #then
    const frame = JSON.parse(message)
    expect(frame.type).toBe("INIT_GRAPH")
    expect(frame.payload).toBeDefined()

    telemetry.stop()
  })

  it("delivers broadcast to connected client", async () => {
    // #given
    telemetry.start(8766)
    const ws = new WebSocket("ws://localhost:8766/ws")

    // Wait for the INIT_GRAPH handshake, then listen for the broadcast
    const handshake = await new Promise<string>((resolve) => {
      ws.onmessage = (event) => resolve(event.data as string)
    })
    const initFrame = JSON.parse(handshake)
    expect(initFrame.type).toBe("INIT_GRAPH")

    // #when
    const messagePromise = new Promise<string>((resolve) => {
      ws.onmessage = (event) => resolve(event.data as string)
    })
    telemetry.agentMoved("test-agent", "spawned", { test: true })

    const raw = await messagePromise
    ws.close()

    // #then
    const frame = JSON.parse(raw)
    expect(frame.type).toBe("AGENT_MOVE")
    expect(frame.payload.agentId).toBe("test-agent")
    expect(frame.payload.action).toBe("spawned")
    expect(frame.payload.test).toBe(true)
    expect(frame.timestamp).toBeDefined()

    telemetry.stop()
  })
})
