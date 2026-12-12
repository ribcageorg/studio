import type {
  GraphDirection,
  GraphEdge,
  GraphLayout,
  GraphRenderNode,
  LayoutEdge,
  LayoutGroup,
  LayoutNode,
  LayoutPortPosition,
  ParsedGraph,
  Point2D,
} from './types';

export interface GraphLayoutOptions {
  direction?: GraphDirection;
  compact?: boolean;
  includeTfEdges?: boolean;
}

interface LayoutMetrics {
  headerHeight: number;
  portRowHeight: number;
  portPaddingY: number;
  minNodeWidth: number;
  maxNodeWidth: number;
  tbMinWidth: number;
  tbPortStripHeight: number;
  layerGap: number;
  nodeGap: number;
  canvasPadX: number;
  canvasPadY: number;
  groupPadX: number;
  groupPadTop: number;
  groupPadBottom: number;
  charWidth: number;
  monoCharWidth: number;
}

function getMetrics(compact: boolean): LayoutMetrics {
  if (compact) {
    return {
      headerHeight: 30,
      portRowHeight: 19,
      portPaddingY: 7,
      minNodeWidth: 164,
      maxNodeWidth: 270,
      tbMinWidth: 156,
      tbPortStripHeight: 22,
      layerGap: 68,
      nodeGap: 22,
      canvasPadX: 6,
      canvasPadY: 6,
      groupPadX: 14,
      groupPadTop: 26,
      groupPadBottom: 12,
      charWidth: 6.8,
      monoCharWidth: 6.1,
    };
  }
  return {
    headerHeight: 36,
    portRowHeight: 22,
    portPaddingY: 9,
    minNodeWidth: 192,
    maxNodeWidth: 310,
    tbMinWidth: 184,
    tbPortStripHeight: 24,
    layerGap: 92,
    nodeGap: 34,
    canvasPadX: 8,
    canvasPadY: 8,
    groupPadX: 16,
    groupPadTop: 34,
    groupPadBottom: 14,
    charWidth: 7.4,
    monoCharWidth: 6.6,
  };
}

function measureNodeSize(
  node: GraphRenderNode,
  direction: GraphDirection,
  m: LayoutMetrics,
): { width: number; height: number; headerHeight: number } {
  const badgeChars = node.badge.length + 2;
  const titleWidth =
    node.displayName.length * m.charWidth + badgeChars * m.monoCharWidth + 40;
  const subtitleWidth = node.subtitle ? node.subtitle.length * m.monoCharWidth + 28 : 0;

  if (direction === 'LR') {
    const maxInLen = node.inputs.reduce((acc, p) => Math.max(acc, p.name.length), 0);
    const maxOutLen = node.outputs.reduce((acc, p) => Math.max(acc, p.name.length), 0);
    const portsWidth =
      (maxInLen + maxOutLen) * m.monoCharWidth +
      (maxInLen > 0 && maxOutLen > 0 ? 44 : 28);
    const width = Math.ceil(
      Math.max(m.minNodeWidth, Math.min(m.maxNodeWidth, Math.max(titleWidth, subtitleWidth, portsWidth))),
    );
    const rows = Math.max(node.inputs.length, node.outputs.length, 1);
    const subtitleExtra = node.subtitle ? 12 : 0;
    const headerHeight = m.headerHeight + subtitleExtra;
    const bodyHeight = rows * m.portRowHeight + m.portPaddingY * 2;
    return { width, height: Math.ceil(headerHeight + bodyHeight), headerHeight };
  }

  // TB mode: inputs on top strip, outputs on bottom strip
  const inRowWidth =
    node.inputs.reduce((sum, p) => sum + Math.max(36, p.name.length * m.monoCharWidth + 16), 0) +
    Math.max(0, node.inputs.length - 1) * 8 +
    16;
  const outRowWidth =
    node.outputs.reduce((sum, p) => sum + Math.max(36, p.name.length * m.monoCharWidth + 16), 0) +
    Math.max(0, node.outputs.length - 1) * 8 +
    16;
  const width = Math.ceil(
    Math.max(m.tbMinWidth, Math.min(m.maxNodeWidth + 40, Math.max(titleWidth, subtitleWidth, inRowWidth, outRowWidth))),
  );
  const subtitleExtra = node.subtitle ? 12 : 0;
  const headerHeight = m.headerHeight + subtitleExtra;
  const topStrip = node.inputs.length > 0 ? m.tbPortStripHeight : 6;
  const bottomStrip = node.outputs.length > 0 ? m.tbPortStripHeight : 6;
  return {
    width,
    height: Math.ceil(headerHeight + topStrip + bottomStrip),
    headerHeight,
  };
}

