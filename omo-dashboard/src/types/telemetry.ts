export interface TelemetryNode {
  id: string;
  label: string;
  type: "file" | "function" | "class" | "symbol";
  path?: string;
}

export interface TelemetryEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
}

export interface AgentInfo {
  id: string;
  name: string;
  currentNodeId: string | null;
  color: string;
}

export interface LockInfo {
  nodeId: string;
  lockType: "pessimistic_write" | "shared_read";
  agentId: string;
}

export interface GraphState {
  nodes: TelemetryNode[];
  edges: TelemetryEdge[];
  agents: Map<string, AgentInfo>;
  locks: Map<string, LockInfo>;
}

export type TelemetryMessage =
  | { type: "INIT_GRAPH"; nodes: TelemetryNode[]; edges: TelemetryEdge[] }
  | { type: "AGENT_MOVE"; agentId: string; agentName: string; nodeId: string }
  | {
      type: "LOCK_CHANGE";
      nodeId: string;
      symbolId: number;
      lockType: "pessimistic_write" | "shared_read";
      agentId: string;
      action: "acquire" | "release";
    }
  | { type: "SYMBOL_UPDATE"; filePath: string; symbolCount: number };

export interface DashboardStats {
  sqliteMemoryMB: number;
  txnSpeed: number;
  activeConnections: number;
  synced: boolean;
  lastSymbolUpdate?: string;
  symbolCount?: number;
}
