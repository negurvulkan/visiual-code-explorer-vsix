import type {
  DiagnosticItem,
  LayerKind,
  ProjectGraph,
} from "../shared/graphTypes";
import { LAYER_COLORS } from "./exporter";
import type { PhysicsSettings, ViewFilters } from "./graphCanvas";

export interface ControlsCallbacks {
  onFiltersChanged: (filters: ViewFilters) => void;
  onPhysicsChanged: (physics: PhysicsSettings) => void;
  onRefresh: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitView: () => void;
  onExport: (format: "png" | "svg" | "mermaid") => void;
  onSearchEnter: (query: string) => void;
  onSelectDiagnostic: (diag: DiagnosticItem) => void;
}

const LAYER_LABELS: { key: LayerKind; label: string }[] = [
  { key: "frontend", label: "Frontend" },
  { key: "proxy", label: "Proxy / API" },
  { key: "backend", label: "Backend" },
  { key: "database", label: "Database" },
  { key: "infra", label: "Docker & .env" },
  { key: "external", label: "External npm" },
];

export class ControlsHud {
  private readonly topLeftEl: HTMLElement;
  private readonly bottomLeftEl: HTMLElement;
  private readonly bottomRightEl: HTMLElement;
  private readonly callbacks: ControlsCallbacks;

  private filters: ViewFilters;
  private physics: PhysicsSettings;
  private drawerOpen = false;
  private diagPopoverOpen = false;
  private exportMenuOpen = false;
  private graph: ProjectGraph | null = null;

  constructor(
    topLeftEl: HTMLElement,
    bottomLeftEl: HTMLElement,
    bottomRightEl: HTMLElement,
    initialFilters: ViewFilters,
    initialPhysics: PhysicsSettings,
    callbacks: ControlsCallbacks
  ) {
    this.topLeftEl = topLeftEl;
    this.bottomLeftEl = bottomLeftEl;
    this.bottomRightEl = bottomRightEl;
    this.filters = initialFilters;
    this.physics = initialPhysics;
    this.callbacks = callbacks;

    this.renderTopLeft();
    this.renderBottomLeft();
    this.renderBottomRight();
  }

  public setGraph(graph: ProjectGraph): void {
    this.graph = graph;
    this.renderBottomLeft();
  }