/**
 * Deterministically detects cycle-closing back-edges so longest-path layering
 * is guaranteed to terminate even on feedback graphs.
 */
function findBackEdges(nodes: GraphRenderNode[], edges: GraphEdge[]): Set<string> {
  const backEdgeIds = new Set<string>();
  const outgoing = new Map<string, GraphEdge[]>();
  const inDegree = new Map<string, number>();

  for (const n of nodes) {
    outgoing.set(n.id, []);
    inDegree.set(n.id, 0);
  }

  for (const edge of edges) {
    if (edge.isFeedback || edge.sourceNodeId === edge.targetNodeId) {
      backEdgeIds.add(edge.id);
      continue;
    }
    outgoing.get(edge.sourceNodeId)?.push(edge);
    inDegree.set(edge.targetNodeId, (inDegree.get(edge.targetNodeId) ?? 0) + 1);
  }

  // Deterministic DFS starting from zero-in-degree roots, then remaining nodes
  const state = new Map<string, 0 | 1 | 2>(); // 0 = unvisited, 1 = visiting, 2 = done
  for (const n of nodes) state.set(n.id, 0);

  const orderedIds = [...nodes]
    .sort((a, b) => {
      const degDiff = (inDegree.get(a.id) ?? 0) - (inDegree.get(b.id) ?? 0);
      if (degDiff !== 0) return degDiff;
      return a.id.localeCompare(b.id);
    })
    .map((n) => n.id);

  const dfs = (u: string): void => {
    state.set(u, 1);
    const outs = outgoing.get(u) ?? [];
    for (const e of outs) {
      const v = e.targetNodeId;
      const st = state.get(v) ?? 0;
      if (st === 1) {
        backEdgeIds.add(e.id);
      } else if (st === 0) {
        dfs(v);
      }
    }
    state.set(u, 2);
  };

  for (const id of orderedIds) {
    if (state.get(id) === 0) {
      dfs(id);
    }
  }

  return backEdgeIds;
}

/**
 * Longest-path topological rank assignment on the acyclic graph.
 */
function assignLayers(
  nodes: GraphRenderNode[],
  dagEdges: GraphEdge[],
): Map<string, number> {
  const rank = new Map<string, number>();
  const incoming = new Map<string, string[]>();
  const outgoing = new Map<string, string[]>();
  const inDeg = new Map<string, number>();

  for (const n of nodes) {
    rank.set(n.id, 0);
    incoming.set(n.id, []);
    outgoing.set(n.id, []);
    inDeg.set(n.id, 0);
  }

  for (const e of dagEdges) {
    incoming.get(e.targetNodeId)?.push(e.sourceNodeId);
    outgoing.get(e.sourceNodeId)?.push(e.targetNodeId);
    inDeg.set(e.targetNodeId, (inDeg.get(e.targetNodeId) ?? 0) + 1);
  }

  // Kahn's algorithm in deterministic sorted order
  const queue: string[] = [];
  for (const n of nodes) {
    if ((inDeg.get(n.id) ?? 0) === 0) {
      queue.push(n.id);
    }
  }
  queue.sort();

  const topo: string[] = [];
  while (queue.length > 0) {
    const u = queue.shift()!;
    topo.push(u);
    const uRank = rank.get(u) ?? 0;
    for (const v of outgoing.get(u) ?? []) {
      const nextRank = Math.max(rank.get(v) ?? 0, uRank + 1);
      rank.set(v, nextRank);
      const deg = (inDeg.get(v) ?? 1) - 1;
      inDeg.set(v, deg);
      if (deg === 0) {
        queue.push(v);
        queue.sort();
      }
    }
  }

  // Push pure boundary sinks to the rightmost/bottommost layer when there are >= 2 layers
  let maxRank = 0;
  for (const r of rank.values()) {
    if (r > maxRank) maxRank = r;
  }
  if (maxRank > 0) {
    for (const n of nodes) {
      if (n.role === 'sink' && (outgoing.get(n.id)?.length ?? 0) === 0) {
        rank.set(n.id, maxRank);
      }
    }
  }

  // Pull pure sources / contracts with no incoming edges to layer 0 (already 0)
  return rank;
}

