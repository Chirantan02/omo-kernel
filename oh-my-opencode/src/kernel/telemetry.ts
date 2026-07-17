/**
 * Kernel — Live Graph Telemetry WebSocket Broadcaster
 *
 * Uses Bun.serve to run a WebSocket server on localhost:8080
 * that broadcasts JSON frames to connected dashboard clients.
 *
 * Frame types:
 *   INIT_GRAPH   — Sent on kernel init with current agent/state snapshot
 *   AGENT_MOVE   — Sent when a sub-agent is spawned/delegated
 *   LOCK_CHANGE  — Sent when a lock is acquired or released
 *   SYMBOL_UPDATE — Sent when symbols are parsed/updated
 */

import type { ServerWebSocket } from "bun"

/** JSON frame sent to all connected WebSocket clients */
export interface TelemetryFrame {
  type: "INIT_GRAPH" | "AGENT_MOVE" | "LOCK_CHANGE" | "SYMBOL_UPDATE"
  timestamp: string
  payload: Record<string, unknown>
}

/** Public API of the telemetry broadcaster */
export interface TelemetryBroadcaster {
  /** Start the WebSocket server (idempotent) */
  start(port?: number): void
  /** Stop the WebSocket server */
  stop(): void
  /** Broadcast a frame to all connected clients */
  broadcast(frame: TelemetryFrame): void
  /** Emit an AGENT_MOVE frame */
  agentMoved(agentId: string, action: "spawned" | "completed" | "paused", details: Record<string, unknown>): void
  /** Emit a LOCK_CHANGE frame */
  lockChanged(symbolId: number, agentId: string, action: "acquired" | "released"): void
  /** Emit an INIT_GRAPH frame */
  initGraph(snapshot: Record<string, unknown>): void
  /** Emit a SYMBOL_UPDATE frame */
  symbolUpdated(filePath: string, count: number): void
  /** Number of connected clients */
  readonly clientCount: number
}

let instance: TelemetryBroadcaster | null = null

function createFrame(type: TelemetryFrame["type"], payload: Record<string, unknown>): TelemetryFrame {
  return {
    type,
    timestamp: new Date().toISOString(),
    payload,
  }
}

/**
 * Creates or returns the singleton telemetry WebSocket broadcaster.
 * The server runs on localhost:8080 by default.
 */
export function createTelemetry(): TelemetryBroadcaster {
  if (instance) return instance

  let server: ReturnType<typeof Bun.serve<undefined>> | null = null
  const clients = new Set<ServerWebSocket<unknown>>()

  const broadcaster: TelemetryBroadcaster = {
    get clientCount() {
      return clients.size
    },

    start(port = 8080) {
      if (server) return

      server = Bun.serve<undefined>({
        port,
        hostname: "localhost",
        fetch(req, serverInstance) {
          const url = new URL(req.url)
          if (url.pathname === "/ws") {
            const upgraded = serverInstance.upgrade(req)
            if (upgraded) return
          }
          if (url.pathname === "/health") {
            return Response.json({
              status: "ok",
              clients: clients.size,
              uptime: new Date().toISOString(),
            })
          }
          return new Response("Kernel Telemetry — connect via /ws", { status: 200 })
        },
        websocket: {
          open(ws: ServerWebSocket<unknown>) {
            clients.add(ws)
            ws.send(JSON.stringify(createFrame("INIT_GRAPH", {
              message: "Connected to kernel telemetry",
              clientCount: clients.size,
            })))
          },
          message(_ws: ServerWebSocket<unknown>, _message: string | Buffer) {
            // ping/pong or commands from dashboard
          },
          close(ws: ServerWebSocket<unknown>) {
            clients.delete(ws)
          },
          drain(_ws: ServerWebSocket<unknown>) {
            // backpressure not handled yet
          },
        },
      })
    },

    stop() {
      if (server) {
        server.stop(true)
        server = null
      }
      clients.clear()
    },

    broadcast(frame: TelemetryFrame) {
      if (clients.size === 0) return
      const message = JSON.stringify(frame)
      for (const ws of clients) {
        try {
          ws.send(message)
        } catch {
          clients.delete(ws)
        }
      }
    },

    agentMoved(agentId, action, details) {
      broadcaster.broadcast(createFrame("AGENT_MOVE", {
        agentId,
        action,
        ...details,
      }))
    },

    lockChanged(symbolId, agentId, action) {
      broadcaster.broadcast(createFrame("LOCK_CHANGE", {
        symbolId,
        agentId,
        action,
      }))
    },

    initGraph(snapshot) {
      broadcaster.broadcast(createFrame("INIT_GRAPH", snapshot))
    },

    symbolUpdated(filePath, count) {
      broadcaster.broadcast(createFrame("SYMBOL_UPDATE", {
        filePath,
        symbolCount: count,
      }))
    },
  }

  instance = broadcaster
  return broadcaster
}

/**
 * Resets the singleton (for testing).
 */
export function resetTelemetry(): void {
  if (instance) {
    instance.stop()
    instance = null
  }
}
