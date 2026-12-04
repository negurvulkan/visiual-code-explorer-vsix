import type { AnalyzerContext, AnalyzerPlugin } from "../types";

export class DiagnosticsPlugin implements AnalyzerPlugin {
  readonly name = "loose-ends-diagnostics";

  run(ctx: AnalyzerContext): void {
    // 1. Unmatched Frontend HTTP calls
    for (const call of ctx.httpCalls) {
      if (!call.matchedRouteId) {
        ctx.addDiagnostic({
          id: `diag:unmatched-fetch:${call.id}`,
          severity: "warning",
          category: "unmatched-fetch",
          title: `Unmatched API call: ${call.method} ${call.normalizedPath}`,
          message: `${call.sourceFileRel}:${call.line} calls ${call.method} "${call.rawUrl}", but no matching backend route was found.`,
          nodeId: call.sourceNodeId,
          location: {
            filePath: call.sourceFileAbs,
            relativePath: call.sourceFileRel,
            line: call.line,
          },
        });
      }
    }

    // 2. Stub / Fake data functions
    for (const stub of ctx.stubs) {
      ctx.addDiagnostic({
        id: `diag:stub:${stub.nodeId}:${stub.functionName}`,
        severity: "warning",
        category: "stub-function",
        title: `Unwired stub: ${stub.functionName}()`,
        message: `${stub.location.relativePath}:${stub.location.line} — ${stub.reason}`,
        nodeId: stub.nodeId,
        location: stub.location,
      });
    }

    // 3. Unused backend routes
    const matchedRouteIds = new Set(
      ctx.httpCalls
        .map((c) => c.matchedRouteId)
        .filter((id): id is string => Boolean(id))
    );
    for (const route of ctx.expressRoutes) {
      if (!matchedRouteIds.has(route.id)) {
        ctx.addDiagnostic({
          id: `diag:unused-route:${route.id}`,
          severity: "info",
          category: "unused-route",
          title: `Uncalled route: ${route.method} ${route.fullPath}`,
          message: `Defined in ${route.fileRel}:${route.line}, but no frontend fetch/axios call targets it yet.`,
          nodeId: route.nodeId,
          location: {
            filePath: route.fileAbs,
            relativePath: route.fileRel,
            line: route.line,
          },
        });
      }
    }

    // 4. Unused / disconnected code modules
    const incomingCount = new Map<string, number>();
    for (const edge of ctx.edges.values()) {
      if (
        edge.kind === "import" ||
        edge.kind === "route-mount" ||
        edge.kind === "proxy-forward" ||
        edge.kind === "api-call"
      ) {
        incomingCount.set(edge.target, (incomingCount.get(edge.target) ?? 0) + 1);
      }
    }

    for (const node of ctx.nodes.values()) {
      if (node.kind !== "file") {
        continue;
      }
      // Entry points & servers naturally have 0 incoming imports
      if (
        node.role === "entry" ||
        node.role === "server" ||
        node.role === "config" ||
        /^(main|index|server)\.(ts|tsx|js|jsx)$/i.test(node.label)
      ) {
        continue;
      }
      const inc = incomingCount.get(node.id) ?? 0;
      if (inc === 0) {
        ctx.addDiagnostic({
          id: `diag:unused-module:${node.id}`,
          severity: "warning",
          category: "unused-module",
          title: `Unconnected module: ${node.label}`,
          message: `${node.location?.relativePath ?? node.label} is not imported or mounted anywhere in the project.`,
          nodeId: node.id,
          location: node.location,
        });
      }
    }

    // 5. Missing .env variables referenced in code
    const reportedEnv = new Set<string>();
    for (const usage of ctx.usedEnvVars) {
      if (
        ctx.definedEnvVars.has(usage.name) ||
        reportedEnv.has(usage.name) ||
        /^(NODE_ENV|MODE|DEV|PROD|SSR|BASE_URL|PATH|HOME|PORT)$/.test(
          usage.name
        )
      ) {
        continue;
      }
      reportedEnv.add(usage.name);
      ctx.addDiagnostic({
        id: `diag:missing-env:${usage.name}`,
        severity: "warning",
        category: "missing-env",
        title: `Undefined env variable: ${usage.name}`,
        message: `Referenced in ${usage.location.relativePath}:${usage.location.line}, but not found in .env or .env.example.`,
        nodeId: usage.sourceNodeId,
        location: usage.location,
      });
    }

    // Annotate nodes with warning counts
    const warningCounts = new Map<string, number>();
    for (const d of ctx.diagnostics) {
      if (d.nodeId) {
        warningCounts.set(d.nodeId, (warningCounts.get(d.nodeId) ?? 0) + 1);
      }
    }
    for (const [nodeId, count] of warningCounts.entries()) {
      const n = ctx.nodes.get(nodeId);
      if (n) {
        n.hasWarning = true;
        n.warningCount = count;
      }
    }
  }
}