/**
 * Sugiyama barycenter crossing reduction across layers.
 * Preserves deterministic tie-breaking and keeps nodes in the same gate group adjacent.
 */
function orderLayersBarycenter(
  nodes: GraphRenderNode[],
  dagEdges: GraphEdge[],
  rankMap: Map<string, number>,
): GraphRenderNode[][] {
  let maxRank = 0;
  for (const r of rankMap.values()) {
    if (r > maxRank) maxRank = r;
  }

  const layers: GraphRenderNode[][] = Array.from({ length: maxRank + 1 }, () => []);
  const roleWeight: Record<GraphRenderNode['role'], number> = {
    contract: 0,
    source: 1,
    unresolved: 2,
    node: 3,
    mux: 4,
    sink: 5,
  };

  for (const n of nodes) {
    const r = rankMap.get(n.id) ?? 0;
    layers[r]!.push(n);
  }

  for (const layer of layers) {
    layer.sort((a, b) => {
      const gA = a.gateIds[0] ?? '';
      const gB = b.gateIds[0] ?? '';
      if (gA !== gB) return gA.localeCompare(gB);
      const rw = roleWeight[a.role] - roleWeight[b.role];
      if (rw !== 0) return rw;
      return a.id.localeCompare(b.id);
    });
  }

  const parentsOf = new Map<string, string[]>();
  const childrenOf = new Map<string, string[]>();
  for (const n of nodes) {
    parentsOf.set(n.id, []);
    childrenOf.set(n.id, []);
  }
  for (const e of dagEdges) {
    parentsOf.get(e.targetNodeId)?.push(e.sourceNodeId);
    childrenOf.get(e.sourceNodeId)?.push(e.targetNodeId);
  }

  const buildOrderIndex = (): Map<string, number> => {
    const idx = new Map<string, number>();
    for (const layer of layers) {
      for (let i = 0; i < layer.length; i += 1) {
        idx.set(layer[i]!.id, i);
      }
    }
    return idx;
  };

  const sortLayerByNeighbors = (layerIdx: number, neighborsMap: Map<string, string[]>): void => {
    const layer = layers[layerIdx];
    if (!layer || layer.length <= 1) return;
    const orderIdx = buildOrderIndex();

    const bary = new Map<string, number>();
    for (let i = 0; i < layer.length; i += 1) {
      const node = layer[i]!;
      const neighbors = neighborsMap.get(node.id) ?? [];
      if (neighbors.length === 0) {
        bary.set(node.id, i);
      } else {
        const sum = neighbors.reduce((acc, nid) => acc + (orderIdx.get(nid) ?? i), 0);
        bary.set(node.id, sum / neighbors.length);
      }
    }

    // Keep same-gate nodes grouped by averaging their group's barycenter
    const gateBary = new Map<string, number>();
    const gateCounts = new Map<string, number>();
    for (const node of layer) {
      const gid = node.gateIds[0];
      if (!gid) continue;
      gateBary.set(gid, (gateBary.get(gid) ?? 0) + (bary.get(node.id) ?? 0));
      gateCounts.set(gid, (gateCounts.get(gid) ?? 0) + 1);
    }

    layer.sort((a, b) => {
      const gA = a.gateIds[0];
      const gB = b.gateIds[0];
      const scoreA = gA ? (gateBary.get(gA)! / gateCounts.get(gA)!) : bary.get(a.id)!;
      const scoreB = gB ? (gateBary.get(gB)! / gateCounts.get(gB)!) : bary.get(b.id)!;
      if (Math.abs(scoreA - scoreB) > 1e-6) return scoreA - scoreB;
      if (gA !== gB) return (gA ?? '').localeCompare(gB ?? '');
      const localDiff = (bary.get(a.id) ?? 0) - (bary.get(b.id) ?? 0);
      if (Math.abs(localDiff) > 1e-6) return localDiff;
      return a.id.localeCompare(b.id);
    });
  };

  for (let sweep = 0; sweep < 4; sweep += 1) {
    for (let l = 1; l < layers.length; l += 1) {
      sortLayerByNeighbors(l, parentsOf);
    }
    for (let l = layers.length - 2; l >= 0; l -= 1) {
      sortLayerByNeighbors(l, childrenOf);
    }
  }

  return layers;
}

