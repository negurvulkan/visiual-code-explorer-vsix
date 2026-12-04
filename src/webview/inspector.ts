import type {
  DiagnosticItem,
  GraphEdge,
  GraphNode,
  ProjectGraph,
} from "../shared/graphTypes";
import { LAYER_COLORS } from "./exporter";

export interface InspectorCallbacks {
  onClose: () => void;
  onOpenLocation: (filePath: string, line?: number) => void;
  onFocusNode: (nodeId: string) => void;
  onToggleExpand: (nodeId: string) => void;
  isExpanded: (nodeId: string) => boolean;
  hasSatellites: (nodeId: string) => boolean;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export class InspectorPanel {
  private readonly el: HTMLElement;
  private readonly callbacks: InspectorCallbacks;
  private graph: ProjectGraph | null = null;
  private selectedNode: GraphNode | null = null;

  constructor(el: HTMLElement, callbacks: InspectorCallbacks) {
    this.el = el;
    this.callbacks = callbacks;
  }

  public setGraph(graph: ProjectGraph): void {
    this.graph = graph;
    if (this.selectedNode) {
      const updated =
        graph.nodes.find((n) => n.id === this.selectedNode!.id) ?? null;
      this.render(updated);
    }
  }

  public render(node: GraphNode | null): void {
    this.selectedNode = node;
    if (!node || !this.graph) {
      this.el.classList.add("collapsed");
      this.el.innerHTML = "";
      return;
    }

    this.el.classList.remove("collapsed");
    const color = LAYER_COLORS[node.layer] ?? "#94a3b8";
    const nodeMap = new Map(this.graph.nodes.map((n) => [n.id, n]));

    const incoming: GraphEdge[] = [];
    const outgoing: GraphEdge[] = [];
    for (const e of this.graph.edges) {
      if (e.kind === "contains") {
        continue;
      }
      if (e.target === node.id) {
        incoming.push(e);
      }
      if (e.source === node.id) {
        outgoing.push(e);
      }
    }

    const nodeDiags: DiagnosticItem[] = this.graph.diagnostics.filter(
      (d) =>
        d.nodeId === node.id ||
        (node.parentId && d.nodeId === node.parentId && d.location?.line === node.location?.line)
    );

    const canExpand = this.callbacks.hasSatellites(node.id);
    const expanded = this.callbacks.isExpanded(node.id);

    const sections: string[] = [];

    // 1. Warnings / Loose Ends
    if (nodeDiags.length > 0) {
      sections.push(`
        <div class="insp-section">
          <h4>Loose Ends & Warnings (${nodeDiags.length})</h4>
          <div class="insp-list">
            ${nodeDiags
              .map(
                (d) => `
              <button class="insp-item warning" data-open-file="${escapeHtml(d.location?.filePath ?? "")}" data-open-line="${d.location?.line ?? 1}">
                <div class="insp-item-main">
                  <span class="insp-item-name">⚠ ${escapeHtml(d.title)}</span>
                  <span class="insp-item-sub">${escapeHtml(d.message)}</span>
                </div>
                ${d.location ? `<span class="insp-item-line">L${d.location.line}</span>` : ""}
              </button>`
              )
              .join("")}
          </div>
        </div>
      `);
    }

    // 2. Symbols (Routes, API Calls, SQL Queries, Functions, Columns)
    if (node.symbols.length > 0) {
      sections.push(`
        <div class="insp-section">
          <h4>Symbols & Operations (${node.symbols.length})</h4>
          <div class="insp-list">
            ${node.symbols
              .map(
                (s) => `
              <button class="insp-item ${s.isStub ? "warning" : ""}" data-open-file="${escapeHtml(node.location?.filePath ?? "")}" data-open-line="${s.line}">
                <div class="insp-item-main">
                  <span class="insp-item-name">${s.isStub ? "⚠ " : ""}${escapeHtml(s.name)}</span>
                  <span class="insp-item-sub">${escapeHtml(s.stubReason ?? s.sqlSnippet ?? s.detail ?? s.kind)}</span>
                </div>
                <span class="insp-item-line">L${s.line}</span>
              </button>`
              )
              .join("")}
          </div>
        </div>
      `);
    }

    // 3. Outgoing connections
    if (outgoing.length > 0) {
      sections.push(`
        <div class="insp-section">
          <h4>Outgoing Wiring (${outgoing.length})</h4>
          <div class="insp-list">
            ${outgoing
              .map((e) => {
                const target = nodeMap.get(e.target);
                if (!target) {
                  return "";
                }
                return `
                  <button class="insp-item" data-focus-node="${escapeHtml(target.id)}">
                    <div class="insp-item-main">
                      <span class="insp-item-name">→ ${escapeHtml(target.label)}</span>
                      <span class="insp-item-sub">${escapeHtml(e.label ? `${e.kind}: ${e.label}` : e.kind)}${e.detail ? ` · ${escapeHtml(e.detail)}` : ""}</span>
                    </div>
                    ${e.line ? `<span class="insp-item-line">L${e.line}</span>` : ""}
                  </button>`;
              })
              .join("")}
          </div>
        </div>
      `);
    }

    // 4. Incoming connections
    if (incoming.length > 0) {
      sections.push(`
        <div class="insp-section">
          <h4>Incoming Wiring (${incoming.length})</h4>
          <div class="insp-list">
            ${incoming
              .map((e) => {
                const source = nodeMap.get(e.source);
                if (!source) {
                  return "";
                }
                return `
                  <button class="insp-item" data-focus-node="${escapeHtml(source.id)}">
                    <div class="insp-item-main">
                      <span class="insp-item-name">← ${escapeHtml(source.label)}</span>
                      <span class="insp-item-sub">${escapeHtml(e.label ? `${e.kind}: ${e.label}` : e.kind)}</span>
                    </div>
                    ${e.line ? `<span class="insp-item-line">L${e.line}</span>` : ""}
                  </button>`;
              })
              .join("")}
          </div>
        </div>
      `);
    }

    // 5. External npm Packages
    if (node.externalImports.length > 0) {
      sections.push(`
        <div class="insp-section">
          <h4>External npm Packages (${node.externalImports.length})</h4>
          <div class="chip-wrap">
            ${node.externalImports.map((pkg) => `<span class="chip">${escapeHtml(pkg)}</span>`).join("")}
          </div>
        </div>
      `);
    }

    // 6. Env Variables
    if (node.envVars.length > 0) {
      sections.push(`
        <div class="insp-section">
          <h4>Environment Variables (${node.envVars.length})</h4>
          <div class="chip-wrap">
            ${node.envVars.map((v) => `<span class="chip">${escapeHtml(v)}</span>`).join("")}
          </div>
        </div>
      `);
    }

    // 7. Metadata (Docker ports/volumes, proxy config, DB schema)
    const metaEntries = Object.entries(node.metadata).filter(
      ([, v]) =>
        v !== undefined &&
        v !== "" &&
        !(Array.isArray(v) && v.length === 0)
    );
    if (metaEntries.length > 0) {
      sections.push(`
        <div class="insp-section">
          <h4>Metadata</h4>
          <div class="insp-list">
            ${metaEntries
              .map(([k, v]) => {
                const valStr = Array.isArray(v) ? v.join(", ") : String(v);
                return `
                  <div class="insp-item" style="cursor:default;">
                    <div class="insp-item-main">
                      <span class="insp-item-name">${escapeHtml(k)}</span>
                      <span class="insp-item-sub">${escapeHtml(valStr)}</span>
                    </div>
                  </div>`;
              })
              .join("")}
          </div>
        </div>
      `);
    }

    this.el.innerHTML = `
      <div class="inspector-header">
        <div class="inspector-title-row">
          <div class="inspector-title">${escapeHtml(node.label)}</div>
          <button class="icon-btn" id="insp-close" title="Close Inspector">✕</button>
        </div>
        ${node.location ? `<div class="inspector-path">${escapeHtml(node.location.relativePath)}:${node.location.line}</div>` : node.sublabel ? `<div class="inspector-path">${escapeHtml(node.sublabel)}</div>` : ""}
        <div class="badge-row">
          <span class="pill" style="border: 1px solid ${color}; color: ${color}; background: transparent;">${escapeHtml(node.layer)}</span>
          <span class="pill">${escapeHtml(node.role)}</span>
        </div>
        <div class="inspector-actions">
          ${node.location ? `<button class="primary-btn" id="insp-open-code">Open in Editor</button>` : ""}
          ${canExpand ? `<button class="icon-btn" id="insp-toggle-sat">${expanded ? "Collapse Symbols" : "Expand Symbols"}</button>` : ""}
        </div>
      </div>
      <div class="inspector-body">
        ${sections.join("") || `<div class="insp-item-sub">No additional details for this node.</div>`}
      </div>
    `;

    // Bind events
    this.el.querySelector("#insp-close")?.addEventListener("click", () => {
      this.callbacks.onClose();
    });

    this.el.querySelector("#insp-open-code")?.addEventListener("click", () => {
      if (node.location) {
        this.callbacks.onOpenLocation(node.location.filePath, node.location.line);
      }
    });

    this.el.querySelector("#insp-toggle-sat")?.addEventListener("click", () => {
      this.callbacks.onToggleExpand(node.id);
      this.render(node);
    });

    this.el.querySelectorAll<HTMLElement>("[data-open-file]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const fp = btn.dataset.openFile;
        const ln = Number(btn.dataset.openLine || "1");
        if (fp) {
          this.callbacks.onOpenLocation(fp, ln);
        }
      });
    });

    this.el.querySelectorAll<HTMLElement>("[data-focus-node]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetId = btn.dataset.focusNode;
        if (targetId) {
          this.callbacks.onFocusNode(targetId);
        }
      });
    });
  }
}