  private renderTopLeft(): void {
    this.topLeftEl.innerHTML = `
      <div class="hud-card toolbar-row">
        <input id="ce-search" class="search-input" type="text" placeholder="Search modules, routes..." value="${this.filters.searchQuery}" />
        <button id="ce-toggle-drawer" class="icon-btn ${this.drawerOpen ? "active" : ""}" title="Filters & Physics">⚙</button>
        <button id="ce-refresh" class="icon-btn" title="Refresh Analysis">↻</button>
      </div>
      <div id="ce-drawer" class="hud-card drawer ${this.drawerOpen ? "" : "hidden"}">
        <div>
          <div class="drawer-section-title">Visible Layers</div>
          <div class="toggle-grid">
            ${LAYER_LABELS.map(
              (l) => `
              <button class="layer-toggle ${this.filters.layers[l.key] ? "" : "off"}" data-layer="${l.key}">
                <span class="color-dot" style="background:${LAYER_COLORS[l.key]}"></span>
                <span>${l.label}</span>
              </button>`
            ).join("")}
          </div>
        </div>

        <div>
          <div class="drawer-section-title">Graph Display</div>
          <label class="switch-row">
            <span>End-to-End Trace Highlight</span>
            <input type="checkbox" id="ce-opt-trace" ${this.filters.endToEndTrace ? "checked" : ""} />
          </label>
          <label class="switch-row">
            <span>Expand All Symbols / Routes</span>
            <input type="checkbox" id="ce-opt-symbols" ${this.filters.expandAllSymbols ? "checked" : ""} />
          </label>
          <label class="switch-row">
            <span>Show Edge Labels</span>
            <input type="checkbox" id="ce-opt-edgelabels" ${this.filters.showEdgeLabels ? "checked" : ""} />
          </label>
        </div>

        <div>
          <div class="drawer-section-title">Obsidian Physics</div>
          <div class="slider-row">
            <div class="slider-header"><span>Repulsion</span><span id="val-rep">${Math.abs(this.physics.repulsion)}</span></div>
            <input type="range" id="ce-phys-rep" min="80" max="700" step="10" value="${Math.abs(this.physics.repulsion)}" />
          </div>
          <div class="slider-row">
            <div class="slider-header"><span>Link Distance</span><span id="val-dist">${this.physics.linkDistance}</span></div>
            <input type="range" id="ce-phys-dist" min="40" max="220" step="5" value="${this.physics.linkDistance}" />
          </div>
          <div class="slider-row">
            <div class="slider-header"><span>Layer Clustering</span><span id="val-cluster">${Math.round(this.physics.clusterPull * 100)}%</span></div>
            <input type="range" id="ce-phys-cluster" min="0" max="25" step="1" value="${Math.round(this.physics.clusterPull * 100)}" />
          </div>
        </div>

        <div class="hint-bar">
          Double-click a module to expand its functions/routes · Cmd/Ctrl+Click to jump straight to code.
        </div>
      </div>
    `;

    const searchInput =
      this.topLeftEl.querySelector<HTMLInputElement>("#ce-search");
    searchInput?.addEventListener("input", () => {
      this.filters = { ...this.filters, searchQuery: searchInput.value };
      this.callbacks.onFiltersChanged(this.filters);
    });
    searchInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && searchInput.value.trim()) {
        this.callbacks.onSearchEnter(searchInput.value.trim());
      }
    });

    this.topLeftEl
      .querySelector("#ce-toggle-drawer")
      ?.addEventListener("click", () => {
        this.drawerOpen = !this.drawerOpen;
        this.topLeftEl
          .querySelector("#ce-drawer")
          ?.classList.toggle("hidden", !this.drawerOpen);
        this.topLeftEl
          .querySelector("#ce-toggle-drawer")
          ?.classList.toggle("active", this.drawerOpen);
      });

    this.topLeftEl
      .querySelector("#ce-refresh")
      ?.addEventListener("click", () => this.callbacks.onRefresh());

    this.topLeftEl
      .querySelectorAll<HTMLButtonElement>("[data-layer]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const key = btn.dataset.layer as LayerKind;
          this.filters = {
            ...this.filters,
            layers: {
              ...this.filters.layers,
              [key]: !this.filters.layers[key],
            },
          };
          btn.classList.toggle("off", !this.filters.layers[key]);
          this.callbacks.onFiltersChanged(this.filters);
        });
      });

    this.topLeftEl
      .querySelector<HTMLInputElement>("#ce-opt-trace")
      ?.addEventListener("change", (e) => {
        this.filters = {
          ...this.filters,
          endToEndTrace: (e.target as HTMLInputElement).checked,
        };
        this.callbacks.onFiltersChanged(this.filters);
      });

    this.topLeftEl
      .querySelector<HTMLInputElement>("#ce-opt-symbols")
      ?.addEventListener("change", (e) => {
        this.filters = {
          ...this.filters,
          expandAllSymbols: (e.target as HTMLInputElement).checked,
        };
        this.callbacks.onFiltersChanged(this.filters);
      });

    this.topLeftEl
      .querySelector<HTMLInputElement>("#ce-opt-edgelabels")
      ?.addEventListener("change", (e) => {
        this.filters = {
          ...this.filters,
          showEdgeLabels: (e.target as HTMLInputElement).checked,
        };
        this.callbacks.onFiltersChanged(this.filters);
      });

    const repSlider =
      this.topLeftEl.querySelector<HTMLInputElement>("#ce-phys-rep");
    repSlider?.addEventListener("input", () => {
      const val = Number(repSlider.value);
      this.physics = { ...this.physics, repulsion: -val };
      const label = this.topLeftEl.querySelector("#val-rep");
      if (label) {
        label.textContent = String(val);
      }
      this.callbacks.onPhysicsChanged(this.physics);
    });

    const distSlider =
      this.topLeftEl.querySelector<HTMLInputElement>("#ce-phys-dist");
    distSlider?.addEventListener("input", () => {
      const val = Number(distSlider.value);
      this.physics = { ...this.physics, linkDistance: val };
      const label = this.topLeftEl.querySelector("#val-dist");
      if (label) {
        label.textContent = String(val);
      }
      this.callbacks.onPhysicsChanged(this.physics);
    });

    const clusterSlider =
      this.topLeftEl.querySelector<HTMLInputElement>("#ce-phys-cluster");
    clusterSlider?.addEventListener("input", () => {
      const val = Number(clusterSlider.value);
      this.physics = { ...this.physics, clusterPull: val / 100 };
      const label = this.topLeftEl.querySelector("#val-cluster");
      if (label) {
        label.textContent = `${val}%`;
      }
      this.callbacks.onPhysicsChanged(this.physics);
    });
  }

  private renderBottomLeft(): void {
    const diags = this.graph?.diagnostics ?? [];
    const stats = this.graph?.stats;

    this.bottomLeftEl.innerHTML = `
      <div id="ce-diag-popover" class="hud-card diag-popover ${this.diagPopoverOpen ? "" : "hidden"}">
        ${
          diags.length === 0
            ? `<div class="insp-item-sub">No loose ends detected!</div>`
            : diags
                .map(
                  (d, idx) => `
              <button class="insp-item warning" data-diag-idx="${idx}">
                <div class="insp-item-main">
                  <span class="insp-item-name">⚠ ${d.title}</span>
                  <span class="insp-item-sub">${d.location ? `${d.location.relativePath}:${d.location.line}` : d.message}</span>
                </div>
              </button>`
                )
                .join("")
        }
      </div>
      <div class="hud-card legend-bar">
        ${LAYER_LABELS.slice(0, 4)
          .map(
            (l) => `
          <span class="legend-item">
            <span class="color-dot" style="background:${LAYER_COLORS[l.key]}"></span>
            ${l.label}
          </span>`
          )
          .join("")}
        ${stats ? `<span class="legend-item">· ${stats.totalFiles} files · ${stats.apiEndpoints} routes</span>` : ""}
        ${
          diags.length > 0
            ? `<button id="ce-diag-btn" class="diag-pill">⚠ ${diags.length} Loose Ends</button>`
            : ""
        }
      </div>
    `;

    this.bottomLeftEl
      .querySelector("#ce-diag-btn")
      ?.addEventListener("click", () => {
        this.diagPopoverOpen = !this.diagPopoverOpen;
        this.bottomLeftEl
          .querySelector("#ce-diag-popover")
          ?.classList.toggle("hidden", !this.diagPopoverOpen);
      });

    this.bottomLeftEl
      .querySelectorAll<HTMLButtonElement>("[data-diag-idx]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const idx = Number(btn.dataset.diagIdx);
          const diag = diags[idx];
          if (diag) {
            this.callbacks.onSelectDiagnostic(diag);
          }
        });
      });
  }

  private renderBottomRight(): void {
    this.bottomRightEl.innerHTML = `
      <div class="hud-card zoom-group">
        <button id="ce-zoom-out" class="icon-btn" title="Zoom Out">−</button>
        <button id="ce-zoom-fit" class="icon-btn" title="Fit Graph to Screen">Fit</button>
        <button id="ce-zoom-in" class="icon-btn" title="Zoom In">+</button>
        <div class="export-wrap">
          <button id="ce-export-btn" class="icon-btn" title="Export Graph">Export ▾</button>
          <div id="ce-export-menu" class="hud-card export-menu hidden">
            <button class="export-item" data-export="png">Export as PNG</button>
            <button class="export-item" data-export="svg">Export as SVG</button>
            <button class="export-item" data-export="mermaid">Export as Mermaid</button>
          </div>
        </div>
      </div>
    `;

    this.bottomRightEl
      .querySelector("#ce-zoom-in")
      ?.addEventListener("click", () => this.callbacks.onZoomIn());
    this.bottomRightEl
      .querySelector("#ce-zoom-out")
      ?.addEventListener("click", () => this.callbacks.onZoomOut());
    this.bottomRightEl
      .querySelector("#ce-zoom-fit")
      ?.addEventListener("click", () => this.callbacks.onFitView());

    const exportMenu = this.bottomRightEl.querySelector("#ce-export-menu");
    this.bottomRightEl
      .querySelector("#ce-export-btn")
      ?.addEventListener("click", () => {
        this.exportMenuOpen = !this.exportMenuOpen;
        exportMenu?.classList.toggle("hidden", !this.exportMenuOpen);
      });

    this.bottomRightEl
      .querySelectorAll<HTMLButtonElement>("[data-export]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const fmt = btn.dataset.export as "png" | "svg" | "mermaid";
          this.exportMenuOpen = false;
          exportMenu?.classList.add("hidden");
          this.callbacks.onExport(fmt);
        });
      });
  }
}
