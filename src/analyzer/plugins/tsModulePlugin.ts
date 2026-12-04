import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import type {
  GraphNode,
  LayerKind,
  SubRole,
  SymbolInfo,
} from "../../shared/graphTypes";
import { toPosixPath } from "../fileScanner";
import type { AnalyzerContext, AnalyzerPlugin, ScannedFile } from "../types";

const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const CONFIG_FILE_RE =
  /(^|\/)(vite|vitest|webpack|rollup|babel|eslint|prettier|tailwind|postcss|jest|next|nuxt|svelte|astro)\.config\.(ts|js|mjs|cjs)$/i;
const HTTP_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "head",
  "all",
]);

interface ImportBinding {
  targetNodeId: string;
  importedName?: string; // undefined for namespace/default
  isNamespace?: boolean;
  isDefault?: boolean;
}

export function fileNodeId(relPath: string): string {
  return `file:${relPath}`;
}

export function externalPkgNodeId(pkgName: string): string {
  return `pkg:${pkgName}`;
}

export function symbolNodeId(parentFileNodeId: string, symKey: string): string {
  return `sym:${parentFileNodeId}::${symKey}`;
}

function normalizePackageName(specifier: string): string {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split("/")[0];
}

function resolveRelativeImport(
  fromAbs: string,
  specifier: string,
  ctx: AnalyzerContext
): ScannedFile | undefined {
  const dir = path.dirname(fromAbs);
  const rawTarget = path.resolve(dir, specifier);

  const candidates: string[] = [rawTarget];

  // Handle TypeScript imports using .js/.jsx/.mjs/.cjs extension pointing to .ts/.tsx
  const ext = path.extname(rawTarget);
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    const stem = rawTarget.slice(0, -ext.length);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  } else if (ext === ".jsx") {
    const stem = rawTarget.slice(0, -ext.length);
    candidates.push(`${stem}.tsx`, `${stem}.ts`);
  } else if (!ext) {
    candidates.push(
      `${rawTarget}.ts`,
      `${rawTarget}.tsx`,
      `${rawTarget}.js`,
      `${rawTarget}.jsx`,
      `${rawTarget}.mjs`,
      path.join(rawTarget, "index.ts"),
      path.join(rawTarget, "index.tsx"),
      path.join(rawTarget, "index.js"),
      path.join(rawTarget, "index.jsx")
    );
  }

  for (const cand of candidates) {
    const found = ctx.filesByAbs.get(cand);
    if (found && CODE_EXTS.has(found.ext)) {
      return found;
    }
  }
  return undefined;
}

function getLineNumber(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function extractUrlTemplate(expr: ts.Expression): string | undefined {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  if (ts.isTemplateExpression(expr)) {
    let out = expr.head.text;
    for (const span of expr.templateSpans) {
      // If right after '?' it's query params, strip dynamic query part cleanly
      if (out.includes("?")) {
        out += span.literal.text;
      } else {
        const paramName = ts.isIdentifier(span.expression)
          ? span.expression.text
          : "param";
        out += `:${paramName}${span.literal.text}`;
      }
    }
    return out;
  }
  if (
    ts.isBinaryExpression(expr) &&
    expr.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const left = extractUrlTemplate(expr.left);
    const right = extractUrlTemplate(expr.right);
    if (left && right) {
      return left + right;
    }
    if (left) {
      return `${left}:param`;
    }
  }
  return undefined;
}

function normalizeUrlPath(rawUrl: string): string {
  let p = rawUrl.trim();
  // Strip protocol + host if full URL
  p = p.replace(/^https?:\/\/[^/]+/i, "");
  // Strip query string and hash
  p = p.split("?")[0].split("#")[0];
  // Remove trailing slash unless root
  if (p.length > 1 && p.endsWith("/")) {
    p = p.slice(0, -1);
  }
  if (!p.startsWith("/")) {
    p = "/" + p;
  }
  return p;
}

function extractFetchMethod(optionsArg?: ts.Expression): string {
  if (!optionsArg || !ts.isObjectLiteralExpression(optionsArg)) {
    return "GET";
  }
  for (const prop of optionsArg.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      ts.isIdentifier(prop.name) &&
      prop.name.text === "method" &&
      ts.isStringLiteral(prop.initializer)
    ) {
      return prop.initializer.text.toUpperCase();
    }
  }
  return "GET";
}