function computePorts(
  node: GraphRenderNode,
  x: number,
  y: number,
  width: number,
  height: number,
  headerHeight: number,
  direction: GraphDirection,
  m: LayoutMetrics,
): { inputs: LayoutPortPosition[]; outputs: LayoutPortPosition[]; tfAnchor: Point2D } {
  const inputs: LayoutPortPosition[] = [];
  const outputs: LayoutPortPosition[] = [];

  if (direction === 'LR') {
    const bodyTop = y + headerHeight + m.portPaddingY;
    for (let i = 0; i < node.inputs.length; i += 1) {
      const port = node.inputs[i]!;
      const py = bodyTop + i * m.portRowHeight + m.portRowHeight / 2;
      inputs.push({
        portId: port.id,
        nodeId: node.id,
        name: port.name,
        direction: 'in',
        x,
        y: py,
        labelX: x + 10,
        labelY: py,
      });
    }
    for (let i = 0; i < node.outputs.length; i += 1) {
      const port = node.outputs[i]!;
      const py = bodyTop + i * m.portRowHeight + m.portRowHeight / 2;
      outputs.push({
        portId: port.id,
        nodeId: node.id,
        name: port.name,
        direction: 'out',
        x: x + width,
        y: py,
        labelX: x + width - 10,
        labelY: py,
      });
    }
    return {
      inputs,
      outputs,
      tfAnchor: { x: x + width * 0.5, y },
    };
  }

  // TB direction: inputs distributed along top edge, outputs along bottom edge
  const inCount = node.inputs.length;
  for (let i = 0; i < inCount; i += 1) {
    const port = node.inputs[i]!;
    const px = x + ((i + 0.5) / inCount) * width;
    inputs.push({
      portId: port.id,
      nodeId: node.id,
      name: port.name,
      direction: 'in',
      x: px,
      y,
      labelX: px,
      labelY: y + 13,
    });
  }

  const outCount = node.outputs.length;
  for (let i = 0; i < outCount; i += 1) {
    const port = node.outputs[i]!;
    const px = x + ((i + 0.5) / outCount) * width;
    outputs.push({
      portId: port.id,
      nodeId: node.id,
      name: port.name,
      direction: 'out',
      x: px,
      y: y + height,
      labelX: px,
      labelY: y + height - 9,
    });
  }

  return {
    inputs,
    outputs,
    tfAnchor: { x, y: y + height * 0.5 },
  };
}

function cubicBezierPoint(p0: Point2D, p1: Point2D, p2: Point2D, p3: Point2D, t: number): Point2D {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;
  return {
    x: uuu * p0.x + 3 * uu * t * p1.x + 3 * u * tt * p2.x + ttt * p3.x,
    y: uuu * p0.y + 3 * uu * t * p1.y + 3 * u * tt * p2.y + ttt * p3.y,
  };
}

