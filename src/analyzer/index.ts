import * as path from "node:path";
import type {
  DiagnosticItem,
  GraphEdge,
  GraphNode,
  LayerKind,
  ProjectGraph,
} from "../shared/graphTypes";
import { scanProjectFiles } from "./fileScanner";
import { DiagnosticsPlugin } from "./plugins/diagnosticsPlugin";
import { DockerAndEnvPlugin } from "./plugins/dockerEnvPlugin";
import { GoJavaModulePlugin } from "./plugins/goJavaModulePlugin";
import { ProxyAndApiBridgePlugin } from "./plugins/proxyPlugin";
import { PythonModulePlugin } from "./plugins/pythonModulePlugin";
import { SqlSchemaPlugin } from "./plugins/sqlSchemaPlugin";
import { TsModulePlugin } from "./plugins/tsModulePlugin";
import type { AnalyzerContext, AnalyzerPlugin } from "./types";

function inferLayerFromPath(relPath: string): LayerKind {
  const lower = relPath.toLowerCase();
  const segs = lower.split("/");

  // Next.js App Router / Pages Router API routes are backend
  if (
    /\/api\/.*\/route\.(ts|js|mjs|cjs)$/.test(lower) ||
    /^api\/.*\/route\.(ts|js|mjs|cjs)$/.test(lower) ||
    lower.includes("pages/api/")
  ) {
    return "backend";
  }

  if (
    segs.includes("frontend") ||
    segs.includes("client") ||
    segs.includes("web") ||
    segs.includes("ui") ||
    segs.includes("components") ||
    lower.endsWith(".tsx") ||
    lower.endsWith(".jsx") ||
    lower.endsWith(".vue") ||
    lower.endsWith(".svelte") ||
    lower.endsWith(".astro")
  ) {
    return "frontend";
  }

  if (lower.endsWith(".conf") || lower.includes("nginx")) {
    return "proxy";
  }

  if (
    lower.endsWith(".py") ||
    lower.endsWith(".go") ||
    lower.endsWith(".java") ||
    segs.includes("backend") ||
    segs.includes("server") ||
    segs.includes("api") ||
    segs.includes("controllers") ||
    segs.includes("routes") ||
    segs.includes("repositories") ||
    segs.includes("middlewares")
  ) {
    return "backend";
  }

  if (
    segs.includes("db-init") ||
    segs.includes("prisma") ||
    lower.endsWith(".sql") ||
    lower.endsWith(".prisma")
  ) {
    return "database";
  }

  return "backend";
}

export function createDefaultPlugins(): AnalyzerPlugin[] {
  return [
    new TsModulePlugin(),
    new PythonModulePlugin(),
    new GoJavaModulePlugin(),
    new ProxyAndApiBridgePlugin(),
    new SqlSchemaPlugin(),
    new DockerAndEnvPlugin(),
    new DiagnosticsPlugin(),
  ];
}

export async function analyzeProject(
  rootPath: string,
  plugins: AnalyzerPlugin[] = createDefaultPlugins()
): Promise<ProjectGraph> {
  const resolvedRoot = path.resolve(rootPath);
  const projectName = path.basename(resolvedRoot);
  const files = scanProjectFiles(resolvedRoot);

  const filesByRel = new Map(files.map((f) => [f.relPath, f]));
  const filesByAbs = new Map(files.map((f) => [f.absPath, f]));

  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const diagnostics: DiagnosticItem[] = [];

  const ctx: AnalyzerContext = {
    rootPath: resolvedRoot,
    projectName,
    files,
    filesByRel,
    filesByAbs,
    nodes,
    edges,
    diagnostics,
    httpCalls: [],
    expressMounts: [],
    expressRoutes: [],
    proxyRules: [],
    sqlQueries: [],
    dbTables: new Map(),
    stubs: [],
    definedEnvVars: new Map(),
    usedEnvVars: [],
    addNode(node) {
      nodes.set(node.id, node);
    },
    addEdge(edge) {
      if (!edges.has(edge.id)) {
        edges.set(edge.id, edge);
      }
    },
    addDiagnostic(diag) {
      if (!diagnostics.some((d) => d.id === diag.id)) {
        diagnostics.push(diag);
      }
    },
    inferLayer: inferLayerFromPath,
  };

  for (const plugin of plugins) {
    await plugin.run(ctx);
  }

  // Filter out dangling edges whose source or target doesn't exist
  const validEdges = Array.from(edges.values()).filter(
    (e) => nodes.has(e.source) && nodes.has(e.target)
  );
  const allNodes = Array.from(nodes.values());
  const fileNodes = allNodes.filter((n) => n.kind === "file");

  return {
    rootPath: resolvedRoot,
    projectName,
    analyzedAt: new Date().toISOString(),
    nodes: allNodes,
    edges: validEdges,
    diagnostics,
    stats: {
      totalFiles: fileNodes.length,
      frontendFiles: fileNodes.filter((n) => n.layer === "frontend").length,
      backendFiles: fileNodes.filter((n) => n.layer === "backend").length,
      apiEndpoints: ctx.expressRoutes.length,
      apiCalls: ctx.httpCalls.length,
      dbTables: allNodes.filter((n) => n.kind === "db-table").length,
      dockerServices: allNodes.filter((n) => n.kind === "docker-service")
        .length,
      diagnosticsCount: diagnostics.length,
    },
  };
}
