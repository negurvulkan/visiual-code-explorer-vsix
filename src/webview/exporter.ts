import type { GraphEdge, GraphNode, LayerKind } from "../shared/graphTypes";

export interface PositionedNode extends GraphNode {
  x: number;
  y: number;
  radius: number;
}

export const LAYER_COLORS: Record<LayerKind, string> = {
  frontend: "#38bdf8",
  proxy: "#f59e0b",
  backend: "#a855f7",
  database: "#10b981",
  infra: "#f43f5e",
  external: "#94a3b8",
};

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function mermaidId(id: string): string {
  return "n_" + id.replace(/[^a-zA-Z0-9_]/g, "_");
}

function escapeMermaidLabel(str: string): string {
  return str.replace(/"/g, "'").replace(/[\r\n]+/g, " ");
}

export function exportAsSvg(
  nodes: PositionedNode[],
  edges: GraphEdge[],
  bgColor: string,
  textColor: string
): string {
  if (nodes.length === 0) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"></svg>`;
  }

  const padding = 80;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.radius);
    maxX = Math.max(maxX, n.x + n.radius);
    minY = Math.min(minY, n.y - n.radius);
    maxY = Math.max(maxY, n.y + n.radius);
  }

  const width = Math.max(400, Math.ceil(maxX - minX + padding * 2));
  const height = Math.max(300, Math.ceil(maxY - minY + padding * 2));
  const ox = -minX + padding;
  const oy = -minY + padding;
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));

  const edgeLines: string[] = [];
  for (const e of edges) {
    const s = nodeMap.get(e.source);
    const t = nodeMap.get(e.target);
    if (!s || !t) {
      continue;
    }
    const sx = s.x + ox;
    const sy = s.y + oy;
    const tx = t.x + ox;
    const ty = t.y + oy;
    const color =
      e.kind === "api-call" || e.kind === "proxy-forward"
        ? LAYER_COLORS.proxy
        : e.kind === "db-query"
          ? LAYER_COLORS.database
          : "#64748b";
    const dash =
      e.kind === "contains" || e.kind === "env-use" || e.kind === "external-import"
        ? ' stroke-dasharray="4 3"'
        : "";
    edgeLines.push(
      `  <line x1="${sx.toFixed(1)}" y1="${sy.toFixed(1)}" x2="${tx.toFixed(1)}" y2="${ty.toFixed(1)}" stroke="${color}" stroke-opacity="0.6" stroke-width="1.5"${dash} marker-end="url(#arrow)" />`
    );
    if (e.label) {
      const mx = (sx + tx) / 2;
      const my = (sy + ty) / 2 - 4;
      edgeLines.push(
        `  <text x="${mx.toFixed(1)}" y="${my.toFixed(1)}" text-anchor="middle" font-size="9" fill="${textColor}" fill-opacity="0.75">${escapeXml(e.label)}</text>`
      );
    }
  }

  const nodeShapes: string[] = [];
  for (const n of nodes) {
    const cx = n.x + ox;
    const cy = n.y + oy;
    const fill = LAYER_COLORS[n.layer] ?? "#94a3b8";
    nodeShapes.push(
      `  <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${n.radius.toFixed(1)}" fill="${fill}" fill-opacity="0.9" stroke="${bgColor}" stroke-width="2" />`
    );
    nodeShapes.push(
      `  <text x="${cx.toFixed(1)}" y="${(cy + n.radius + 13).toFixed(1)}" text-anchor="middle" font-size="11" font-weight="600" fill="${textColor}">${escapeXml(n.label)}</text>`
    );
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif">`,
    `  <defs>`,
    `    <marker id="arrow" viewBox="0 0 10 10" refX="16" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">`,
    `      <path d="M 0 1 L 10 5 L 0 9 z" fill="#94a3b8" fill-opacity="0.7" />`,
    `    </marker>`,
    `  </defs>`,
    `  <rect width="100%" height="100%" fill="${bgColor}" />`,
    ...edgeLines,
    ...nodeShapes,
    `</svg>`,
  ].join("\n");
}

export function exportAsMermaid(
  nodes: GraphNode[],
  edges: GraphEdge[]
): string {
  const lines: string[] = ["flowchart LR"];
  const byLayer = new Map<LayerKind, GraphNode[]>();
  const layerOrder: LayerKind[] = [
    "frontend",
    "proxy",
    "backend",
    "database",
    "infra",
    "external",
  ];
  const layerTitles: Record<LayerKind, string> = {
    frontend: "Frontend",
    proxy: "Proxy_API_Bridge",
    backend: "Backend",
    database: "Database",
    infra: "Infrastructure",
    external: "External_Packages",
  };

  for (const n of nodes) {
    const arr = byLayer.get(n.layer) ?? [];
    arr.push(n);
    byLayer.set(n.layer, arr);
  }

  for (const layer of layerOrder) {
    const group = byLayer.get(layer);
    if (!group || group.length === 0) {
      continue;
    }
    lines.push(`  subgraph ${layerTitles[layer]}`);
    for (const n of group) {
      const id = mermaidId(n.id);
      const lbl = escapeMermaidLabel(n.label);
      if (n.kind === "db-table") {
        lines.push(`    ${id}[("${lbl}")]`);
      } else if (n.kind === "proxy") {
        lines.push(`    ${id}{{"${lbl}"}}`);
      } else {
        lines.push(`    ${id}["${lbl}"]`);
      }
    }
    lines.push("  end");
  }

  const visibleSet = new Set(nodes.map((n) => n.id));
  for (const e of edges) {
    if (!visibleSet.has(e.source) || !visibleSet.has(e.target)) {
      continue;
    }
    const s = mermaidId(e.source);
    const t = mermaidId(e.target);
    const arrow =
      e.kind === "contains" || e.kind === "env-use" || e.kind === "external-import"
        ? "-.->"
        : "-->";
    if (e.label) {
      lines.push(`  ${s} ${arrow}|"${escapeMermaidLabel(e.label)}"| ${t}`);
    } else {
      lines.push(`  ${s} ${arrow} ${t}`);
    }
  }

  return lines.join("\n");
}