function buildEdgePath(
  source: Point2D,
  target: Point2D,
  direction: GraphDirection,
  isBackEdge: boolean,
  isTf: boolean,
  sourceNode: LayoutNode,
  targetNode: LayoutNode,
): { path: string; labelPoint: Point2D } {
  const r = (v: number): number => Math.round(v * 10) / 10;

  if (isBackEdge) {
    if (direction === 'LR') {
      const archY = Math.min(sourceNode.y, targetNode.y) - 34;
      const c1: Point2D = { x: source.x + 48, y: archY };
      const c2: Point2D = { x: target.x - 48, y: archY };
      return {
        path: `M ${r(source.x)} ${r(source.y)} C ${r(c1.x)} ${r(c1.y)}, ${r(c2.x)} ${r(c2.y)}, ${r(target.x)} ${r(target.y)}`,
        labelPoint: cubicBezierPoint(source, c1, c2, target, 0.5),
      };
    }
    const archX = Math.max(sourceNode.x + sourceNode.width, targetNode.x + targetNode.width) + 38;
    const c1: Point2D = { x: archX, y: source.y + 36 };
    const c2: Point2D = { x: archX, y: target.y - 36 };
    return {
      path: `M ${r(source.x)} ${r(source.y)} C ${r(c1.x)} ${r(c1.y)}, ${r(c2.x)} ${r(c2.y)}, ${r(target.x)} ${r(target.y)}`,
      labelPoint: cubicBezierPoint(source, c1, c2, target, 0.5),
    };
  }

  if (isTf) {
    if (direction === 'LR') {
      const dx = Math.max(44, Math.min(160, Math.abs(target.x - source.x) * 0.45));
      const c1: Point2D = { x: source.x + dx, y: source.y };
      const c2: Point2D = { x: target.x, y: target.y - Math.max(42, Math.abs(target.y - source.y) * 0.45) };
      return {
        path: `M ${r(source.x)} ${r(source.y)} C ${r(c1.x)} ${r(c1.y)}, ${r(c2.x)} ${r(c2.y)}, ${r(target.x)} ${r(target.y)}`,
        labelPoint: cubicBezierPoint(source, c1, c2, target, 0.5),
      };
    }
    const dy = Math.max(40, Math.min(150, Math.abs(target.y - source.y) * 0.45));
    const c1: Point2D = { x: source.x, y: source.y + dy };
    const c2: Point2D = { x: target.x - Math.max(40, Math.abs(target.x - source.x) * 0.45), y: target.y };
    return {
      path: `M ${r(source.x)} ${r(source.y)} C ${r(c1.x)} ${r(c1.y)}, ${r(c2.x)} ${r(c2.y)}, ${r(target.x)} ${r(target.y)}`,
      labelPoint: cubicBezierPoint(source, c1, c2, target, 0.5),
    };
  }

  if (direction === 'LR') {
    const span = target.x - source.x;
    const dx = span >= 0 ? Math.max(42, Math.min(180, span * 0.48)) : Math.max(54, Math.abs(span) * 0.35);
    const c1: Point2D = { x: source.x + dx, y: source.y };
    const c2: Point2D = { x: target.x - dx, y: target.y };
    return {
      path: `M ${r(source.x)} ${r(source.y)} C ${r(c1.x)} ${r(c1.y)}, ${r(c2.x)} ${r(c2.y)}, ${r(target.x)} ${r(target.y)}`,
      labelPoint: cubicBezierPoint(source, c1, c2, target, 0.5),
    };
  }

  const span = target.y - source.y;
  const dy = span >= 0 ? Math.max(36, Math.min(160, span * 0.48)) : Math.max(50, Math.abs(span) * 0.35);
  const c1: Point2D = { x: source.x, y: source.y + dy };
  const c2: Point2D = { x: target.x, y: target.y - dy };
  return {
    path: `M ${r(source.x)} ${r(source.y)} C ${r(c1.x)} ${r(c1.y)}, ${r(c2.x)} ${r(c2.y)}, ${r(target.x)} ${r(target.y)}`,
    labelPoint: cubicBezierPoint(source, c1, c2, target, 0.5),
  };
}

/**
 * Computes a deterministic, non-overlapping Sugiyama layered-DAG layout for a `ParsedGraph`
 * in either `LR` (left-to-right) or `TB` (top-to-bottom) orientation.
 */
