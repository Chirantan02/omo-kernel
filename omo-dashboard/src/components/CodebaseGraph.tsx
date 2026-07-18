"use client";

import {
  useEffect,
  useRef,
  useImperativeHandle,
  forwardRef,
  useCallback,
} from "react";
import cytoscape, {
  type Core,
  type EventObject,
  type NodeSingular,
} from "cytoscape";
import type { TelemetryNode, TelemetryEdge, AgentInfo, LockInfo } from "@/types/telemetry";

export interface CytoscapeRef {
  highlightNode: (nodeId: string) => void;
}

interface CodebaseGraphProps {
  nodes: TelemetryNode[];
  edges: TelemetryEdge[];
  agents: AgentInfo[];
  locks: LockInfo[];
}

const LOCKED_NODE_CLASS = "locked-node";
const AGENT_NODE_PREFIX = "agent-tag-";

const DARK_THEME = {
  bg: "#09090b",
  node: "#27272a",
  nodeBorder: "#52525b",
  nodeLabel: "#e4e4e7",
  edge: "#3f3f46",
  edgeLabel: "#71717a",
  selectedBorder: "#22d3ee",
  writeLock: "#f97316",
  writeLockGlow: "rgba(249, 115, 22, 0.25)",
  readLock: "#38bdf8",
  readLockGlow: "rgba(56, 189, 248, 0.2)",
};

