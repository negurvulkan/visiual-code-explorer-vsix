import type {
  ExtensionToWebviewMessage,
  ProjectGraph,
  WebviewToExtensionMessage,
} from "../shared/graphTypes";
import { ControlsHud } from "./controls";
import { exportAsMermaid, exportAsSvg } from "./exporter";
import {
  GraphCanvas,
  type PhysicsSettings,
  type ViewFilters,
} from "./graphCanvas";
import { InspectorPanel } from "./inspector";

declare function acquireVsCodeApi(): {
  postMessage(msg: WebviewToExtensionMessage): void;
};

const vscode = acquireVsCodeApi();

const initialFilters: ViewFilters = {
  layers: {
    frontend: true,
    proxy: true,
    backend: true,
    database: true,
    infra: false, // Docker & .env toggleable via filter
    external: false, // External npm packages toggleable via filter
  },
  expandAllSymbols: false,
  showEdgeLabels: true,
  endToEndTrace: true,
  searchQuery: "",
};

const initialPhysics: PhysicsSettings = {
  repulsion: -300,
  linkDistance: 105,
  centerStrength: 0.05,
  clusterPull: 0.08,
};

let currentGraph: ProjectGraph | null = null;

const canvasEl = document.getElementById("graph-canvas") as HTMLCanvasElement;
const inspectorEl = document.getElementById("inspector") as HTMLElement;
const topLeftEl = document.getElementById("hud-top-left") as HTMLElement;
const bottomLeftEl = document.getElementById("hud-bottom-left") as HTMLElement;
const bottomRightEl = document.getElementById(
  "hud-bottom-right"
) as HTMLElement;

const graphCanvas = new GraphCanvas(
  canvasEl,
  initialFilters,
  initialPhysics,
  {
    onSelectNode: (node) => {
      inspector.render(node);
    },
    onOpenLocation: (filePath, line) => {
      vscode.postMessage({ type: "openLocation", filePath, line });
    },
    onExpandedChanged: () => {
      // Refresh inspector expand/collapse label if needed
    },
  }
);

const inspector = new InspectorPanel(inspectorEl, {
  onClose: () => {
    graphCanvas.selectNodeById(null);
  },
  onOpenLocation: (filePath, line) => {
    vscode.postMessage({ type: "openLocation", filePath, line });
  },
  onFocusNode: (nodeId) => {
    graphCanvas.selectAndFocusNode(nodeId);
  },
  onToggleExpand: (nodeId) => {
    graphCanvas.toggleExpandNode(nodeId);
  },
  isExpanded: (nodeId) => graphCanvas.isNodeExpanded(nodeId),
  hasSatellites: (nodeId) => graphCanvas.hasSatellites(nodeId),
});

const controls = new ControlsHud(
  topLeftEl,
  bottomLeftEl,
  bottomRightEl,
  initialFilters,
  initialPhysics,
  {
    onFiltersChanged: (filters) => graphCanvas.updateFilters(filters),
    onPhysicsChanged: (physics) => graphCanvas.updatePhysics(physics),
    onRefresh: () => vscode.postMessage({ type: "requestRefresh" }),
    onZoomIn: () => graphCanvas.zoomBy(1.22),
    onZoomOut: () => graphCanvas.zoomBy(0.82),
    onFitView: () => graphCanvas.fitToView(),
    onSearchEnter: (query) => {
      if (!currentGraph) {
        return;
      }
      const q = query.toLowerCase();
      const match = currentGraph.nodes.find(
        (n) =>
          n.label.toLowerCase().includes(q) ||
          n.location?.relativePath.toLowerCase().includes(q)
      );
      if (match) {
        graphCanvas.selectAndFocusNode(match.id);
      }
    },
    onSelectDiagnostic: (diag) => {
      if (diag.nodeId) {
        graphCanvas.selectAndFocusNode(diag.nodeId);
      }
      if (diag.location) {
        vscode.postMessage({
          type: "openLocation",
          filePath: diag.location.filePath,
          line: diag.location.line,
        });
      }
    },
    onExport: (format) => {
      const slug = (currentGraph?.projectName ?? "architecture").replace(
        /[^a-zA-Z0-9_-]/g,
        "-"
      );
      if (format === "png") {
        vscode.postMessage({
          type: "exportFile",
          format: "png",
          content: graphCanvas.exportPngDataUrl(),
          suggestedName: `${slug}-graph.png`,
        });
      } else if (format === "svg") {
        const snap = graphCanvas.getVisibleSnapshot();
        vscode.postMessage({
          type: "exportFile",
          format: "svg",
          content: exportAsSvg(
            snap.nodes,
            snap.edges,
            snap.bgColor,
            snap.textColor
          ),
          suggestedName: `${slug}-graph.svg`,
        });
      } else {
        const snap = graphCanvas.getVisibleSnapshot();
        vscode.postMessage({
          type: "exportFile",
          format: "mermaid",
          content: exportAsMermaid(snap.nodes, snap.edges),
          suggestedName: `${slug}-graph.mmd`,
        });
      }
    },
  }
);

window.addEventListener("message", (event: MessageEvent<ExtensionToWebviewMessage>) => {
  const msg = event.data;
  switch (msg.type) {
    case "graphData":
      currentGraph = msg.graph;
      graphCanvas.setGraph(msg.graph, msg.incremental);
      inspector.setGraph(msg.graph);
      controls.setGraph(msg.graph);
      break;
    case "activeFileChanged":
      graphCanvas.setActiveEditorFile(msg.filePath);
      break;
    case "focusNode":
      graphCanvas.selectAndFocusNode(msg.nodeId);
      break;
  }
});

// Signal extension host that webview is ready to receive the graph
vscode.postMessage({ type: "ready" });
