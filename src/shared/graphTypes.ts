export type LayerKind =
  | "frontend"
  | "proxy"
  | "backend"
  | "database"
  | "infra"
  | "external";

export type NodeKind =
  | "file"
  | "proxy"
  | "db-table"
  | "docker-service"
  | "env-var"
  | "external-pkg"
  | "symbol";

export type SubRole =
  | "entry"
  | "component"
  | "api-client"
  | "style"
  | "server"
  | "app"
  | "router"
  | "controller"
  | "service"
  | "repository"
  | "middleware"
  | "util"
  | "config"
  | "schema"
  | "route"
  | "function"
  | "table"
  | "container"
  | "env"
  | "package"
  | "other";

export type EdgeKind =
  | "import"
  | "api-call"
  | "proxy-forward"
  | "route-mount"
  | "db-query"
  | "docker-link"
  | "env-use"
  | "external-import"
  | "contains"
  | "symbol-call";

export interface CodeLocation {
  filePath: string; // absolute path
  relativePath: string; // relative to workspace root
  line: number; // 1-based
  column?: number; // 1-based
}

export interface SymbolInfo {
  id: string;
  name: string;
  kind: "function" | "component" | "route" | "api-call" | "sql-query" | "column";
  exported?: boolean;
  line: number;
  httpMethod?: string;
  httpPath?: string;
  resolvedPath?: string;
  sqlOp?: string;
  sqlTable?: string;
  sqlSnippet?: string;
  isStub?: boolean;
  stubReason?: string;
  detail?: string;
}

export interface GraphNode {
  id: string;
  label: string;
  sublabel?: string;
  kind: NodeKind;
  layer: LayerKind;
  role: SubRole;
  parentId?: string; // for expandable satellite nodes
  location?: CodeLocation;
  symbols: SymbolInfo[];
  externalImports: string[];
  envVars: string[];
  metadata: Record<string, string | number | boolean | string[] | undefined>;
  hasWarning?: boolean;
  warningCount?: number;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: EdgeKind;
  label?: string;
  detail?: string;
  line?: number;
  isSatelliteEdge?: boolean; // only shown when relevant parent(s) expanded
}

export type DiagnosticCategory =
  | "unmatched-fetch"
  | "unused-route"
  | "unused-module"
  | "stub-function"
  | "missing-env";

export interface DiagnosticItem {
  id: string;
  severity: "warning" | "info" | "error";
  category: DiagnosticCategory;
  title: string;
  message: string;
  nodeId?: string;
  location?: CodeLocation;
}

export interface GraphStats {
  totalFiles: number;
  frontendFiles: number;
  backendFiles: number;
  apiEndpoints: number;
  apiCalls: number;
  dbTables: number;
  dockerServices: number;
  diagnosticsCount: number;
}

export interface ProjectGraph {
  rootPath: string;
  projectName: string;
  analyzedAt: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  diagnostics: DiagnosticItem[];
  stats: GraphStats;
}

export type ExtensionToWebviewMessage =
  | { type: "graphData"; graph: ProjectGraph; incremental: boolean }
  | { type: "activeFileChanged"; filePath: string | null }
  | { type: "focusNode"; nodeId: string }
  | { type: "error"; message: string };

export type WebviewToExtensionMessage =
  | { type: "ready" }
  | { type: "openLocation"; filePath: string; line?: number }
  | { type: "requestRefresh" }
  | {
      type: "exportFile";
      format: "png" | "svg" | "mermaid";
      content: string; // base64 data URL for png, plain string for svg/mermaid
      suggestedName: string;
    };