export function layoutGraph(
  graph: ParsedGraph,
  options: GraphLayoutOptions = {},
): GraphLayout {
  const direction: GraphDirection = options.direction === 'TB' ? 'TB' : 'LR';
  const compact = Boolean(options.compact);
  const includeTfEdges = options.includeTfEdges !== false;
  const m = getMetrics(compact);

  if (graph.nodes.length === 0) {
    return {
      direction,
      width: 320,
      height: 180,
      nodes: [],
      nodesById: {},
      edges: [],
      groups: [],
    };
  }

  const activeEdges = graph.edges.filter((e) => includeTfEdges || e.kind !== 'tf');
  // Prioritize non-TF edges for primary topology, then include TF edges if they don't break cycles
  const backEdgeIds = findBackEdges(graph.nodes, activeEdges);
  const dagEdges = activeEdges.filter((e) => !backEdgeIds.has(e.id));

  const rankMap = assignLayers(graph.nodes, dagEdges);
  const layers = orderLayersBarycenter(graph.nodes, dagEdges, rankMap);

  // Measure every node
  const measured = new Map<string, { width: number; height: number; headerHeight: number }>();
  for (const n of graph.nodes) {
    measured.set(n.id, measureNodeSize(n, direction, m));
  }

  // Extra spacing when a node transitions across gate boundaries inside the same layer
  const groupGapBonus = m.groupPadTop + m.groupPadBottom;
  const hasGroups = graph.groups.length > 0;
  const effectiveLayerGap = hasGroups ? m.layerGap + m.groupPadX : m.layerGap;

  const layoutNodes: LayoutNode[] = [];
  const nodesById: Record<string, LayoutNode> = {};

  if (direction === 'LR') {
    const colWidths = layers.map((layer) =>
      layer.reduce((max, n) => Math.max(max, measured.get(n.id)!.width), m.minNodeWidth),
    );
    const colHeights = layers.map((layer) => {
      let total = 0;
      for (let i = 0; i < layer.length; i += 1) {
        const n = layer[i]!;
        const prev = i > 0 ? layer[i - 1]! : null;
        if (prev) {
          const prevGate = prev.gateIds[0] ?? '';
          const currGate = n.gateIds[0] ?? '';
          total += prevGate !== currGate ? m.nodeGap + groupGapBonus : m.nodeGap;
        }
        total += measured.get(n.id)!.height;
      }
      return total;
    });
    const maxColHeight = colHeights.reduce((a, b) => Math.max(a, b), 0);

    let cursorX = m.canvasPadX + (hasGroups ? m.groupPadX : 0);
    for (let l = 0; l < layers.length; l += 1) {
      const layer = layers[l]!;
      const colW = colWidths[l]!;
      const colH = colHeights[l]!;
      let cursorY =
        m.canvasPadY +
        (hasGroups ? m.groupPadTop : 0) +
        Math.max(0, (maxColHeight - colH) / 2);

      for (let i = 0; i < layer.length; i += 1) {
        const node = layer[i]!;
        const size = measured.get(node.id)!;
        const prev = i > 0 ? layer[i - 1]! : null;
        if (prev) {
          const prevGate = prev.gateIds[0] ?? '';
          const currGate = node.gateIds[0] ?? '';
          cursorY += prevGate !== currGate ? m.nodeGap + groupGapBonus : m.nodeGap;
        }

        const x = Math.round(cursorX + (colW - size.width) / 2);
        const y = Math.round(cursorY);
        const ports = computePorts(
          node,
          x,
          y,
          size.width,
          size.height,
          size.headerHeight,
          direction,
          m,
        );
        const ln: LayoutNode = {
          node,
          layer: l,
          order: i,
          x,
          y,
          width: size.width,
          height: size.height,
          headerHeight: size.headerHeight,
          inputs: ports.inputs,
          outputs: ports.outputs,
          tfAnchor: ports.tfAnchor,
        };
        layoutNodes.push(ln);
        nodesById[node.id] = ln;
        cursorY += size.height;
      }

      cursorX += colW + effectiveLayerGap;
    }
  } else {
    // TB orientation: each layer is a horizontal row
    const rowHeights = layers.map((layer) =>
      layer.reduce((max, n) => Math.max(max, measured.get(n.id)!.height), 64),
    );
    const rowWidths = layers.map((layer) => {
      let total = 0;
      for (let i = 0; i < layer.length; i += 1) {
        const n = layer[i]!;
        const prev = i > 0 ? layer[i - 1]! : null;
        if (prev) {
          const prevGate = prev.gateIds[0] ?? '';
          const currGate = n.gateIds[0] ?? '';
          total += prevGate !== currGate ? m.nodeGap + m.groupPadX * 2 : m.nodeGap;
        }
        total += measured.get(n.id)!.width;
      }
      return total;
    });
    const maxRowWidth = rowWidths.reduce((a, b) => Math.max(a, b), 0);

    let cursorY = m.canvasPadY + (hasGroups ? m.groupPadTop : 0);
    for (let l = 0; l < layers.length; l += 1) {
      const layer = layers[l]!;
      const rowH = rowHeights[l]!;
      const rowW = rowWidths[l]!;
      let cursorX =
        m.canvasPadX +
        (hasGroups ? m.groupPadX : 0) +
        Math.max(0, (maxRowWidth - rowW) / 2);

      for (let i = 0; i < layer.length; i += 1) {
        const node = layer[i]!;
        const size = measured.get(node.id)!;
        const prev = i > 0 ? layer[i - 1]! : null;
        if (prev) {
          const prevGate = prev.gateIds[0] ?? '';
          const currGate = node.gateIds[0] ?? '';
          cursorX += prevGate !== currGate ? m.nodeGap + m.groupPadX * 2 : m.nodeGap;
        }

        const x = Math.round(cursorX);
        const y = Math.round(cursorY + (rowH - size.height) / 2);
        const ports = computePorts(
          node,
          x,
          y,
          size.width,
          size.height,
          size.headerHeight,
          direction,
          m,
        );
        const ln: LayoutNode = {
          node,
          layer: l,
          order: i,
          x,
          y,
          width: size.width,
          height: size.height,
          headerHeight: size.headerHeight,
          inputs: ports.inputs,
          outputs: ports.outputs,
          tfAnchor: ports.tfAnchor,
        };
        layoutNodes.push(ln);
        nodesById[node.id] = ln;
        cursorX += size.width;
      }

      cursorY += rowH + effectiveLayerGap;
    }
  }

  // Compute group bounding boxes around gate/mux member nodes
  const layoutGroups: LayoutGroup[] = [];
  for (const group of graph.groups) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const memberId of group.memberNodeIds) {
      const ln = nodesById[memberId];
      if (!ln) continue;
      if (ln.x < minX) minX = ln.x;
      if (ln.y < minY) minY = ln.y;
      if (ln.x + ln.width > maxX) maxX = ln.x + ln.width;
      if (ln.y + ln.height > maxY) maxY = ln.y + ln.height;
    }

    if (!Number.isFinite(minX)) continue;
    layoutGroups.push({
      group,
      x: Math.round(minX - m.groupPadX),
      y: Math.round(minY - m.groupPadTop),
      width: Math.round(maxX - minX + m.groupPadX * 2),
      height: Math.round(maxY - minY + m.groupPadTop + m.groupPadBottom),
    });
  }

  // Build smooth cubic Bézier edges connecting exact port anchors
  const layoutEdges: LayoutEdge[] = [];
  for (const edge of activeEdges) {
    const srcNode = nodesById[edge.sourceNodeId];
    const tgtNode = nodesById[edge.targetNodeId];
    if (!srcNode || !tgtNode) continue;

    const srcPort = srcNode.outputs.find((p) => p.name === edge.sourcePortName);
    const sourcePoint: Point2D = srcPort
      ? { x: srcPort.x, y: srcPort.y }
      : direction === 'LR'
        ? { x: srcNode.x + srcNode.width, y: srcNode.y + srcNode.height / 2 }
        : { x: srcNode.x + srcNode.width / 2, y: srcNode.y + srcNode.height };

    let targetPoint: Point2D;
    if (edge.kind === 'tf') {
      targetPoint = { ...tgtNode.tfAnchor };
    } else {
      const tgtPort = tgtNode.inputs.find((p) => p.name === edge.targetPortName);
      targetPoint = tgtPort
        ? { x: tgtPort.x, y: tgtPort.y }
        : direction === 'LR'
          ? { x: tgtNode.x, y: tgtNode.y + tgtNode.height / 2 }
          : { x: tgtNode.x + tgtNode.width / 2, y: tgtNode.y };
    }

    const isBack =
      backEdgeIds.has(edge.id) ||
      (direction === 'LR' && targetPoint.x <= sourcePoint.x && edge.kind !== 'tf') ||
      (direction === 'TB' && targetPoint.y <= sourcePoint.y && edge.kind !== 'tf');

    const { path, labelPoint } = buildEdgePath(
      sourcePoint,
      targetPoint,
      direction,
      isBack,
      edge.kind === 'tf',
      srcNode,
      tgtNode,
    );

    layoutEdges.push({
      edge,
      path,
      source: sourcePoint,
      target: targetPoint,
      labelPoint,
      isBackEdge: isBack,
    });
  }

  // Compute normalized bounding box so coordinates are always positive and finite
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const ln of layoutNodes) {
    if (ln.x < minX) minX = ln.x;
    if (ln.y < minY) minY = ln.y;
    if (ln.x + ln.width > maxX) maxX = ln.x + ln.width;
    if (ln.y + ln.height > maxY) maxY = ln.y + ln.height;
  }
  for (const lg of layoutGroups) {
    if (lg.x < minX) minX = lg.x;
    if (lg.y < minY) minY = lg.y;
    if (lg.x + lg.width > maxX) maxX = lg.x + lg.width;
    if (lg.y + lg.height > maxY) maxY = lg.y + lg.height;
  }
  for (const le of layoutEdges) {
    const hasBadge = le.edge.kind === 'tf' || le.edge.kind === 'sampled';
    const marginX = hasBadge || le.isBackEdge ? 28 : 6;
    const marginY = hasBadge || le.isBackEdge ? 16 : 6;
    if (le.labelPoint.x - marginX < minX) minX = le.labelPoint.x - marginX;
    if (le.labelPoint.y - marginY < minY) minY = le.labelPoint.y - marginY;
    if (le.labelPoint.x + marginX > maxX) maxX = le.labelPoint.x + marginX;
    if (le.labelPoint.y + marginY > maxY) maxY = le.labelPoint.y + marginY;
  }

  const shiftX = Math.ceil(m.canvasPadX - minX);
  const shiftY = Math.ceil(m.canvasPadY - minY);

  if (shiftX !== 0 || shiftY !== 0) {
    for (const ln of layoutNodes) {
      ln.x += shiftX;
      ln.y += shiftY;
      ln.tfAnchor.x += shiftX;
      ln.tfAnchor.y += shiftY;
      for (const p of ln.inputs) {
        p.x += shiftX;
        p.y += shiftY;
        p.labelX += shiftX;
        p.labelY += shiftY;
      }
      for (const p of ln.outputs) {
        p.x += shiftX;
        p.y += shiftY;
        p.labelX += shiftX;
        p.labelY += shiftY;
      }
    }
    for (const lg of layoutGroups) {
      lg.x += shiftX;
      lg.y += shiftY;
    }
    for (const le of layoutEdges) {
      le.source.x += shiftX;
      le.source.y += shiftY;
      le.target.x += shiftX;
      le.target.y += shiftY;
      const srcNode = nodesById[le.edge.sourceNodeId]!;
      const tgtNode = nodesById[le.edge.targetNodeId]!;
      const rebuilt = buildEdgePath(
        le.source,
        le.target,
        direction,
        le.isBackEdge,
        le.edge.kind === 'tf',
        srcNode,
        tgtNode,
      );
      le.path = rebuilt.path;
      le.labelPoint = rebuilt.labelPoint;
    }
    maxX += shiftX;
    maxY += shiftY;
  }

  const width = Math.max(120, Math.ceil(maxX + m.canvasPadX));
  const height = Math.max(64, Math.ceil(maxY + m.canvasPadY));

  return {
    direction,
    width,
    height,
    nodes: layoutNodes,
    nodesById,
    edges: layoutEdges,
    groups: layoutGroups,
  };
}