export const CodebaseGraph = forwardRef<CytoscapeRef, CodebaseGraphProps>(
  function CodebaseGraph({ nodes, edges, agents, locks }, ref) {
    const containerRef = useRef<HTMLDivElement>(null);
    const cyRef = useRef<Core | null>(null);
    const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    // Expose highlightNode to parent
    useImperativeHandle(
      ref,
      () => ({
        highlightNode(nodeId: string) {
          const cy = cyRef.current;
          if (!cy) return;
          const el = cy.getElementById(nodeId);
          if (el.length === 0) return;

          clearTimeout(highlightTimerRef.current);
          el.addClass("node-highlight");
          cy.animate({
            fit: { eles: el, padding: 100 },
            duration: 400,
          });
          highlightTimerRef.current = setTimeout(() => {
            el.removeClass("node-highlight");
          }, 2000);
        },
      }),
      []
    );

    // Initialize Cytoscape once
    useEffect(() => {
      if (!containerRef.current || cyRef.current) return;

      const cy = cytoscape({
        container: containerRef.current,
        style: [
          {
            selector: "node",
            style: {
              "background-color": DARK_THEME.node,
              "border-color": DARK_THEME.nodeBorder,
              "border-width": 1.5,
              color: DARK_THEME.nodeLabel,
              "font-size": "10px",
              label: "data(label)",
              "text-valign": "bottom",
              "text-margin-y": 6,
              "text-wrap": "ellipsis",
              "text-max-width": "120px",
              width: 28,
              height: 28,
              shape: "ellipse",
              "overlay-opacity": 0,
            },
          },
          {
            selector: "edge",
            style: {
              width: 1,
              "line-color": DARK_THEME.edge,
              "target-arrow-color": DARK_THEME.edge,
              "target-arrow-shape": "triangle",
              "curve-style": "bezier",
              "arrow-scale": 0.6,
              color: DARK_THEME.edgeLabel,
              "font-size": "8px",
              label: "data(label)",
              "text-rotation": "autorotate",
              "text-margin-x": 4,
              "overlay-opacity": 0,
            },
          },
          // Write-locked node: orange glow
          {
            selector: `node.${LOCKED_NODE_CLASS}[lockType = "pessimistic_write"]`,
            style: {
              "border-color": DARK_THEME.writeLock,
              "border-width": 3,
              "background-color": DARK_THEME.writeLockGlow,
              "shadow-blur": 12,
              "shadow-color": DARK_THEME.writeLock,
              "shadow-offset-x": 0,
              "shadow-offset-y": 0,
              "shadow-opacity": 0.6,
            } as cytoscape.CssStyleDeclaration,
          },
          // Read-locked node: blue glow
          {
            selector: `node.${LOCKED_NODE_CLASS}[lockType = "shared_read"]`,
            style: {
              "border-color": DARK_THEME.readLock,
              "border-width": 2.5,
              "background-color": DARK_THEME.readLockGlow,
              "shadow-blur": 10,
              "shadow-color": DARK_THEME.readLock,
              "shadow-offset-x": 0,
              "shadow-offset-y": 0,
              "shadow-opacity": 0.5,
            } as cytoscape.CssStyleDeclaration,
          },
          // Highlight pulse
          {
            selector: "node.node-highlight",
            style: {
              "border-color": DARK_THEME.selectedBorder,
              "border-width": 3,
              "shadow-blur": 16,
              "shadow-color": DARK_THEME.selectedBorder,
              "shadow-offset-x": 0,
              "shadow-offset-y": 0,
              "shadow-opacity": 0.8,
              "transition-property":
                "border-color, border-width, shadow-blur, shadow-opacity",
              "transition-duration": 150,
            } as cytoscape.CssStyleDeclaration,
          },
        ],
        layout: { name: "grid" },
        wheelSensitivity: 0.3,
        minZoom: 0.2,
        maxZoom: 4,
      });

      // Tap to focus
      cy.on("tap", "node", (_evt: EventObject) => {
        const node = _evt.target as NodeSingular;
        cy.animate({
          fit: { eles: node, padding: 80 },
          duration: 300,
        });
      });

      // Right-click/tap to show context (basic)
      cy.on("cxttap", "node", (_evt: EventObject) => {
        const node = _evt.target as NodeSingular;
        console.log("[Graph] Context on:", node.id(), node.data());
      });

      cyRef.current = cy;

      // Handle resize
      const resizeObserver = new ResizeObserver(() => {
        cy.resize();
        cy.fit(undefined, 40);
      });
      resizeObserver.observe(containerRef.current);

      return () => {
        clearTimeout(highlightTimerRef.current);
        resizeObserver.disconnect();
        cy.destroy();
        cyRef.current = null;
      };
    }, []);

    // Sync graph data
    useEffect(() => {
      const cy = cyRef.current;
      if (!cy) return;

      // Batch add/update nodes
      const currentIds = new Set(cy.nodes().map((n) => n.id()));

      const toAdd = nodes.filter((n) => !currentIds.has(n.id));
      cy.add(
        toAdd.map((n) => ({
          group: "nodes",
          data: { id: n.id, label: n.label },
        }))
      );

      // Remove stale nodes
      const incomingIds = new Set(nodes.map((n) => n.id));
      cy.nodes().forEach((el) => {
        if (!incomingIds.has(el.id())) {
          cy.remove(el);
        }
      });

      // Batch add/update edges
      const currentEdgeIds = new Set(cy.edges().map((e) => e.id() || `${e.data("source")}-${e.data("target")}`));

      edges.forEach((e) => {
        const edgeId = e.id || `${e.source}-${e.target}`;
        if (!currentEdgeIds.has(edgeId)) {
          cy.add({
            group: "edges",
            data: {
              id: edgeId,
              source: e.source,
              target: e.target,
              label: e.label,
            },
          });
        }
      });

      // Remove stale edges
      const incomingEdgeIds = new Set(
        edges.map((e) => e.id || `${e.source}-${e.target}`)
      );
      cy.edges().forEach((el) => {
        if (!incomingEdgeIds.has(el.id())) {
          cy.remove(el);
        }
      });

      // Run layout
      const layout = cy.layout({
        name: "cose",
        animate: true,
        animationDuration: 600,
        padding: 40,
        nodeRepulsion: () => 8000,
        idealEdgeLength: () => 120,
        gravity: 0.25,
      });
      layout.run();
    }, [nodes, edges]);

    // Sync lock states
    useEffect(() => {
      const cy = cyRef.current;
      if (!cy) return;

      const lockMap = new Map(locks.map((l) => [l.nodeId, l]));

      cy.nodes().forEach((el) => {
        const nodeId = el.id();
        const lock = lockMap.get(nodeId);
        if (lock) {
          el.addClass(LOCKED_NODE_CLASS);
          el.data("lockType", lock.lockType);
        } else {
          el.removeClass(LOCKED_NODE_CLASS);
          el.data("lockType", null);
        }
      });
    }, [locks]);

    // Sync agent tags (float labels above nodes)
    useEffect(() => {
      const cy = cyRef.current;
      if (!cy) return;

      // Remove old agent tags
      cy.getElementById(`${AGENT_NODE_PREFIX}*`).forEach((el) => {
        if (el.id().startsWith(AGENT_NODE_PREFIX)) {
          cy.remove(el);
        }
      });

      // Add agent tags as floating labels above their current node
      agents.forEach((agent) => {
        if (!agent.currentNodeId) return;

        const targetNode = cy.getElementById(agent.currentNodeId);
        if (targetNode.length === 0) return;

        const tagId = `${AGENT_NODE_PREFIX}${agent.id}`;
        const pos = targetNode.position();

        const tagEl: cytoscape.NodeDataDefinition & {
          position: { x: number; y: number };
          classes?: string;
        } = {
          group: "nodes",
          data: { id: tagId, label: agent.name },
          position: { x: pos.x, y: pos.y - 32 },
          classes: "agent-tag",
        };
        cy.add(tagEl as unknown as cytoscape.ElementDefinition);

        // Style the agent tag
        cy.style()
          .selector(`#${tagId}`)
          .style({
            "background-color": agent.color,
            "border-color": "transparent",
            "border-width": 0,
            color: "#09090b",
            "font-size": "9px",
            "font-weight": 600,
            "text-valign": "center",
            "text-halign": "center",
            width: 8,
            height: 8,
            shape: "ellipse",
            "overlay-opacity": 0,
            label: "",
          } as cytoscape.CssStyleDeclaration)
          .update();

        // Also add a text label node below the dot
        const labelId = `${AGENT_NODE_PREFIX}${agent.id}-label`;
        const labelEl: cytoscape.NodeDataDefinition & {
          position: { x: number; y: number };
          classes?: string;
        } = {
          group: "nodes",
          data: { id: labelId, label: agent.name },
          position: { x: pos.x, y: pos.y - 22 },
          classes: "agent-label",
        };
        cy.add(labelEl as unknown as cytoscape.ElementDefinition);

        cy.style()
          .selector(`#${labelId}`)
          .style({
            "background-color": "transparent",
            "border-color": "transparent",
            "border-width": 0,
            color: agent.color,
            "font-size": "8px",
            "font-weight": 600,
            "text-valign": "top",
            "text-halign": "center",
            "text-wrap": "none",
            width: 1,
            height: 1,
            shape: "rectangle",
            "overlay-opacity": 0,
          } as cytoscape.CssStyleDeclaration)
          .update();
      });
    }, [agents]);

    const handleNodeClick = useCallback(
      (nodeId: string) => {
        const cy = cyRef.current;
        if (!cy) return;
        const el = cy.getElementById(nodeId);
        if (el.length) {
          cy.animate({
            fit: { eles: el, padding: 80 },
            duration: 300,
          });
        }
      },
      []
    );

    return (
      <div className="relative w-full h-full">
        <div ref={containerRef} className="w-full h-full" />

        {/* Zoom controls */}
        <div className="absolute bottom-4 right-4 flex flex-col gap-1">
          <button
            onClick={() => {
              const cy = cyRef.current;
              if (cy) cy.zoom(cy.zoom() * 1.3);
            }}
            className="w-7 h-7 flex items-center justify-center rounded bg-zinc-800/80 hover:bg-zinc-700 text-zinc-400 text-sm border border-zinc-700"
          >
            +
          </button>
          <button
            onClick={() => {
              const cy = cyRef.current;
              if (cy) cy.zoom(cy.zoom() / 1.3);
            }}
            className="w-7 h-7 flex items-center justify-center rounded bg-zinc-800/80 hover:bg-zinc-700 text-zinc-400 text-sm border border-zinc-700"
          >
            −
          </button>
          <button
            onClick={() => {
              const cy = cyRef.current;
              if (cy) cy.fit(undefined, 40);
            }}
            className="w-7 h-7 flex items-center justify-center rounded bg-zinc-800/80 hover:bg-zinc-700 text-zinc-400 text-xs border border-zinc-700"
            title="Fit to view"
          >
            ⊞
          </button>
        </div>
      </div>
    );
  }
);
