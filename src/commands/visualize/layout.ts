/**
 * Graph layout for screen-state maps, using ELK's layered algorithm.
 *
 * UX flows are not DAGs: back, cancel and retry make cycles. ELK breaks
 * cycles, orders layers to cut crossings, routes edges orthogonally around
 * nodes, places edge labels, and lays out nested (compound) states as
 * boxes that contain their children.
 *
 * Layout runs once, when the visualizer HTML is generated. The HTML gets
 * plain coordinates and edge paths, so it stays a single file with no
 * layout engine inside it. The same input always gives the same layout.
 */

import type { ScreenState, GraphTransition } from "./types";

export interface NodePosition {
  x: number;
  y: number;
}

export interface LayoutNode extends NodePosition {
  id: string;
  width: number;
  height: number;
  isGroup: boolean;
  depth: number;
}

export interface LayoutEdge {
  id: string;
  /** SVG path data in map coordinates. */
  d: string;
  label?: { x: number; y: number };
}

export interface GraphLayout {
  nodes: Map<string, LayoutNode>;
  edges: Map<string, LayoutEdge>;
  width: number;
  height: number;
}

/** Size of a screen card (.graph-node in the visualizer CSS). */
export const NODE_WIDTH = 220;
export const NODE_HEIGHT = 476;
/** Margin around the whole map, matching the old layout's origin. */
const MARGIN = 80;
const GROUP_PADDING = "[top=48,left=32,bottom=32,right=32]";

export function labelWidth(label: string): number {
  return label.length * 5.2 + 12;
}

interface ElkNode {
  id: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  children?: ElkNode[];
  layoutOptions?: Record<string, string>;
}

interface ElkEdge {
  id: string;
  sources: string[];
  targets: string[];
  labels?: Array<{ text: string; width: number; height: number; x?: number; y?: number }>;
  sections?: Array<{
    startPoint: { x: number; y: number };
    endPoint: { x: number; y: number };
    bendPoints?: Array<{ x: number; y: number }>;
  }>;
}

interface ElkGraph extends ElkNode {
  edges: ElkEdge[];
}

const ROOT_OPTIONS: Record<string, string> = {
  "elk.algorithm": "layered",
  "elk.direction": "RIGHT",
  "elk.hierarchyHandling": "INCLUDE_CHILDREN",
  "elk.edgeRouting": "ORTHOGONAL",
  "elk.layered.cycleBreaking.strategy": "DEPTH_FIRST",
  "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
  "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
  "elk.layered.spacing.nodeNodeBetweenLayers": "140",
  "elk.spacing.nodeNode": "60",
  "elk.spacing.edgeNode": "30",
  "elk.spacing.edgeEdge": "16",
  "elk.edgeLabels.placement": "CENTER",
  "elk.json.edgeCoords": "ROOT",
  "elk.json.shapeCoords": "ROOT",
};

let elkInstance: { layout(g: ElkGraph): Promise<ElkGraph>; terminateWorker(): void } | null = null;

/**
 * ELK runs in a Bun worker. The bundled build's in-process fallback keeps
 * timers alive and would stop the CLI from exiting.
 */
async function getElk() {
  if (elkInstance) return elkInstance;
  const { default: ELKApi } = await import("elkjs/lib/elk-api.js");
  const workerUrl = Bun.resolveSync("elkjs/lib/elk-worker.min.js", import.meta.dir);
  elkInstance = new (ELKApi as any)({ workerUrl });
  return elkInstance!;
}

/** Stop the layout worker. Safe to call when it never started. */
export function shutdownLayout(): void {
  if (elkInstance) {
    elkInstance.terminateWorker();
    elkInstance = null;
  }
}

/**
 * Lay out a set of screen states and the transitions between them.
 * States whose parent is in the set are drawn inside it.
 */
export async function computeGraphLayout(
  stateSubset: ScreenState[],
  transitionSubset: GraphTransition[]
): Promise<GraphLayout> {
  const ids = new Set(stateSubset.map((s) => s.id));
  const childrenOf = new Map<string | null, ScreenState[]>();
  for (const s of stateSubset) {
    const parent = s.parent && ids.has(s.parent) ? s.parent : null;
    if (!childrenOf.has(parent)) childrenOf.set(parent, []);
    childrenOf.get(parent)!.push(s);
  }

  const build = (s: ScreenState): ElkNode => {
    const kids = childrenOf.get(s.id) || [];
    if (kids.length === 0) return { id: s.id, width: NODE_WIDTH, height: NODE_HEIGHT };
    return {
      id: s.id,
      layoutOptions: { "elk.padding": GROUP_PADDING },
      children: kids.map(build),
    };
  };

  const edges: ElkEdge[] = [];
  for (const t of transitionSubset) {
    if (!ids.has(t.from) || !ids.has(t.to)) continue;
    const e: ElkEdge = { id: t.id, sources: [t.from], targets: [t.to] };
    if (t.action) e.labels = [{ text: t.action, width: labelWidth(t.action), height: 16 }];
    edges.push(e);
  }

  const graph: ElkGraph = {
    id: "__root__",
    layoutOptions: ROOT_OPTIONS,
    children: (childrenOf.get(null) || []).map(build),
    edges,
  };

  const elk = await getElk();
  const out = await elk.layout(graph);

  const nodes = new Map<string, LayoutNode>();
  let width = 0;
  let height = 0;
  const visit = (n: ElkNode, depth: number) => {
    const node: LayoutNode = {
      id: n.id,
      x: Math.round((n.x || 0) + MARGIN),
      y: Math.round((n.y || 0) + MARGIN),
      width: Math.round(n.width || NODE_WIDTH),
      height: Math.round(n.height || NODE_HEIGHT),
      isGroup: !!(n.children && n.children.length),
      depth,
    };
    nodes.set(n.id, node);
    width = Math.max(width, node.x + node.width + MARGIN);
    height = Math.max(height, node.y + node.height + MARGIN);
    for (const c of n.children || []) visit(c, depth + 1);
  };
  for (const c of out.children || []) visit(c, 0);

  const layoutEdges = new Map<string, LayoutEdge>();
  for (const e of collectEdges(out)) {
    const section = e.sections?.[0];
    if (!section) continue;
    const pts = [section.startPoint, ...(section.bendPoints || []), section.endPoint].map((p) => ({
      x: Math.round(p.x + MARGIN),
      y: Math.round(p.y + MARGIN),
    }));
    const d = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x},${p.y}`).join(" ");
    const lbl = e.labels?.[0];
    layoutEdges.set(e.id, {
      id: e.id,
      d,
      label:
        lbl && lbl.x !== undefined && lbl.y !== undefined
          ? { x: Math.round(lbl.x + lbl.width / 2 + MARGIN), y: Math.round(lbl.y + lbl.height / 2 + MARGIN) }
          : undefined,
    });
  }

  return { nodes, edges: layoutEdges, width, height };
}

function collectEdges(n: ElkGraph | ElkNode): ElkEdge[] {
  const own = ((n as ElkGraph).edges || []) as ElkEdge[];
  return [...own, ...(n.children || []).flatMap((c) => collectEdges(c))];
}

/** Serializable form embedded in the HTML for the client to draw edges. */
export function layoutToJson(layout: GraphLayout): {
  nodes: Record<string, { x: number; y: number }>;
  edges: Record<string, LayoutEdge>;
} {
  const nodes: Record<string, { x: number; y: number }> = {};
  for (const [id, n] of layout.nodes) nodes[id] = { x: n.x, y: n.y };
  const edges: Record<string, LayoutEdge> = {};
  for (const [id, e] of layout.edges) edges[id] = e;
  return { nodes, edges };
}
