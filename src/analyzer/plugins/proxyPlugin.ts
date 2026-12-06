import * as fs from "node:fs";
import * as ts from "typescript";
import type { AnalyzerContext, AnalyzerPlugin } from "../types";

const VITE_CONFIG_RE = /(^|\/)vite\.config\.(ts|js|mjs|cjs)$/i;
const NEXT_CONFIG_RE = /(^|\/)next\.config\.(ts|js|mjs|cjs)$/i;
const NGINX_CONF_RE = /(^|\/)(?:nginx\.conf|.*\.conf)$/i;

function joinPaths(prefix: string, local: string): string {
  const a = prefix === "/" ? "" : prefix.replace(/\/+$/, "");
  const b = local === "/" ? "" : local.startsWith("/") ? local : `/${local}`;
  return `${a}${b}` || "/";
}

function routePathMatches(callPath: string, routePath: string): boolean {
  const callSegs = callPath.split("/").filter(Boolean);
  const routeSegs = routePath.split("/").filter(Boolean);
  if (callSegs.length !== routeSegs.length) {
    return false;
  }
  for (let i = 0; i < routeSegs.length; i++) {
    const r = routeSegs[i];
    const c = callSegs[i];
    if (r.startsWith(":") || c.startsWith(":")) {
      continue;
    }
    if (r !== c) {
      return false;
    }
  }
  return true;
}