function extractSqlFromString(
  text: string
): { operation: string; tableName: string }[] {
  const results: { operation: string; tableName: string }[] = [];
  const seen = new Set<string>();
  const cleaned = text.replace(/\s+/g, " ").trim();

  const patterns: [RegExp, string][] = [
    [/\bSELECT\b[\s\S]*?\bFROM\s+["'`]?([a-zA-Z_][a-zA-Z0-9_.]*)["'`]?/gi, "SELECT"],
    [/\bJOIN\s+["'`]?([a-zA-Z_][a-zA-Z0-9_.]*)["'`]?/gi, "JOIN"],
    [/\bINSERT\s+INTO\s+["'`]?([a-zA-Z_][a-zA-Z0-9_.]*)["'`]?/gi, "INSERT"],
    [/\bUPDATE\s+["'`]?([a-zA-Z_][a-zA-Z0-9_.]*)["'`]?/gi, "UPDATE"],
    [/\bDELETE\s+FROM\s+["'`]?([a-zA-Z_][a-zA-Z0-9_.]*)["'`]?/gi, "DELETE"],
  ];

  for (const [re, op] of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) {
      const rawTable = m[1].split(".").pop() || m[1];
      const tableName = rawTable.toLowerCase();
      // Filter obvious SQL keywords
      if (
        tableName === "select" ||
        tableName === "where" ||
        tableName === "set" ||
        tableName === "values"
      ) {
        continue;
      }
      const key = `${op}:${tableName}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({ operation: op, tableName });
      }
    }
  }
  return results;
}

function inferRole(
  file: ScannedFile,
  layer: LayerKind,
  sourceText: string
): SubRole {
  const lowerRel = file.relPath.toLowerCase();
  const base = path.basename(file.relPath, file.ext).toLowerCase();

  if (base === "server" || /\.\s*listen\s*\(/.test(sourceText)) {
    return "server";
  }
  if (
    base === "app" &&
    (layer === "backend" || /\bexpress\s*\(\s*\)/.test(sourceText))
  ) {
    return "app";
  }
  if (
    base.includes("router") ||
    base.includes("route") ||
    lowerRel.includes("/routes/") ||
    /\bRouter\s*\(\s*\)/.test(sourceText)
  ) {
    return "router";
  }
  if (base.includes("controller") || lowerRel.includes("/controllers/")) {
    return "controller";
  }
  if (base.includes("service") || lowerRel.includes("/services/")) {
    return "service";
  }
  if (
    base.includes("repository") ||
    base.includes("repo") ||
    lowerRel.includes("/repositories/")
  ) {
    return "repository";
  }
  if (base.includes("middleware") || lowerRel.includes("/middlewares/")) {
    return "middleware";
  }
  if (
    lowerRel.includes("/utils/") ||
    lowerRel.includes("/util/") ||
    lowerRel.includes("/helpers/") ||
    lowerRel.includes("/lib/")
  ) {
    return "util";
  }
  if (
    layer === "frontend" &&
    (base === "api" || base.includes("client") || lowerRel.includes("/api/"))
  ) {
    return "api-client";
  }
  if (
    layer === "frontend" &&
    (base === "main" || base === "index") &&
    /createRoot|hydrateRoot|ReactDOM/.test(sourceText)
  ) {
    return "entry";
  }
  if (
    file.ext === ".tsx" ||
    file.ext === ".jsx" ||
    lowerRel.includes("/components/") ||
    lowerRel.includes("/pages/")
  ) {
    return "component";
  }
  return "other";
}

function getLeadingCommentText(sourceText: string, nodePos: number): string {
  const ranges = ts.getLeadingCommentRanges(sourceText, nodePos);
  if (!ranges || ranges.length === 0) {
    return "";
  }
  return ranges.map((r) => sourceText.slice(r.pos, r.end)).join("\n");
}

function getEnclosingFunctionName(node: ts.Node): string | undefined {
  let curr: ts.Node | undefined = node.parent;
  while (curr) {
    if (ts.isFunctionDeclaration(curr) && curr.name) {
      return curr.name.text;
    }
    if (
      (ts.isArrowFunction(curr) || ts.isFunctionExpression(curr)) &&
      curr.parent &&
      ts.isVariableDeclaration(curr.parent) &&
      ts.isIdentifier(curr.parent.name)
    ) {
      return curr.parent.name.text;
    }
    if (ts.isMethodDeclaration(curr) && ts.isIdentifier(curr.name)) {
      return curr.name.text;
    }
    curr = curr.parent;
  }
  return undefined;
}

function isExportedNode(node: ts.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(
    mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  );
}

export class TsModulePlugin implements AnalyzerPlugin {
  readonly name = "ts-module-analyzer";

  run(ctx: AnalyzerContext): void {
    const codeFiles = ctx.files.filter(
      (f) => CODE_EXTS.has(f.ext) && !CONFIG_FILE_RE.test(f.relPath)
    );

    // Track per-file import maps and symbol call sites for a second wiring pass
    const fileImports = new Map<string, Map<string, ImportBinding>>();
    const pendingSymbolCalls: {
      sourceFileId: string;
      sourceFuncName?: string;
      calleeObj?: string;
      calleeName: string;
      line: number;
    }[] = [];

    for (const file of codeFiles) {
      let sourceText = "";
      try {
        sourceText = fs.readFileSync(file.absPath, "utf8");
      } catch {
        continue;
      }

      const scriptKind =
        file.ext === ".tsx"
          ? ts.ScriptKind.TSX
          : file.ext === ".jsx"
            ? ts.ScriptKind.JSX
            : file.ext === ".js" || file.ext === ".mjs" || file.ext === ".cjs"
              ? ts.ScriptKind.JS
              : ts.ScriptKind.TS;

      const sf = ts.createSourceFile(
        file.absPath,
        sourceText,
        ts.ScriptTarget.Latest,
        true,
        scriptKind
      );

      const nodeId = fileNodeId(file.relPath);
      const layer = ctx.inferLayer(file.relPath);
      const role = inferRole(file, layer, sourceText);

      const node: GraphNode = {
        id: nodeId,
        label: file.name,
        sublabel: toPosixPath(path.dirname(file.relPath)),
        kind: "file",
        layer,
        role,
        location: {
          filePath: file.absPath,
          relativePath: file.relPath,
          line: 1,
        },
        symbols: [],
        externalImports: [],
        envVars: [],
        metadata: {
          lines: sf.getLineAndCharacterOfPosition(sourceText.length).line + 1,
        },
      };
      ctx.addNode(node);

      const importMap = new Map<string, ImportBinding>();
      fileImports.set(nodeId, importMap);

      const createdSymbolIds = new Set<string>();
      const registerSymbol = (sym: SymbolInfo, createSatellite = true) => {
        node.symbols.push(sym);
        if (!createSatellite || createdSymbolIds.has(sym.id)) {
          return;
        }
        createdSymbolIds.add(sym.id);

        const symRole: SubRole =
          sym.kind === "route"
            ? "route"
            : sym.kind === "component"
              ? "component"
              : "function";

        ctx.addNode({
          id: sym.id,
          label: sym.name,
          sublabel: sym.detail ?? file.name,
          kind: "symbol",
          layer,
          role: symRole,
          parentId: nodeId,
          location: {
            filePath: file.absPath,
            relativePath: file.relPath,
            line: sym.line,
          },
          symbols: [sym],
          externalImports: [],
          envVars: [],
          metadata: {
            symbolKind: sym.kind,
            httpMethod: sym.httpMethod,
            httpPath: sym.httpPath,
            isStub: sym.isStub,
          },
          hasWarning: sym.isStub,
          warningCount: sym.isStub ? 1 : 0,
        });

        ctx.addEdge({
          id: `edge:contains:${nodeId}->${sym.id}`,
          source: nodeId,
          target: sym.id,
          kind: "contains",
          isSatelliteEdge: true,
        });
      };

      const visit = (astNode: ts.Node) => {
        // 1. Imports
        if (
          ts.isImportDeclaration(astNode) &&
          ts.isStringLiteral(astNode.moduleSpecifier)
        ) {
          const spec = astNode.moduleSpecifier.text;
          const line = getLineNumber(sf, astNode.getStart(sf));

          if (spec.startsWith(".")) {
            const targetFile = resolveRelativeImport(file.absPath, spec, ctx);
            if (targetFile) {
              const targetId = fileNodeId(targetFile.relPath);
              ctx.addEdge({
                id: `edge:import:${nodeId}->${targetId}`,
                source: nodeId,
                target: targetId,
                kind: "import",
                line,
              });

              const clause = astNode.importClause;
              if (clause) {
                if (clause.name) {
                  importMap.set(clause.name.text, {
                    targetNodeId: targetId,
                    isDefault: true,
                  });
                }
                if (clause.namedBindings) {
                  if (ts.isNamespaceImport(clause.namedBindings)) {
                    importMap.set(clause.namedBindings.name.text, {
                      targetNodeId: targetId,
                      isNamespace: true,
                    });
                  } else if (ts.isNamedImports(clause.namedBindings)) {
                    for (const el of clause.namedBindings.elements) {
                      const local = el.name.text;
                      const imported = el.propertyName?.text ?? local;
                      importMap.set(local, {
                        targetNodeId: targetId,
                        importedName: imported,
                      });
                    }
                  }
                }
              }
            }
          } else {
            const pkgName = normalizePackageName(spec);
            if (!node.externalImports.includes(pkgName)) {
              node.externalImports.push(pkgName);
            }
            const pkgId = externalPkgNodeId(pkgName);
            if (!ctx.nodes.has(pkgId)) {
              ctx.addNode({
                id: pkgId,
                label: pkgName,
                sublabel: "npm package",
                kind: "external-pkg",
                layer: "external",
                role: "package",
                symbols: [],
                externalImports: [],
                envVars: [],
                metadata: {},
              });
            }
            ctx.addEdge({
              id: `edge:ext:${nodeId}->${pkgId}`,
              source: nodeId,
              target: pkgId,
              kind: "external-import",
              line,
            });
          }
        }

        // 2. Top-level / exported functions & React components
        if (ts.isFunctionDeclaration(astNode) && astNode.name) {
          const fnName = astNode.name.text;
          const exported = isExportedNode(astNode);
          const isTopLevel = astNode.parent === sf;
          if (exported || isTopLevel) {
            const line = getLineNumber(sf, astNode.getStart(sf));
            const fnText = astNode.getText(sf);
            const leadingComments = getLeadingCommentText(
              sourceText,
              astNode.pos
            );
            const isComponent =
              (file.ext === ".tsx" || file.ext === ".jsx") &&
              /^[A-Z]/.test(fnName);

            const stubCheck = detectStubFunction(
              fnName,
              fnText,
              leadingComments,
              role
            );

            const symId = symbolNodeId(nodeId, `fn:${fnName}`);
            registerSymbol(
              {
                id: symId,
                name: fnName,
                kind: isComponent ? "component" : "function",
                exported,
                line,
                isStub: stubCheck.isStub,
                stubReason: stubCheck.reason,
                detail: isComponent ? "React Component" : "Function",
              },
              exported || isComponent
            );

            if (stubCheck.isStub) {
              ctx.stubs.push({
                nodeId,
                symbolId: symId,
                functionName: fnName,
                reason: stubCheck.reason || "Stub / fake data implementation",
                location: {
                  filePath: file.absPath,
                  relativePath: file.relPath,
                  line,
                },
              });
            }
          }
        }

        if (ts.isVariableStatement(astNode) && astNode.parent === sf) {
          const exported = isExportedNode(astNode);
          const leadingComments = getLeadingCommentText(
            sourceText,
            astNode.pos
          );
          for (const decl of astNode.declarationList.declarations) {
            if (
              ts.isIdentifier(decl.name) &&
              decl.initializer &&
              (ts.isArrowFunction(decl.initializer) ||
                ts.isFunctionExpression(decl.initializer))
            ) {
              const fnName = decl.name.text;
              const line = getLineNumber(sf, decl.getStart(sf));
              const fnText = decl.initializer.getText(sf);
              const isComponent =
                (file.ext === ".tsx" || file.ext === ".jsx") &&
                /^[A-Z]/.test(fnName);
              const stubCheck = detectStubFunction(
                fnName,
                fnText,
                leadingComments,
                role
              );
              const symId = symbolNodeId(nodeId, `fn:${fnName}`);
              registerSymbol(
                {
                  id: symId,
                  name: fnName,
                  kind: isComponent ? "component" : "function",
                  exported,
                  line,
                  isStub: stubCheck.isStub,
                  stubReason: stubCheck.reason,
                  detail: isComponent ? "React Component" : "Function",
                },
                exported || isComponent
              );
              if (stubCheck.isStub) {
                ctx.stubs.push({
                  nodeId,
                  symbolId: symId,
                  functionName: fnName,
                  reason: stubCheck.reason || "Stub / fake data implementation",
                  location: {
                    filePath: file.absPath,
                    relativePath: file.relPath,
                    line,
                  },
                });
              }
            }
          }
        }

        // 3. Call Expressions: fetch, axios, express mounts/routes, SQL queries, symbol calls
        if (ts.isCallExpression(astNode)) {
          const line = getLineNumber(sf, astNode.getStart(sf));
          const enclosingFn = getEnclosingFunctionName(astNode);
          const enclosingSymId = enclosingFn
            ? symbolNodeId(nodeId, `fn:${enclosingFn}`)
            : undefined;

          // 3a. fetch(url, options?)
          if (
            ts.isIdentifier(astNode.expression) &&
            astNode.expression.text === "fetch" &&
            astNode.arguments.length >= 1
          ) {
            const rawUrl = extractUrlTemplate(astNode.arguments[0]);
            if (rawUrl) {
              const method = extractFetchMethod(astNode.arguments[1]);
              const normalizedPath = normalizeUrlPath(rawUrl);
              const callId = `httpcall:${nodeId}:${line}:${method}:${normalizedPath}`;
              ctx.httpCalls.push({
                id: callId,
                sourceNodeId: nodeId,
                sourceFileAbs: file.absPath,
                sourceFileRel: file.relPath,
                functionName: enclosingFn,
                symbolId: enclosingSymId,
                method,
                rawUrl,
                normalizedPath,
                line,
              });
              node.symbols.push({
                id: `sym-call:${callId}`,
                name: `${method} ${normalizedPath}`,
                kind: "api-call",
                line,
                httpMethod: method,
                httpPath: normalizedPath,
                detail: enclosingFn ? `via ${enclosingFn}()` : "fetch()",
              });
            }
          }

          // 3b. Property access calls: axios.get(...), app.use(...), router.get(...), pool.query(...), service.foo(...)
          if (ts.isPropertyAccessExpression(astNode.expression)) {
            const objExpr = astNode.expression.expression;
            const propName = astNode.expression.name.text;
            const objName = ts.isIdentifier(objExpr) ? objExpr.text : undefined;

            // axios.<method>(url)
            if (
              objName === "axios" &&
              HTTP_METHODS.has(propName.toLowerCase()) &&
              astNode.arguments.length >= 1
            ) {
              const rawUrl = extractUrlTemplate(astNode.arguments[0]);
              if (rawUrl) {
                const method = propName.toUpperCase();
                const normalizedPath = normalizeUrlPath(rawUrl);
                const callId = `httpcall:${nodeId}:${line}:${method}:${normalizedPath}`;
                ctx.httpCalls.push({
                  id: callId,
                  sourceNodeId: nodeId,
                  sourceFileAbs: file.absPath,
                  sourceFileRel: file.relPath,
                  functionName: enclosingFn,
                  symbolId: enclosingSymId,
                  method,
                  rawUrl,
                  normalizedPath,
                  line,
                });
                node.symbols.push({
                  id: `sym-call:${callId}`,
                  name: `${method} ${normalizedPath}`,
                  kind: "api-call",
                  line,
                  httpMethod: method,
                  httpPath: normalizedPath,
                  detail: enclosingFn ? `via ${enclosingFn}()` : "axios",
                });
              }
            }

            // Express mount: app.use("/prefix", someRouter)
            if (
              propName === "use" &&
              astNode.arguments.length >= 2 &&
              (ts.isStringLiteral(astNode.arguments[0]) ||
                ts.isNoSubstitutionTemplateLiteral(astNode.arguments[0]))
            ) {
              const prefix = normalizeUrlPath(astNode.arguments[0].text);
              const targetArg = astNode.arguments[astNode.arguments.length - 1];
              if (ts.isIdentifier(targetArg)) {
                const binding = importMap.get(targetArg.text);
                ctx.expressMounts.push({
                  appNodeId: nodeId,
                  prefix,
                  targetNodeId: binding?.targetNodeId,
                  targetVarName: targetArg.text,
                  line,
                });
                if (binding?.targetNodeId) {
                  ctx.addEdge({
                    id: `edge:mount:${nodeId}->${binding.targetNodeId}:${prefix}`,
                    source: nodeId,
                    target: binding.targetNodeId,
                    kind: "route-mount",
                    label: prefix,
                    detail: `app.use("${prefix}", ${targetArg.text})`,
                    line,
                  });
                }
              }
            }

            // Express route: router.get("/path", handler) or app.get("/status", handler)
            if (
              HTTP_METHODS.has(propName.toLowerCase()) &&
              objName &&
              objName !== "axios" &&
              objName !== "params" &&
              objName !== "searchParams" &&
              objName !== "headers" &&
              objName !== "map" &&
              astNode.arguments.length >= 2 &&
              (ts.isStringLiteral(astNode.arguments[0]) ||
                ts.isNoSubstitutionTemplateLiteral(astNode.arguments[0]))
            ) {
              const firstArgText = astNode.arguments[0].text;
              if (firstArgText.startsWith("/")) {
                const method = propName.toUpperCase();
                const localPath = normalizeUrlPath(firstArgText);
                const handlerArg =
                  astNode.arguments[astNode.arguments.length - 1];

                let handlerName: string | undefined;
                let handlerTargetNodeId: string | undefined;

                if (
                  ts.isPropertyAccessExpression(handlerArg) &&
                  ts.isIdentifier(handlerArg.expression)
                ) {
                  const hObj = handlerArg.expression.text;
                  const hProp = handlerArg.name.text;
                  handlerName = hProp;
                  const b = importMap.get(hObj);
                  handlerTargetNodeId = b?.targetNodeId;
                } else if (ts.isIdentifier(handlerArg)) {
                  handlerName = handlerArg.text;
                  const b = importMap.get(handlerArg.text);
                  handlerTargetNodeId = b?.targetNodeId;
                }

                const routeId = `route:${nodeId}:${method}:${localPath}:${line}`;
                const symId = symbolNodeId(
                  nodeId,
                  `route:${method}:${localPath}`
                );
                const isMountedOnApp =
                  objName === "app" || role === "app" || role === "server";

                ctx.expressRoutes.push({
                  id: routeId,
                  nodeId,
                  fileAbs: file.absPath,
                  fileRel: file.relPath,
                  method,
                  localPath,
                  fullPath: localPath, // resolved later by proxyPlugin
                  handlerName,
                  handlerTargetNodeId,
                  symbolId: symId,
                  line,
                  isMountedOnApp,
                });

                registerSymbol(
                  {
                    id: symId,
                    name: `${method} ${localPath}`,
                    kind: "route",
                    exported: true,
                    line,
                    httpMethod: method,
                    httpPath: localPath,
                    detail: handlerName ? `→ ${handlerName}` : "Express Route",
                  },
                  true
                );

                // Wire route satellite directly to controller handler symbol
                if (handlerTargetNodeId && handlerName) {
                  pendingSymbolCalls.push({
                    sourceFileId: nodeId,
                    sourceFuncName: `route:${method}:${localPath}`,
                    calleeObj: undefined,
                    calleeName: `${handlerTargetNodeId}::${handlerName}`,
                    line,
                  });
                }
              }
            }

            // SQL query: pool.query("SELECT ..."), client.query(...), db.execute(...)
            if (
              (propName === "query" || propName === "execute") &&
              astNode.arguments.length >= 1
            ) {
              const sqlText = extractUrlTemplate(astNode.arguments[0]);
              if (sqlText) {
                const matches = extractSqlFromString(sqlText);
                for (const m of matches) {
                  ctx.sqlQueries.push({
                    sourceNodeId: nodeId,
                    sourceFileAbs: file.absPath,
                    sourceFileRel: file.relPath,
                    functionName: enclosingFn,
                    symbolId: enclosingSymId,
                    operation: m.operation,
                    tableName: m.tableName,
                    snippet: sqlText.replace(/\s+/g, " ").trim().slice(0, 140),
                    line,
                  });
                  node.symbols.push({
                    id: `sym-sql:${nodeId}:${line}:${m.operation}:${m.tableName}`,
                    name: `${m.operation} ${m.tableName}`,
                    kind: "sql-query",
                    line,
                    sqlOp: m.operation,
                    sqlTable: m.tableName,
                    sqlSnippet: sqlText.replace(/\s+/g, " ").trim().slice(0, 140),
                    detail: enclosingFn ? `in ${enclosingFn}()` : "SQL Query",
                  });
                }
              }
            }

            // Track imported namespace calls like service.getAllCountries() or repository.findAll()
            if (objName && importMap.has(objName)) {
              pendingSymbolCalls.push({
                sourceFileId: nodeId,
                sourceFuncName: enclosingFn,
                calleeObj: objName,
                calleeName: propName,
                line,
              });
            }
          }

          // Track direct imported function calls like getCountries()
          if (ts.isIdentifier(astNode.expression)) {
            const fnName = astNode.expression.text;
            if (importMap.has(fnName)) {
              pendingSymbolCalls.push({
                sourceFileId: nodeId,
                sourceFuncName: enclosingFn,
                calleeName: fnName,
                line,
              });
            }
          }
        }

        // 4. process.env.XYZ or import.meta.env.XYZ
        if (ts.isPropertyAccessExpression(astNode)) {
          const exprText = astNode.expression.getText(sf);
          if (exprText === "process.env" || exprText === "import.meta.env") {
            const envName = astNode.name.text;
            const line = getLineNumber(sf, astNode.getStart(sf));
            if (!node.envVars.includes(envName)) {
              node.envVars.push(envName);
            }
            ctx.usedEnvVars.push({
              name: envName,
              sourceNodeId: nodeId,
              location: {
                filePath: file.absPath,
                relativePath: file.relPath,
                line,
              },
            });
          }
        }

        ts.forEachChild(astNode, visit);
      };

      visit(sf);
    }

    // Second pass: resolve satellite symbol-to-symbol call edges
    for (const call of pendingSymbolCalls) {
      if (call.calleeName.includes("::")) {
        // Pre-resolved route -> controller handler
        const [targetFileId, handlerFn] = call.calleeName.split("::");
        const srcSymId = symbolNodeId(call.sourceFileId, call.sourceFuncName!);
        const tgtSymId = symbolNodeId(targetFileId, `fn:${handlerFn}`);
        if (ctx.nodes.has(srcSymId) && ctx.nodes.has(tgtSymId)) {
          ctx.addEdge({
            id: `edge:sym:${srcSymId}->${tgtSymId}`,
            source: srcSymId,
            target: tgtSymId,
            kind: "symbol-call",
            label: "handles",
            line: call.line,
            isSatelliteEdge: true,
          });
        }
        continue;
      }

      const impMap = fileImports.get(call.sourceFileId);
      if (!impMap) {
        continue;
      }

      const binding = call.calleeObj
        ? impMap.get(call.calleeObj)
        : impMap.get(call.calleeName);
      if (!binding) {
        continue;
      }

      const targetFnName = call.calleeObj
        ? call.calleeName
        : (binding.importedName ?? call.calleeName);
      const tgtSymId = symbolNodeId(binding.targetNodeId, `fn:${targetFnName}`);
      const srcSymId = call.sourceFuncName
        ? symbolNodeId(call.sourceFileId, `fn:${call.sourceFuncName}`)
        : call.sourceFileId;

      if (ctx.nodes.has(tgtSymId) && ctx.nodes.has(srcSymId)) {
        ctx.addEdge({
          id: `edge:sym:${srcSymId}->${tgtSymId}`,
          source: srcSymId,
          target: tgtSymId,
          kind: "symbol-call",
          line: call.line,
          isSatelliteEdge: true,
        });
      }
    }
  }
}

function detectStubFunction(
  fnName: string,
  fnText: string,
  leadingComments: string,
  role: SubRole
): { isStub: boolean; reason?: string } {
  const hasRealCall = /\b(fetch|axios|pool\.query|db\.query|client\.query)\b/.test(
    fnText
  );
  if (hasRealCall) {
    return { isStub: false };
  }

  const fakeMatch = fnText.match(/\b(FAKE|MOCK|DUMMY|STUB)_[A-Z0-9_]+\b/);
  if (fakeMatch) {
    return {
      isStub: true,
      reason: `Returns ${fakeMatch[0]} instead of a real backend/API call`,
    };
  }

  if (
    (role === "api-client" ||
      role === "service" ||
      role === "controller" ||
      role === "repository") &&
    /\bTODO\b/i.test(leadingComments)
  ) {
    return {
      isStub: true,
      reason: `Marked with TODO and no live request/query detected in ${fnName}()`,
    };
  }

  return { isStub: false };
}
