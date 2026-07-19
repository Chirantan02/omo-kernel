"use client";

import { useState, useCallback, useRef } from "react";
import { useWebSocket } from "@/hooks/useWebSocket";
import { CodebaseGraph, type CytoscapeRef } from "@/components/CodebaseGraph";
import type {
  TelemetryNode,
  TelemetryEdge,
  AgentInfo,
  LockInfo,
  DashboardStats,
  TelemetryMessage,
} from "@/types/telemetry";
import {
  Lock,
  Unlock,
  Wifi,
  WifiOff,
  Database,
  Activity,
  Users,
  CheckCircle2,
  XCircle,
} from "lucide-react";
import { cn } from "@/lib/utils";

const AGENT_COLORS = [
  "#22d3ee", // cyan
  "#a78bfa", // violet
  "#f472b6", // pink
  "#34d399", // emerald
  "#fb923c", // orange
  "#facc15", // yellow
];

let colorIndex = 0;
function nextColor(): string {
  return AGENT_COLORS[colorIndex++ % AGENT_COLORS.length];
}

export default function Dashboard() {
  const [nodes, setNodes] = useState<TelemetryNode[]>([]);
  const [edges, setEdges] = useState<TelemetryEdge[]>([]);
  const [agents, setAgents] = useState<Map<string, AgentInfo>>(new Map());
  const [locks, setLocks] = useState<Map<string, LockInfo>>(new Map());
  const [connected, setConnected] = useState(false);
  const [stats, setStats] = useState<DashboardStats>({
    sqliteMemoryMB: 0,
    txnSpeed: 0,
    activeConnections: 0,
    synced: false,
  });
  const graphRef = useRef<CytoscapeRef>(null);

  const handleMessage = useCallback((msg: unknown) => {
    // Server wraps data in {type, timestamp, payload} — unwrap payload to top level
    const raw = msg as Record<string, unknown>;
    const data = (raw.payload
      ? { type: raw.type, ...(raw.payload as Record<string, unknown>) }
      : raw) as TelemetryMessage;
    console.log("[Telemetry]", data.type, data);

    switch (data.type) {
      case "INIT_GRAPH": {
        if (data.nodes) setNodes(data.nodes);
        if (data.edges) setEdges(data.edges);
        break;
      }

      case "AGENT_MOVE": {
        setAgents((prev) => {
          const next = new Map(prev);
          const existing = next.get(data.agentId);
          next.set(data.agentId, {
            id: data.agentId,
            name: data.agentName,
            currentNodeId: data.nodeId,
            color: existing?.color ?? nextColor(),
          });
          return next;
        });
        graphRef.current?.highlightNode(data.nodeId);
        break;
      }

      case "LOCK_CHANGE": {
        const lockNodeId = data.nodeId ?? (data.symbolId != null ? `sym_${data.symbolId}` : null);
        if (!lockNodeId) break;
        setLocks((prev) => {
          const next = new Map(prev);
          if (data.action === "acquire" || data.action === "acquired") {
            next.set(lockNodeId, {
              nodeId: lockNodeId,
              lockType: data.lockType ?? "shared_read",
              agentId: data.agentId,
            });
          } else {
            next.delete(lockNodeId);
          }
          return next;
        });
        break;
      }

      case "SYMBOL_UPDATE": {
        // Server sends {filePath, symbolCount} — update stats for now
        setStats((prev) => ({
          ...prev,
          lastSymbolUpdate: data.filePath,
          symbolCount: data.symbolCount ?? prev.symbolCount,
        }));
        break;
      }
    }
  }, []);

  useWebSocket({
    url: "ws://127.0.0.1:8081/ws",
    onMessage: handleMessage,
    onOpen: useCallback(() => setConnected(true), []),
    onClose: useCallback(() => setConnected(false), []),
  });

  const lockEntries = Array.from(locks.values());
  const agentEntries = Array.from(agents.values());

  return (
    <div className="flex flex-col h-screen bg-zinc-950 text-zinc-100 overflow-hidden">
      {/* Main content area */}
      <div className="flex flex-1 overflow-hidden">
        {/* Left Sidebar — Active Locks */}
        <aside className="w-80 border-r border-zinc-800 flex flex-col bg-zinc-900/50">
          <div className="px-4 py-3 border-b border-zinc-800">
            <h2 className="text-xs font-semibold uppercase tracking-widest text-zinc-500 flex items-center gap-2">
              <Lock className="w-3.5 h-3.5" />
              Active Locks
            </h2>
          </div>

          <div className="flex-1 overflow-y-auto p-3 space-y-2">
            {lockEntries.length === 0 && (
              <p className="text-xs text-zinc-600 text-center py-8">
                No active locks
              </p>
            )}
            {lockEntries.map((lock) => {
              const agent = agents.get(lock.agentId);
              const isWrite = lock.lockType === "pessimistic_write";
              return (
                <div
                  key={`${lock.nodeId}-${lock.lockType}`}
                  className={cn(
                    "flex items-start gap-3 rounded-lg border p-3 text-xs",
                    isWrite
                      ? "bg-orange-950/30 border-orange-800/40"
                      : "bg-sky-950/30 border-sky-800/40"
                  )}
                >
                  <div
                    className={cn(
                      "mt-0.5 rounded-full p-1",
                      isWrite
                        ? "bg-orange-500/20 text-orange-400"
                        : "bg-sky-500/20 text-sky-400"
                    )}
                  >
                    {isWrite ? (
                      <Lock className="w-3 h-3" />
                    ) : (
                      <Unlock className="w-3 h-3" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={cn(
                          "font-medium",
                          isWrite ? "text-orange-300" : "text-sky-300"
                        )}
                      >
                        {isWrite ? "Write Lock" : "Read Lock"}
                      </span>
                    </div>
                    <p className="text-zinc-400 truncate mt-0.5 font-mono">
                      {lock.nodeId}
                    </p>
                    {agent && (
                      <p className="text-zinc-500 mt-0.5">
                        by{" "}
                        <span
                          className="font-medium"
                          style={{ color: agent.color }}
                        >
                          {agent.name}
                        </span>
                      </p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Active Agents list at bottom of sidebar */}
          <div className="border-t border-zinc-800 p-3 space-y-1.5">
            <h3 className="text-[10px] font-semibold uppercase tracking-widest text-zinc-600 mb-2">
              Active Agents ({agentEntries.length})
            </h3>
            {agentEntries.map((agent) => (
              <div
                key={agent.id}
                className="flex items-center gap-2 text-xs"
              >
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: agent.color }}
                />
                <span className="text-zinc-300 truncate">{agent.name}</span>
                {agent.currentNodeId && (
                  <span className="text-zinc-600 truncate font-mono text-[10px] ml-auto">
                    {agent.currentNodeId.split("::").pop()}
                  </span>
                )}
              </div>
            ))}
          </div>
        </aside>

        {/* Main Graph Canvas */}
        <main className="flex-1 relative">
          <CodebaseGraph
            ref={graphRef}
            nodes={nodes}
            edges={edges}
            agents={agentEntries}
            locks={lockEntries}
          />
        </main>
      </div>

      {/* Bottom Status Bar */}
      <footer className="h-9 border-t border-zinc-800 bg-zinc-900/80 flex items-center px-4 gap-6 text-[11px] text-zinc-500">
        <div className="flex items-center gap-1.5">
          {connected ? (
            <>
              <Wifi className="w-3 h-3 text-emerald-400" />
              <span className="text-emerald-400">Connected</span>
            </>
          ) : (
            <>
              <WifiOff className="w-3 h-3 text-red-400" />
              <span className="text-red-400">Disconnected</span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <Database className="w-3 h-3" />
          <span>
            SQLite:{" "}
            {stats.sqliteMemoryMB > 0
              ? `${stats.sqliteMemoryMB.toFixed(1)} MB`
              : "-- MB"}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <Activity className="w-3 h-3" />
          <span>
            TXN:{" "}
            {stats.txnSpeed > 0 ? `${stats.txnSpeed.toFixed(0)}/s` : "--/s"}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <Users className="w-3 h-3" />
          <span>{nodes.length} nodes · {edges.length} edges</span>
        </div>

        <div className="flex items-center gap-1.5 ml-auto">
          {stats.synced ? (
            <>
              <CheckCircle2 className="w-3 h-3 text-emerald-400" />
              <span className="text-emerald-400">Synced</span>
            </>
          ) : (
            <>
              <XCircle className="w-3 h-3 text-amber-400" />
              <span className="text-amber-400">Syncing...</span>
            </>
          )}
        </div>
      </footer>
    </div>
  );
}