function getLine(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

export class ProxyAndApiBridgePlugin implements AnalyzerPlugin {
  readonly name = "proxy-and-api-bridge";

  run(ctx: AnalyzerContext): void {
    // 1. Parse Vite proxy rules
    for (const file of ctx.files) {
      if (!VITE_CONFIG_RE.test(file.relPath)) {
        continue;
      }
      let text = "";
      try {
        text = fs.readFileSync(file.absPath, "utf8");
      } catch {
        continue;
      }

      const sf = ts.createSourceFile(
        file.absPath,
        text,
        ts.ScriptTarget.Latest,
        true
      );

      const visit = (node: ts.Node) => {
        if (
          ts.isPropertyAssignment(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text === "proxy" &&
          ts.isObjectLiteralExpression(node.initializer)
        ) {
          for (const entry of node.initializer.properties) {
            if (!ts.isPropertyAssignment(entry)) {
              continue;
            }
            const prefix =
              ts.isStringLiteral(entry.name) || ts.isIdentifier(entry.name)
                ? entry.name.text
                : undefined;
            if (!prefix) {
              continue;
            }

            let target = "";
            let stripPrefix: string | undefined;
            const line = getLine(sf, entry.getStart(sf));

            if (ts.isStringLiteral(entry.initializer)) {
              target = entry.initializer.text;
            } else if (ts.isObjectLiteralExpression(entry.initializer)) {
              for (const prop of entry.initializer.properties) {
                if (!ts.isPropertyAssignment(prop)) {
                  continue;
                }
                const key = ts.isIdentifier(prop.name)
                  ? prop.name.text
                  : ts.isStringLiteral(prop.name)
                    ? prop.name.text
                    : "";
                if (key === "target" && ts.isStringLiteral(prop.initializer)) {
                  target = prop.initializer.text;
                }
                if (key === "rewrite") {
                  const rewriteText = prop.initializer.getText(sf);
                  // e.g. path.replace(/^\/api/, "")
                  const reMatch = rewriteText.match(
                    /replace\s*\(\s*\/\^?\\?\/?([a-zA-Z0-9_\-/]+)\/\s*,\s*["']([^"']*)["']\s*\)/
                  );
                  if (reMatch && reMatch[2] === "") {
                    const stripped = reMatch[1].replace(/\\\//g, "/");
                    stripPrefix = stripped.startsWith("/")
                      ? stripped
                      : `/${stripped}`;
                  } else if (rewriteText.includes(prefix)) {
                    stripPrefix = prefix;
                  }
                }
              }
            }

            const proxyNodeId = `proxy:${file.relPath}:${prefix}`;
            ctx.proxyRules.push({
              id: proxyNodeId,
              nodeId: proxyNodeId,
              configFileAbs: file.absPath,
              configFileRel: file.relPath,
              prefix,
              target: target || "backend",
              stripPrefix,
              line,
            });

            ctx.addNode({
              id: proxyNodeId,
              label: `Proxy ${prefix}`,
              sublabel: `→ ${target || "backend"}`,
              kind: "proxy",
              layer: "proxy",
              role: "config",
              location: {
                filePath: file.absPath,
                relativePath: file.relPath,
                line,
              },
              symbols: [],
              externalImports: [],
              envVars: [],
              metadata: {
                prefix,
                target,
                stripPrefix: stripPrefix ?? "none",
                configFile: file.relPath,
              },
            });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    // 1b. Parse Next.js rewrites (next.config.*) & Nginx reverse proxy (nginx.conf / *.conf)
    for (const file of ctx.files) {
      if (NEXT_CONFIG_RE.test(file.relPath)) {
        let text = "";
        try {
          text = fs.readFileSync(file.absPath, "utf8");
        } catch {
          continue;
        }
        const rewriteRe =
          /source\s*:\s*["'](\/[^"']+)["'][\s\S]*?destination\s*:\s*["']([^"']+)["']/g;
        let m: RegExpExecArray | null;
        while ((m = rewriteRe.exec(text)) !== null) {
          const prefix = m[1].replace(/\/:path\*?$/, "").replace(/\/\*$/, "") || "/";
          const target = m[2];
          const line = text.slice(0, m.index).split("\n").length;
          const destPath = target.replace(/^https?:\/\/[^/]+/i, "").replace(/\/:path\*?$/, "");
          const stripPrefix =
            prefix !== "/" && !destPath.startsWith(prefix) ? prefix : undefined;
          const proxyNodeId = `proxy:${file.relPath}:${prefix}`;
          ctx.proxyRules.push({
            id: proxyNodeId,
            nodeId: proxyNodeId,
            configFileAbs: file.absPath,
            configFileRel: file.relPath,
            prefix,
            target,
            stripPrefix,
            line,
          });
          ctx.addNode({
            id: proxyNodeId,
            label: `Next Rewrite ${prefix}`,
            sublabel: `→ ${target}`,
            kind: "proxy",
            layer: "proxy",
            role: "config",
            location: { filePath: file.absPath, relativePath: file.relPath, line },
            symbols: [],
            externalImports: [],
            envVars: [],
            metadata: { prefix, target, stripPrefix: stripPrefix ?? "none", configFile: file.relPath },
          });
        }
      } else if (NGINX_CONF_RE.test(file.relPath)) {
        let text = "";
        try {
          text = fs.readFileSync(file.absPath, "utf8");
        } catch {
          continue;
        }
        const locRe = /location\s+(?:~\*?\s+|=\s+|\^~\s+)?(\/[^\s{]+)\s*\{([\s\S]*?)\}/g;
        let m: RegExpExecArray | null;
        while ((m = locRe.exec(text)) !== null) {
          const prefix = m[1].replace(/\/+$/, "") || "/";
          const body = m[2];
          const passMatch = body.match(/proxy_pass\s+(https?:\/\/[^\s;]+)\s*;/i);
          if (!passMatch) continue;
          const target = passMatch[1];
          const line = text.slice(0, m.index).split("\n").length;
          const hasTargetPath = /^https?:\/\/[^/]+\//i.test(target);
          const stripPrefix =
            prefix !== "/" && (hasTargetPath || /\brewrite\s+\^?\/?/.test(body))
              ? prefix
              : undefined;
          const proxyNodeId = `proxy:${file.relPath}:${prefix}`;
          ctx.proxyRules.push({
            id: proxyNodeId,
            nodeId: proxyNodeId,
            configFileAbs: file.absPath,
            configFileRel: file.relPath,
            prefix,
            target,
            stripPrefix,
            line,
          });
          ctx.addNode({
            id: proxyNodeId,
            label: `Nginx ${prefix}`,
            sublabel: `→ ${target}`,
            kind: "proxy",
            layer: "proxy",
            role: "config",
            location: { filePath: file.absPath, relativePath: file.relPath, line },
            symbols: [],
            externalImports: [],
            envVars: [],
            metadata: { prefix, target, stripPrefix: stripPrefix ?? "none", configFile: file.relPath },
          });
        }
      }
    }

    // Also support package.json "proxy"
    for (const file of ctx.files) {
      if (file.name !== "package.json") {
        continue;
      }
      try {
        const pkg = JSON.parse(fs.readFileSync(file.absPath, "utf8"));
        if (typeof pkg.proxy === "string" && ctx.proxyRules.length === 0) {
          const proxyNodeId = `proxy:${file.relPath}:/`;
          ctx.proxyRules.push({
            id: proxyNodeId,
            nodeId: proxyNodeId,
            configFileAbs: file.absPath,
            configFileRel: file.relPath,
            prefix: "/",
            target: pkg.proxy,
            line: 1,
          });
          ctx.addNode({
            id: proxyNodeId,
            label: `Proxy /`,
            sublabel: `→ ${pkg.proxy}`,
            kind: "proxy",
            layer: "proxy",
            role: "config",
            location: {
              filePath: file.absPath,
              relativePath: file.relPath,
              line: 1,
            },
            symbols: [],
            externalImports: [],
            envVars: [],
            metadata: {
              prefix: "/",
              target: pkg.proxy,
              configFile: file.relPath,
            },
          });
        }
      } catch {
        // ignore invalid json
      }
    }

    // 2. Resolve full Express route paths from app.use(prefix, router)
    const routerPrefixes = new Map<string, string[]>();
    for (const mount of ctx.expressMounts) {
      if (mount.targetNodeId) {
        const list = routerPrefixes.get(mount.targetNodeId) ?? [];
        if (!list.includes(mount.prefix)) {
          list.push(mount.prefix);
        }
        routerPrefixes.set(mount.targetNodeId, list);
      }
    }

    for (const route of ctx.expressRoutes) {
      const prefixes = routerPrefixes.get(route.nodeId);
      if (prefixes && prefixes.length > 0 && !route.isMountedOnApp) {
        route.fullPath = joinPaths(prefixes[0], route.localPath);
      } else {
        route.fullPath = route.localPath;
      }

      // Update satellite node and parent symbol label with resolved full path
      const symNode = ctx.nodes.get(route.symbolId);
      if (symNode) {
        symNode.label = `${route.method} ${route.fullPath}`;
        symNode.metadata.httpPath = route.fullPath;
      }
      const parentNode = ctx.nodes.get(route.nodeId);
      if (parentNode) {
        const sym = parentNode.symbols.find((s) => s.id === route.symbolId);
        if (sym) {
          sym.name = `${route.method} ${route.fullPath}`;
          sym.resolvedPath = route.fullPath;
        }
      }
    }

    // 3. Wire Frontend HTTP calls <-> Proxy <-> Backend Express routes
    for (const call of ctx.httpCalls) {
      let effectivePath = call.normalizedPath;
      let matchedProxy = ctx.proxyRules.find(
        (rule) =>
          call.normalizedPath === rule.prefix ||
          call.normalizedPath.startsWith(
            rule.prefix.endsWith("/") ? rule.prefix : `${rule.prefix}/`
          )
      );

      if (matchedProxy?.stripPrefix) {
        if (effectivePath.startsWith(matchedProxy.stripPrefix)) {
          effectivePath =
            effectivePath.slice(matchedProxy.stripPrefix.length) || "/";
        }
      }

      // Match against backend Express routes
      const matchedRoute = ctx.expressRoutes.find(
        (r) =>
          (r.method === call.method || r.method === "ALL") &&
          routePathMatches(effectivePath, r.fullPath)
      );

      if (matchedRoute) {
        call.matchedRouteId = matchedRoute.id;
      }

      if (matchedProxy) {
        // Frontend file -> Proxy
        ctx.addEdge({
          id: `edge:apicall:${call.sourceNodeId}->${matchedProxy.nodeId}:${call.method}:${call.normalizedPath}`,
          source: call.sourceNodeId,
          target: matchedProxy.nodeId,
          kind: "api-call",
          label: `${call.method} ${call.normalizedPath}`,
          detail: call.functionName
            ? `${call.functionName}() → ${call.method} ${call.rawUrl}`
            : `${call.method} ${call.rawUrl}`,
          line: call.line,
        });

        // Satellite function -> Proxy
        if (call.symbolId && ctx.nodes.has(call.symbolId)) {
          ctx.addEdge({
            id: `edge:sym-apicall:${call.symbolId}->${matchedProxy.nodeId}:${call.method}:${call.normalizedPath}`,
            source: call.symbolId,
            target: matchedProxy.nodeId,
            kind: "symbol-call",
            label: `${call.method} ${call.normalizedPath}`,
            line: call.line,
            isSatelliteEdge: true,
          });
        }

        if (matchedRoute) {
          // Proxy -> Backend router/app file
          ctx.addEdge({
            id: `edge:proxy:${matchedProxy.nodeId}->${matchedRoute.nodeId}:${matchedRoute.method}:${matchedRoute.fullPath}`,
            source: matchedProxy.nodeId,
            target: matchedRoute.nodeId,
            kind: "proxy-forward",
            label: `${matchedRoute.method} ${matchedRoute.fullPath}`,
            detail: `Forwarded from ${call.normalizedPath} → ${matchedRoute.fullPath}`,
            line: matchedProxy.line,
          });

          // Proxy -> Backend route satellite
          if (ctx.nodes.has(matchedRoute.symbolId)) {
            ctx.addEdge({
              id: `edge:sym-proxy:${matchedProxy.nodeId}->${matchedRoute.symbolId}`,
              source: matchedProxy.nodeId,
              target: matchedRoute.symbolId,
              kind: "symbol-call",
              label: `${matchedRoute.method} ${matchedRoute.fullPath}`,
              line: matchedProxy.line,
              isSatelliteEdge: true,
            });
          }
        }
      } else if (matchedRoute) {
        // Direct Frontend -> Backend call (no proxy)
        ctx.addEdge({
          id: `edge:apicall:${call.sourceNodeId}->${matchedRoute.nodeId}:${call.method}:${effectivePath}`,
          source: call.sourceNodeId,
          target: matchedRoute.nodeId,
          kind: "api-call",
          label: `${call.method} ${effectivePath}`,
          line: call.line,
        });
        if (
          call.symbolId &&
          ctx.nodes.has(call.symbolId) &&
          ctx.nodes.has(matchedRoute.symbolId)
        ) {
          ctx.addEdge({
            id: `edge:sym-apicall:${call.symbolId}->${matchedRoute.symbolId}`,
            source: call.symbolId,
            target: matchedRoute.symbolId,
            kind: "symbol-call",
            label: `${call.method} ${effectivePath}`,
            line: call.line,
            isSatelliteEdge: true,
          });
        }
      }
    }

    // If a proxy exists and there is a backend app/server node but no proxy-forward edge yet, still connect proxy -> app
    for (const proxy of ctx.proxyRules) {
      const hasForward = Array.from(ctx.edges.values()).some(
        (e) => e.source === proxy.nodeId && e.kind === "proxy-forward"
      );
      if (!hasForward) {
        const backendApp = Array.from(ctx.nodes.values()).find(
          (n) =>
            n.layer === "backend" && (n.role === "app" || n.role === "server")
        );
        if (backendApp) {
          ctx.addEdge({
            id: `edge:proxy-default:${proxy.nodeId}->${backendApp.id}`,
            source: proxy.nodeId,
            target: backendApp.id,
            kind: "proxy-forward",
            label: proxy.target,
            line: proxy.line,
          });
        }
      }
    }
  }
}
