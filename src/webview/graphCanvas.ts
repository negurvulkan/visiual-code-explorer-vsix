import {
  forceCenter,
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type Simulation,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";
import type {
  GraphEdge,
  GraphNode,
  LayerKind,
  ProjectGraph,
} from "../shared/graphTypes";
import { LAYER_COLORS, type PositionedNode } from "./exporter";

export interface PhysicsSettings {
  repulsion: number; // e.g. -280
  linkDistance: number; // e.g. 95
  centerStrength: number; // e.g. 0.06
  clusterPull: number; // e.g. 0.08
}

export interface ViewFilters {
  layers: Record<LayerKind, boolean>;
  expandAllSymbols: boolean;
  showEdgeLabels: boolean;
  endToEndTrace: boolean;
  searchQuery: string;
}

interface SimNode extends SimulationNodeDatum {
  id: string;
  data: GraphNode;
  radius: number;
  degree: number;
}

interface SimLink extends SimulationLinkDatum<SimNode> {
  id: string;
  data: GraphEdge;
  source: SimNode | string;
  target: SimNode | string;
}

export interface GraphCanvasCallbacks {
  onSelectNode: (node: GraphNode | null) => void;
  onOpenLocation: (filePath: string, line?: number) => void;
  onExpandedChanged: () => void;
}

// Gentle organic clustering anchors (relative offsets, NOT rigid columns!)
const LAYER_ANCHORS: Record<LayerKind, { x: number; y: number }> = {
  frontend: { x: -240, y: -30 },
  proxy: { x: -40, y: -20 },
  backend: { x: 160, y: -20 },
  database: { x: 340, y: 20 },
  infra: { x: 40, y: 210 },
  external: { x: 40, y: -230 },
};

export class GraphCanvas {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly callbacks: GraphCanvasCallbacks;

  private fullGraph: ProjectGraph | null = null;
  private sim: Simulation<SimNode, SimLink> | null = null;
  private simNodes: SimNode[] = [];
  private simLinks: SimLink[] = [];
  private positionCache = new Map<string, { x: number; y: number }>();

  private expandedParents = new Set<string>();
  private selectedNodeId: string | null = null;
  private hoveredNodeId: string | null = null;
  private activeEditorFilePath: string | null = null;

  private filters: ViewFilters;
  private physics: PhysicsSettings;

  // Camera transform
  private camX = 0;
  private camY = 0;
  private camScale = 1;
  private width = 800;
  private height = 600;

  // Pointer interaction state
  private isPanning = false;
  private draggedNode: SimNode | null = null;
  private pointerDownPos = { x: 0, y: 0 };
  private lastPointer = { x: 0, y: 0 };
  private didDrag = false;
  private lastClickTime = 0;
  private lastClickNodeId: string | null = null;

  private rafId = 0;
  private animPhase = 0;

  constructor(
    canvas: HTMLCanvasElement,
    initialFilters: ViewFilters,
    initialPhysics: PhysicsSettings,
    callbacks: GraphCanvasCallbacks
  ) {
    this.canvas = canvas;
    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("Could not acquire 2D canvas context");
    }
    this.ctx = context;
    this.filters = initialFilters;
    this.physics = initialPhysics;
    this.callbacks = callbacks;

    this.resize();
    window.addEventListener("resize", () => this.resize());
    this.bindEvents();
    this.startRenderLoop();
  }

  public setGraph(graph: ProjectGraph, incremental: boolean): void {
    this.fullGraph = graph;
    this.rebuildSimulation(incremental);
    if (!incremental) {
      // Let physics settle slightly then fit to view
      setTimeout(() => this.fitToView(), 220);
    }
  }

  public updateFilters(filters: ViewFilters): void {
    this.filters = filters;
    this.rebuildSimulation(true);
  }

  public updatePhysics(physics: PhysicsSettings): void {
    this.physics = physics;
    if (!this.sim) {
      return;
    }
    const charge = this.sim.force("charge") as ReturnType<
      typeof forceManyBody
    > | null;
    charge?.strength((d) =>
      (d as SimNode).data.kind === "symbol"
        ? this.physics.repulsion * 0.35
        : this.physics.repulsion
    );
    const link = this.sim.force("link") as ReturnType<typeof forceLink> | null;
    link?.distance((l) =>
      (l as SimLink).data.kind === "contains"
        ? 44
        : this.physics.linkDistance
    );
    const xForce = this.sim.force("clusterX") as ReturnType<
      typeof forceX
    > | null;
    const yForce = this.sim.force("clusterY") as ReturnType<
      typeof forceY
    > | null;
    xForce?.strength(this.physics.clusterPull);
    yForce?.strength(this.physics.clusterPull);
    this.sim.alpha(0.35).restart();
  }

  public setActiveEditorFile(filePath: string | null): void {
    this.activeEditorFilePath = filePath;
  }

  public isNodeExpanded(nodeId: string): boolean {
    return this.filters.expandAllSymbols || this.expandedParents.has(nodeId);
  }

  public toggleExpandNode(nodeId: string): void {
    if (this.expandedParents.has(nodeId)) {
      this.expandedParents.delete(nodeId);
    } else {
      this.expandedParents.add(nodeId);
    }
    this.rebuildSimulation(true);
    this.callbacks.onExpandedChanged();
  }

  public hasSatellites(nodeId: string): boolean {
    if (!this.fullGraph) {
      return false;
    }
    return this.fullGraph.nodes.some(
      (n) => n.kind === "symbol" && n.parentId === nodeId
    );
  }

  public selectAndFocusNode(nodeId: string): void {
    const simNode = this.simNodes.find((n) => n.id === nodeId);
    if (!simNode) {
      // Maybe it's a satellite whose parent is collapsed — expand parent first!
      const rawNode = this.fullGraph?.nodes.find((n) => n.id === nodeId);
      if (rawNode?.parentId) {
        this.expandedParents.add(rawNode.parentId);
        this.rebuildSimulation(true);
      }
    }
    const target = this.simNodes.find((n) => n.id === nodeId);
    if (!target) {
      return;
    }
    this.selectedNodeId = target.id;
    this.callbacks.onSelectNode(target.data);

    // Center camera smoothly on target
    if (typeof target.x === "number" && typeof target.y === "number") {
      this.camScale = Math.max(this.camScale, 1.1);
      this.camX = this.width / 2 - target.x * this.camScale;
      this.camY = this.height / 2 - target.y * this.camScale;
    }
  }

  public selectNodeById(nodeId: string | null): void {
    this.selectedNodeId = nodeId;
    const found = nodeId
      ? this.simNodes.find((n) => n.id === nodeId)?.data ?? null
      : null;
    this.callbacks.onSelectNode(found);
  }

  public zoomBy(factor: number): void {
    const cx = this.width / 2;
    const cy = this.height / 2;
    this.zoomAt(cx, cy, factor);
  }

  public fitToView(): void {
    if (this.simNodes.length === 0) {
      return;
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    for (const n of this.simNodes) {
      const x = n.x ?? 0;
      const y = n.y ?? 0;
      minX = Math.min(minX, x - n.radius);
      maxX = Math.max(maxX, x + n.radius);
      minY = Math.min(minY, y - n.radius);
      maxY = Math.max(maxY, y + n.radius);
    }

    const gw = Math.max(120, maxX - minX);
    const gh = Math.max(120, maxY - minY);
    const padding = 90;
    const scale = Math.min(
      1.6,
      Math.max(
        0.25,
        Math.min(
          (this.width - padding * 2) / gw,
          (this.height - padding * 2) / gh
        )
      )
    );

    const midX = (minX + maxX) / 2;
    const midY = (minY + maxY) / 2;
    this.camScale = scale;
    this.camX = this.width / 2 - midX * scale;
    this.camY = this.height / 2 - midY * scale;
  }

  public getVisibleSnapshot(): {
    nodes: PositionedNode[];
    edges: GraphEdge[];
    bgColor: string;
    textColor: string;
  } {
    const styles = getComputedStyle(document.documentElement);
    const bgColor = styles.getPropertyValue("--ce-bg").trim() || "#14161b";
    const textColor = styles.getPropertyValue("--ce-fg").trim() || "#e5e7eb";
    return {
      nodes: this.simNodes.map((n) => ({
        ...n.data,
        x: n.x ?? 0,
        y: n.y ?? 0,
        radius: n.radius,
      })),
      edges: this.simLinks.map((l) => l.data),
      bgColor,
      textColor,
    };
  }

  public exportPngDataUrl(): string {
    const styles = getComputedStyle(document.documentElement);
    const bgColor = styles.getPropertyValue("--ce-bg").trim() || "#14161b";

    const out = document.createElement("canvas");
    out.width = this.canvas.width;
    out.height = this.canvas.height;
    const octx = out.getContext("2d")!;
    octx.fillStyle = bgColor;
    octx.fillRect(0, 0, out.width, out.height);
    octx.drawImage(this.canvas, 0, 0);
    return out.toDataURL("image/png");
  }

  private resize(): void {
    const rect = this.canvas.parentElement?.getBoundingClientRect();
    this.width = Math.max(300, rect?.width ?? window.innerWidth);
    this.height = Math.max(200, rect?.height ?? window.innerHeight);
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.floor(this.width * dpr);
    this.canvas.height = Math.floor(this.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (this.camX === 0 && this.camY === 0) {
      this.camX = this.width / 2;
      this.camY = this.height / 2;
    }
  }

  private rebuildSimulation(incremental: boolean): void {
    if (!this.fullGraph) {
      return;
    }

    // Save current positions before rebuilding
    for (const n of this.simNodes) {
      if (typeof n.x === "number" && typeof n.y === "number") {
        this.positionCache.set(n.id, { x: n.x, y: n.y });
      }
    }

    // 1. Determine visible nodes
    const visibleRawNodes: GraphNode[] = [];
    const visibleIds = new Set<string>();

    for (const n of this.fullGraph.nodes) {
      if (!this.filters.layers[n.layer]) {
        continue;
      }
      if (n.kind === "symbol") {
        const parentVisible =
          n.parentId &&
          (this.filters.expandAllSymbols ||
            this.expandedParents.has(n.parentId));
        if (!parentVisible) {
          continue;
        }
      }
      visibleRawNodes.push(n);
      visibleIds.add(n.id);
    }

    // 2. Determine visible edges
    const visibleRawEdges = this.fullGraph.edges.filter((e) => {
      if (!visibleIds.has(e.source) || !visibleIds.has(e.target)) {
        return false;
      }
      return true;
    });

    // Degree calculation for Obsidian-style hub sizing
    const degreeMap = new Map<string, number>();
    for (const e of visibleRawEdges) {
      if (e.kind === "contains") {
        continue;
      }
      degreeMap.set(e.source, (degreeMap.get(e.source) ?? 0) + 1);
      degreeMap.set(e.target, (degreeMap.get(e.target) ?? 0) + 1);
    }

    this.simNodes = visibleRawNodes.map((n) => {
      const deg = degreeMap.get(n.id) ?? 0;
      const radius =
        n.kind === "symbol"
          ? 6
          : n.kind === "proxy" || n.kind === "db-table"
            ? 12 + Math.min(5, deg * 0.8)
            : n.kind === "docker-service"
              ? 12
              : n.kind === "env-var" || n.kind === "external-pkg"
                ? 7.5
                : Math.min(18, 8.5 + Math.sqrt(deg) * 2.6);

      const cached = this.positionCache.get(n.id);
      let initX: number;
      let initY: number;

      if (cached) {
        initX = cached.x;
        initY = cached.y;
      } else if (n.parentId && this.positionCache.has(n.parentId)) {
        const pPos = this.positionCache.get(n.parentId)!;
        const angle = Math.random() * Math.PI * 2;
        initX = pPos.x + Math.cos(angle) * 32;
        initY = pPos.y + Math.sin(angle) * 32;
      } else {
        const anchor = LAYER_ANCHORS[n.layer] ?? { x: 0, y: 0 };
        initX = anchor.x + (Math.random() - 0.5) * 140;
        initY = anchor.y + (Math.random() - 0.5) * 140;
      }

      return {
        id: n.id,
        data: n,
        radius,
        degree: deg,
        x: initX,
        y: initY,
      };
    });

    this.simLinks = visibleRawEdges.map((e) => ({
      id: e.id,
      data: e,
      source: e.source,
      target: e.target,
    }));

    if (this.sim) {
      this.sim.stop();
    }

    this.sim = forceSimulation<SimNode>(this.simNodes)
      .force(
        "link",
        forceLink<SimNode, SimLink>(this.simLinks)
          .id((d) => d.id)
          .distance((l) =>
            l.data.kind === "contains" ? 44 : this.physics.linkDistance
          )
          .strength((l) => (l.data.kind === "contains" ? 0.9 : 0.45))
      )
      .force(
        "charge",
        forceManyBody<SimNode>().strength((d) =>
          d.data.kind === "symbol"
            ? this.physics.repulsion * 0.35
            : this.physics.repulsion
        )
      )
      .force("center", forceCenter(0, 0).strength(this.physics.centerStrength))
      .force(
        "clusterX",
        forceX<SimNode>((d) => LAYER_ANCHORS[d.data.layer]?.x ?? 0).strength(
          this.physics.clusterPull
        )
      )
      .force(
        "clusterY",
        forceY<SimNode>((d) => LAYER_ANCHORS[d.data.layer]?.y ?? 0).strength(
          this.physics.clusterPull
        )
      )
      .force(
        "collide",
        forceCollide<SimNode>((d) => d.radius + 14)
      )
      .alpha(incremental ? 0.22 : 0.9)
      .alphaDecay(0.032);

    // Keep selected node synced with updated GraphNode object
    if (this.selectedNodeId) {
      const updated = this.simNodes.find((n) => n.id === this.selectedNodeId);
      this.callbacks.onSelectNode(updated?.data ?? null);
    }
  }

  private computeHighlightedSet(focusId: string | null): {
    nodes: Set<string>;
    edges: Set<string>;
  } {
    const highlightedNodes = new Set<string>();
    const highlightedEdges = new Set<string>();
    if (!focusId) {
      return { nodes: highlightedNodes, edges: highlightedEdges };
    }

    highlightedNodes.add(focusId);

    const outAdj = new Map<string, SimLink[]>();
    const inAdj = new Map<string, SimLink[]>();
    for (const l of this.simLinks) {
      const s = typeof l.source === "string" ? l.source : l.source.id;
      const t = typeof l.target === "string" ? l.target : l.target.id;
      const oArr = outAdj.get(s) ?? [];
      oArr.push(l);
      outAdj.set(s, oArr);
      const iArr = inAdj.get(t) ?? [];
      iArr.push(l);
      inAdj.set(t, iArr);
    }

    if (!this.filters.endToEndTrace) {
      // 1-hop neighbors only
      for (const l of outAdj.get(focusId) ?? []) {
        const t = typeof l.target === "string" ? l.target : l.target.id;
        highlightedNodes.add(t);
        highlightedEdges.add(l.id);
      }
      for (const l of inAdj.get(focusId) ?? []) {
        const s = typeof l.source === "string" ? l.source : l.source.id;
        highlightedNodes.add(s);
        highlightedEdges.add(l.id);
      }
      return { nodes: highlightedNodes, edges: highlightedEdges };
    }

    // End-to-End Trace: BFS forward along downstream data flow AND backward along upstream callers
    const shouldTraverse = (l: SimLink, current: string): boolean => {
      // Avoid flooding the whole graph through shared npm packages like "react" or "express"
      if (l.data.kind === "external-import" && current !== focusId) {
        return false;
      }
      return true;
    };

    // Downstream BFS
    const fwdQueue = [focusId];
    const fwdVisited = new Set([focusId]);
    while (fwdQueue.length > 0) {
      const curr = fwdQueue.shift()!;
      for (const l of outAdj.get(curr) ?? []) {
        if (!shouldTraverse(l, curr)) {
          continue;
        }
        const t = typeof l.target === "string" ? l.target : l.target.id;
        highlightedEdges.add(l.id);
        highlightedNodes.add(t);
        if (!fwdVisited.has(t)) {
          fwdVisited.add(t);
          fwdQueue.push(t);
        }
      }
    }

    // Upstream BFS
    const bwdQueue = [focusId];
    const bwdVisited = new Set([focusId]);
    while (bwdQueue.length > 0) {
      const curr = bwdQueue.shift()!;
      for (const l of inAdj.get(curr) ?? []) {
        if (!shouldTraverse(l, curr)) {
          continue;
        }
        const s = typeof l.source === "string" ? l.source : l.source.id;
        highlightedEdges.add(l.id);
        highlightedNodes.add(s);
        if (!bwdVisited.has(s)) {
          bwdVisited.add(s);
          bwdQueue.push(s);
        }
      }
    }

    return { nodes: highlightedNodes, edges: highlightedEdges };
  }

  private screenToWorld(sx: number, sy: number): { x: number; y: number } {
    return {
      x: (sx - this.camX) / this.camScale,
      y: (sy - this.camY) / this.camScale,
    };
  }

  private findNodeAt(sx: number, sy: number): SimNode | null {
    const { x, y } = this.screenToWorld(sx, sy);
    for (let i = this.simNodes.length - 1; i >= 0; i--) {
      const n = this.simNodes[i];
      const dx = x - (n.x ?? 0);
      const dy = y - (n.y ?? 0);
      const hitR = n.radius + 5 / this.camScale;
      if (dx * dx + dy * dy <= hitR * hitR) {
        return n;
      }
    }
    return null;
  }

  private zoomAt(sx: number, sy: number, factor: number): void {
    const nextScale = Math.min(3.5, Math.max(0.2, this.camScale * factor));
    const ratio = nextScale / this.camScale;
    this.camX = sx - (sx - this.camX) * ratio;
    this.camY = sy - (sy - this.camY) * ratio;
    this.camScale = nextScale;
  }

  private bindEvents(): void {
    this.canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      this.zoomAt(sx, sy, factor);
    });

    this.canvas.addEventListener("pointerdown", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      this.pointerDownPos = { x: sx, y: sy };
      this.lastPointer = { x: sx, y: sy };
      this.didDrag = false;

      const hit = this.findNodeAt(sx, sy);
      if (hit) {
        this.draggedNode = hit;
        hit.fx = hit.x;
        hit.fy = hit.y;
        this.sim?.alphaTarget(0.25).restart();
        this.canvas.classList.add("dragging");
      } else {
        this.isPanning = true;
        this.canvas.classList.add("dragging");
      }
      this.canvas.setPointerCapture(e.pointerId);
    });

    this.canvas.addEventListener("pointermove", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const moveDist = Math.hypot(
        sx - this.pointerDownPos.x,
        sy - this.pointerDownPos.y
      );
      if (moveDist > 3) {
        this.didDrag = true;
      }

      if (this.draggedNode) {
        const w = this.screenToWorld(sx, sy);
        this.draggedNode.fx = w.x;
        this.draggedNode.fy = w.y;
      } else if (this.isPanning) {
        this.camX += sx - this.lastPointer.x;
        this.camY += sy - this.lastPointer.y;
      } else {
        const hit = this.findNodeAt(sx, sy);
        this.hoveredNodeId = hit?.id ?? null;
        this.canvas.classList.toggle("pointer", Boolean(hit));
      }

      this.lastPointer = { x: sx, y: sy };
    });

    this.canvas.addEventListener("pointerup", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      if (this.draggedNode) {
        this.draggedNode.fx = null;
        this.draggedNode.fy = null;
        this.sim?.alphaTarget(0);
        this.draggedNode = null;
      }
      this.isPanning = false;
      this.canvas.classList.remove("dragging");

      if (!this.didDrag) {
        const hit = this.findNodeAt(sx, sy);
        const now = Date.now();

        if (hit) {
          const isDoubleClick =
            this.lastClickNodeId === hit.id && now - this.lastClickTime < 340;
          this.lastClickNodeId = hit.id;
          this.lastClickTime = now;

          if (e.metaKey || e.ctrlKey) {
            if (hit.data.location) {
              this.callbacks.onOpenLocation(
                hit.data.location.filePath,
                hit.data.location.line
              );
            }
          } else if (isDoubleClick) {
            if (this.hasSatellites(hit.id)) {
              this.toggleExpandNode(hit.id);
            } else if (hit.data.location) {
              this.callbacks.onOpenLocation(
                hit.data.location.filePath,
                hit.data.location.line
              );
            }
          } else {
            this.selectedNodeId = hit.id;
            this.callbacks.onSelectNode(hit.data);
          }
        } else {
          this.selectedNodeId = null;
          this.callbacks.onSelectNode(null);
        }
      }
    });
  }

  private startRenderLoop(): void {
    const draw = () => {
      this.animPhase += 0.04;
      this.render();
      this.rafId = requestAnimationFrame(draw);
    };
    this.rafId = requestAnimationFrame(draw);
  }

  private render(): void {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.width, this.height);

    const styles = getComputedStyle(document.documentElement);
    const fgColor = styles.getPropertyValue("--ce-fg").trim() || "#e5e7eb";
    const bgColor = styles.getPropertyValue("--ce-bg").trim() || "#14161b";
    const mutedColor =
      styles.getPropertyValue("--ce-muted").trim() || "#9ca3af";

    const focusId = this.hoveredNodeId ?? this.selectedNodeId;
    const search = this.filters.searchQuery.trim().toLowerCase();
    const searchMatches = new Set<string>();
    if (search) {
      for (const n of this.simNodes) {
        const hay =
          `${n.data.label} ${n.data.sublabel ?? ""} ${n.data.location?.relativePath ?? ""}`.toLowerCase();
        if (hay.includes(search)) {
          searchMatches.add(n.id);
        }
      }
    }

    const trace = this.computeHighlightedSet(focusId);
    const hasHighlight = Boolean(focusId) || search.length > 0;

    ctx.save();
    ctx.translate(this.camX, this.camY);
    ctx.scale(this.camScale, this.camScale);

    // 1. Draw Edges
    for (const l of this.simLinks) {
      const s = l.source as SimNode;
      const t = l.target as SimNode;
      if (
        typeof s.x !== "number" ||
        typeof s.y !== "number" ||
        typeof t.x !== "number" ||
        typeof t.y !== "number"
      ) {
        continue;
      }

      const isHighlighted = focusId ? trace.edges.has(l.id) : false;
      const isDimmed = hasHighlight && !isHighlighted;

      const edgeColor =
        l.data.kind === "api-call" || l.data.kind === "proxy-forward"
          ? LAYER_COLORS.proxy
          : l.data.kind === "db-query"
            ? LAYER_COLORS.database
            : l.data.kind === "route-mount"
              ? LAYER_COLORS.backend
              : l.data.kind === "docker-link" || l.data.kind === "env-use"
                ? LAYER_COLORS.infra
                : mutedColor;

      ctx.save();
      ctx.globalAlpha = isDimmed ? 0.1 : isHighlighted ? 0.92 : 0.38;
      ctx.strokeStyle = edgeColor;
      ctx.lineWidth = isHighlighted
        ? 2.2 / Math.sqrt(this.camScale)
        : (l.data.kind === "api-call" ||
            l.data.kind === "proxy-forward" ||
            l.data.kind === "db-query"
            ? 1.7
            : 1.15) / Math.sqrt(this.camScale);

      if (
        l.data.kind === "contains" ||
        l.data.kind === "env-use" ||
        l.data.kind === "external-import"
      ) {
        ctx.setLineDash([4, 4]);
      }

      ctx.beginPath();
      ctx.moveTo(s.x, s.y);
      ctx.lineTo(t.x, t.y);
      ctx.stroke();

      // Directional arrowhead
      const dx = t.x - s.x;
      const dy = t.y - s.y;
      const dist = Math.hypot(dx, dy);
      if (dist > s.radius + t.radius + 6 && l.data.kind !== "contains") {
        const ux = dx / dist;
        const uy = dy / dist;
        const tipX = t.x - ux * (t.radius + 3);
        const tipY = t.y - uy * (t.radius + 3);
        const arrowLen = isHighlighted ? 8 : 6;
        const arrowW = isHighlighted ? 4 : 3;

        ctx.setLineDash([]);
        ctx.fillStyle = edgeColor;
        ctx.beginPath();
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(
          tipX - ux * arrowLen - uy * arrowW,
          tipY - uy * arrowLen + ux * arrowW
        );
        ctx.lineTo(
          tipX - ux * arrowLen + uy * arrowW,
          tipY - uy * arrowLen - ux * arrowW
        );
        ctx.closePath();
        ctx.fill();
      }

      // Edge label when enabled or highlighted
      if (
        l.data.label &&
        (isHighlighted || (this.filters.showEdgeLabels && !isDimmed && this.camScale > 0.72))
      ) {
        const mx = (s.x + t.x) / 2;
        const my = (s.y + t.y) / 2;
        ctx.setLineDash([]);
        ctx.font = `600 ${Math.max(8, 9.5 / Math.sqrt(this.camScale))}px -apple-system, BlinkMacSystemFont, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const tw = ctx.measureText(l.data.label).width;
        ctx.fillStyle = bgColor;
        ctx.globalAlpha = isHighlighted ? 0.9 : 0.72;
        ctx.fillRect(mx - tw / 2 - 4, my - 7, tw + 8, 14);
        ctx.fillStyle = isHighlighted ? edgeColor : fgColor;
        ctx.globalAlpha = isHighlighted ? 1 : 0.85;
        ctx.fillText(l.data.label, mx, my);
      }
      ctx.restore();
    }

    // 2. Draw Nodes
    for (const n of this.simNodes) {
      const x = n.x ?? 0;
      const y = n.y ?? 0;
      const color = LAYER_COLORS[n.data.layer] ?? "#94a3b8";

      const isSelected = n.id === this.selectedNodeId;
      const isHovered = n.id === this.hoveredNodeId;
      const isInTrace = focusId ? trace.nodes.has(n.id) : false;
      const isSearchHit = search.length > 0 && searchMatches.has(n.id);
      const isActiveFile =
        Boolean(this.activeEditorFilePath) &&
        n.data.kind === "file" &&
        n.data.location?.filePath === this.activeEditorFilePath;

      const isLit = isSelected || isHovered || isInTrace || isSearchHit;
      const isDimmed = hasHighlight && !isLit;

      ctx.save();
      ctx.globalAlpha = isDimmed ? 0.16 : 1;

      // Active editor pulsing ring
      if (isActiveFile) {
        const pulse = 4 + Math.sin(this.animPhase) * 2.5;
        ctx.beginPath();
        ctx.arc(x, y, n.radius + pulse, 0, Math.PI * 2);
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.8;
        ctx.globalAlpha = 0.7;
        ctx.stroke();
        ctx.globalAlpha = isDimmed ? 0.25 : 1;
      }

      // Soft Obsidian-style glow on lit nodes
      if (isSelected || isHovered || isSearchHit) {
        ctx.shadowColor = color;
        ctx.shadowBlur = isSelected ? 20 : 14;
      }

      // Node shape by kind
      ctx.fillStyle = color;
      ctx.strokeStyle = isSelected ? fgColor : bgColor;
      ctx.lineWidth = isSelected ? 2.5 : 1.8;

      if (n.data.kind === "proxy") {
        // Diamond shape for Proxy Bridge
        const r = n.radius * 1.15;
        ctx.beginPath();
        ctx.moveTo(x, y - r);
        ctx.lineTo(x + r, y);
        ctx.lineTo(x, y + r);
        ctx.lineTo(x - r, y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else if (n.data.kind === "docker-service") {
        // Rounded square for Docker container
        const s = n.radius * 1.7;
        const rx = x - s / 2;
        const ry = y - s / 2;
        ctx.beginPath();
        ctx.roundRect(rx, ry, s, s, 4);
        ctx.fill();
        ctx.stroke();
      } else if (n.data.kind === "db-table") {
        // Hexagon for DB Table
        const r = n.radius * 1.12;
        ctx.beginPath();
        for (let i = 0; i < 6; i++) {
          const a = (Math.PI / 3) * i - Math.PI / 6;
          const px = x + Math.cos(a) * r;
          const py = y + Math.sin(a) * r;
          if (i === 0) {
            ctx.moveTo(px, py);
          } else {
            ctx.lineTo(px, py);
          }
        }
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else {
        // Circle for files, satellites, env, packages
        ctx.beginPath();
        ctx.arc(x, y, n.radius, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      ctx.shadowBlur = 0;

      // Subtle expanded ring indicator
      if (n.data.kind === "file" && this.isNodeExpanded(n.id) && this.hasSatellites(n.id)) {
        ctx.beginPath();
        ctx.arc(x, y, n.radius + 3.5, 0, Math.PI * 2);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.2;
        ctx.setLineDash([2, 2]);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Warning badge dot
      if (n.data.hasWarning && !isDimmed) {
        const bx = x + n.radius * 0.72;
        const by = y - n.radius * 0.72;
        ctx.beginPath();
        ctx.arc(bx, by, 4, 0, Math.PI * 2);
        ctx.fillStyle = "#f59e0b";
        ctx.fill();
        ctx.strokeStyle = bgColor;
        ctx.lineWidth = 1.3;
        ctx.stroke();
      }

      // Node Label (adaptive readability with zoom)
      const showLabel =
        isLit ||
        isActiveFile ||
        n.data.kind !== "symbol" ||
        this.camScale >= 0.85;

      if (showLabel && (this.camScale >= 0.42 || isLit)) {
        const fontSize =
          n.data.kind === "symbol"
            ? 9.5
            : isSelected || isHovered
              ? 12
              : 10.8;
        ctx.font = `${isLit ? "700" : "500"} ${fontSize}px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.fillStyle = fgColor;
        ctx.globalAlpha = isDimmed ? 0.14 : isLit ? 1 : 0.86;
        ctx.fillText(n.data.label, x, y + n.radius + 5);
      }

      ctx.restore();
    }

    ctx.restore();
  }

  public dispose(): void {
    cancelAnimationFrame(this.rafId);
    this.sim?.stop();
  }
}
