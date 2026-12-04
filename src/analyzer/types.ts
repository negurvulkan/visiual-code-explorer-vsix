import type {
  CodeLocation,
  DiagnosticItem,
  GraphEdge,
  GraphNode,
  LayerKind,
} from "../shared/graphTypes";

export interface ScannedFile {
  absPath: string;
  relPath: string; // normalized POSIX forward-slash relative path
  ext: string;
  name: string;
}

export interface HttpCallRecord {
  id: string;
  sourceNodeId: string;
  sourceFileAbs: string;
  sourceFileRel: string;
  functionName?: string;
  symbolId?: string;
  method: string;
  rawUrl: string;
  normalizedPath: string;
  line: number;
  matchedRouteId?: string;
}

export interface ExpressMountRecord {
  appNodeId: string;
  prefix: string;
  targetNodeId?: string;
  targetVarName?: string;
  line: number;
}

export interface ExpressRouteRecord {
  id: string;
  nodeId: string;
  fileAbs: string;
  fileRel: string;
  method: string;
  localPath: string;
  fullPath: string; // resolved after mount prefix resolution
  handlerName?: string;
  handlerTargetNodeId?: string;
  symbolId: string;
  line: number;
  isMountedOnApp: boolean;
}

export interface ProxyRuleRecord {
  id: string;
  nodeId: string;
  configFileAbs: string;
  configFileRel: string;
  prefix: string;
  target: string;
  stripPrefix?: string;
  line: number;
}

export interface SqlQueryRecord {
  sourceNodeId: string;
  sourceFileAbs: string;
  sourceFileRel: string;
  functionName?: string;
  symbolId?: string;
  operation: string; // SELECT, INSERT, UPDATE, DELETE
  tableName: string;
  snippet: string;
  line: number;
}

export interface DbTableRecord {
  tableName: string;
  nodeId: string;
  columns: { name: string; type: string; line: number }[];
  location: CodeLocation;
}

export interface StubRecord {
  nodeId: string;
  symbolId?: string;
  functionName: string;
  reason: string;
  location: CodeLocation;
}

export interface AnalyzerContext {
  rootPath: string;
  projectName: string;
  files: ScannedFile[];
  filesByRel: Map<string, ScannedFile>;
  filesByAbs: Map<string, ScannedFile>;

  nodes: Map<string, GraphNode>;
  edges: Map<string, GraphEdge>;
  diagnostics: DiagnosticItem[];

  // Shared intermediate facts populated across plugins
  httpCalls: HttpCallRecord[];
  expressMounts: ExpressMountRecord[];
  expressRoutes: ExpressRouteRecord[];
  proxyRules: ProxyRuleRecord[];
  sqlQueries: SqlQueryRecord[];
  dbTables: Map<string, DbTableRecord>;
  stubs: StubRecord[];
  definedEnvVars: Map<string, { valuePreview?: string; location: CodeLocation }>;
  usedEnvVars: { name: string; sourceNodeId: string; location: CodeLocation }[];

  // Helpers
  addNode(node: GraphNode): void;
  addEdge(edge: GraphEdge): void;
  addDiagnostic(diag: DiagnosticItem): void;
  inferLayer(relPath: string): LayerKind;
}

export interface AnalyzerPlugin {
  readonly name: string;
  run(ctx: AnalyzerContext): Promise<void> | void;
}
