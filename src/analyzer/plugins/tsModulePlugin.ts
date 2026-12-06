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
import { extractScriptFromFile } from "../sfcExtractor";
import type { AnalyzerContext, AnalyzerPlugin, ScannedFile } from "../types";

const CODE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".vue",
  ".svelte",
  ".astro",
]);
const NEXT_HTTP_EXPORTS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);
const NEST_HTTP_DECORATORS = new Set([
  "Get",
  "Post",
  "Put",
  "Patch",
  "Delete",
  "Head",
  "Options",
]);
const PRISMA_OP_MAP: Record<string, string> = {
  findMany: "SELECT",
  findUnique: "SELECT",
  findUniqueOrThrow: "SELECT",
  findFirst: "SELECT",
  findFirstOrThrow: "SELECT",
  count: "SELECT",
  aggregate: "SELECT",
  groupBy: "SELECT",
  create: "INSERT",
  createMany: "INSERT",
  createManyAndReturn: "INSERT",
  update: "UPDATE",
  updateMany: "UPDATE",
  upsert: "UPSERT",
  delete: "DELETE",
  deleteMany: "DELETE",
};
const SUPABASE_OP_MAP: Record<string, string> = {
  select: "SELECT",
  insert: "INSERT",
  update: "UPDATE",
  upsert: "UPSERT",
  delete: "DELETE",
};
const MONGOOSE_OP_MAP: Record<string, string> = {
  find: "SELECT",
  findOne: "SELECT",
  findById: "SELECT",
  countDocuments: "SELECT",
  create: "INSERT",
  insertMany: "INSERT",
  updateOne: "UPDATE",
  updateMany: "UPDATE",
  findByIdAndUpdate: "UPDATE",
  findOneAndUpdate: "UPDATE",
  deleteOne: "DELETE",
  deleteMany: "DELETE",
  findByIdAndDelete: "DELETE",
};

function inferNextJsRoutePath(relPath: string): string | null {
  const normalized = relPath.replace(/\\/g, "/");
  const m = normalized.match(
    /(?:^|\/)(?:src\/)?app(\/api(?:\/.*)?)\/route\.(?:ts|js|mjs|cjs)$/i
  );
  if (!m) return null;
  const segments = m[1]
    .split("/")
    .filter(Boolean)
    .filter((seg) => !(seg.startsWith("(") && seg.endsWith(")")))
    .map((seg) => {
      const dyn = seg.match(/^\[(?:\[\.{3}|\.{3})?([^\]]+?)\]\]?$/);
      return dyn ? `:${dyn[1]}` : seg;
    });
  return "/" + segments.join("/");
}

function getDecoratorArg(
  node: ts.Node,
  names: Set<string>
): { name: string; arg: string } | null {
  if (!ts.canHaveDecorators(node)) return null;
  const decorators = ts.getDecorators(node);
  if (!decorators) return null;
  for (const dec of decorators) {
    if (
      ts.isCallExpression(dec.expression) &&
      ts.isIdentifier(dec.expression.expression) &&
      names.has(dec.expression.expression.text)
    ) {
      const a0 = dec.expression.arguments[0];
      const arg =
        a0 &&
        (ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0))
          ? a0.text
          : "";
      return { name: dec.expression.expression.text, arg };
    }
  }
  return null;
}

function joinUrlSegments(a: string, b: string): string {
  const pa = a === "/" ? "" : a.replace(/\/+$/, "");
  const pb = b === "/" ? "" : b.startsWith("/") ? b : `/${b}`;
  return `${pa}${pb}` || "/";
}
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
      `${rawTarget}.vue`,
      `${rawTarget}.svelte`,
      `${rawTarget}.astro`,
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

      const extracted = extractScriptFromFile(sourceText, file.ext);

      const sf = ts.createSourceFile(
        file.absPath,
        extracted.code,
        ts.ScriptTarget.Latest,
        true,
        extracted.scriptKind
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
          lines: sourceText.split("\n").length,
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

          // 3a. fetch / $fetch / ofetch(url, options?)
          if (
            ts.isIdentifier(astNode.expression) &&
            (astNode.expression.text === "fetch" ||
              astNode.expression.text === "$fetch" ||
              astNode.expression.text === "ofetch") &&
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
                detail: enclosingFn ? `via ${enclosingFn}()` : `${astNode.expression.text}()`,
              });
            }
          }

          // 3b. Property access calls: axios/ky/this.http.get(...), app.use/route(...), fastify.register(...), router/fastify/hono.get(...), SQL/ORM queries, symbol calls
          if (ts.isPropertyAccessExpression(astNode.expression)) {
            const objExpr = astNode.expression.expression;
            const propName = astNode.expression.name.text;
            const objName = ts.isIdentifier(objExpr)
              ? objExpr.text
              : ts.isPropertyAccessExpression(objExpr) &&
                  objExpr.expression.kind === ts.SyntaxKind.ThisKeyword
                ? objExpr.name.text
                : undefined;

            // axios / ky / Angular this.http / httpClient / apiClient.<method>(url)
            if (
              objName &&
              /^(?:axios|ky|http|httpClient|apiClient)$/i.test(objName) &&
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
                  detail: enclosingFn ? `via ${enclosingFn}()` : objName,
                });
              }
            }

            // Express app.use("/prefix", router) & Hono app.route("/prefix", subApp)
            if (
              (propName === "use" || propName === "route") &&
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
                    detail: `${objName ?? "app"}.${propName}("${prefix}", ${targetArg.text})`,
                    line,
                  });
                }
              }
            }

            // Fastify: fastify.register(routesPlugin, { prefix: "/prefix" })
            if (
              propName === "register" &&
              astNode.arguments.length >= 2 &&
              ts.isIdentifier(astNode.arguments[0]) &&
              ts.isObjectLiteralExpression(astNode.arguments[1])
            ) {
              const targetArg = astNode.arguments[0];
              const binding = importMap.get(targetArg.text);
              for (const prop of astNode.arguments[1].properties) {
                if (
                  ts.isPropertyAssignment(prop) &&
                  ts.isIdentifier(prop.name) &&
                  prop.name.text === "prefix" &&
                  (ts.isStringLiteral(prop.initializer) ||
                    ts.isNoSubstitutionTemplateLiteral(prop.initializer))
                ) {
                  const prefix = normalizeUrlPath(prop.initializer.text);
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
                      detail: `fastify.register(${targetArg.text}, { prefix: "${prefix}" })`,
                      line,
                    });
                  }
                }
              }
            }

            // Express / Fastify / Hono / Koa route: router.get("/path", handler)
            if (
              HTTP_METHODS.has(propName.toLowerCase()) &&
              objName &&
              !/^(?:axios|ky|http|httpClient|apiClient|params|searchParams|headers|map)$/i.test(
                objName
              ) &&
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
                  objName === "app" ||
                  objName === "fastify" ||
                  objName === "server" ||
                  objName === "hono" ||
                  role === "app" ||
                  role === "server";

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
                    detail: handlerName ? `→ ${handlerName}` : "HTTP Route",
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

            // SQL query: pool.query("SELECT ..."), client.query(...), db.execute(...), prisma.$queryRaw(...)
            const recordDbQuery = (op: string, tableName: string, snippet: string) => {
              const tbl = tableName.toLowerCase();
              ctx.sqlQueries.push({
                sourceNodeId: nodeId,
                sourceFileAbs: file.absPath,
                sourceFileRel: file.relPath,
                functionName: enclosingFn,
                symbolId: enclosingSymId,
                operation: op,
                tableName: tbl,
                snippet: snippet.replace(/\s+/g, " ").trim().slice(0, 140),
                line,
              });
              node.symbols.push({
                id: `sym-sql:${nodeId}:${line}:${op}:${tbl}`,
                name: `${op} ${tbl}`,
                kind: "sql-query",
                line,
                sqlOp: op,
                sqlTable: tbl,
                sqlSnippet: snippet.replace(/\s+/g, " ").trim().slice(0, 140),
                detail: enclosingFn ? `in ${enclosingFn}()` : "DB Query",
              });
            };

            if (
              (propName === "query" ||
                propName === "execute" ||
                propName === "$queryRaw" ||
                propName === "$executeRaw") &&
              astNode.arguments.length >= 1
            ) {
              const sqlText = extractUrlTemplate(astNode.arguments[0]);
              if (sqlText) {
                const matches = extractSqlFromString(sqlText);
                for (const m of matches) {
                  recordDbQuery(m.operation, m.tableName, sqlText);
                }
              }
            }

            // Prisma: prisma.<model>.findMany/create/update/delete(...)
            if (
              propName in PRISMA_OP_MAP &&
              ts.isPropertyAccessExpression(objExpr)
            ) {
              const modelName = objExpr.name.text;
              const rootText = objExpr.expression.getText(sf);
              if (/(?:^|\.)(?:prisma|tx|prismaClient)$/i.test(rootText)) {
                recordDbQuery(
                  PRISMA_OP_MAP[propName],
                  modelName,
                  astNode.getText(sf)
                );
              }
            }

            // Supabase: supabase.from("table").select/insert/update/upsert/delete(...)
            if (propName in SUPABASE_OP_MAP) {
              const chainText = objExpr.getText(sf);
              const fromMatch = chainText.match(
                /\b(?:supabase|supabaseClient|sb)\s*\.\s*from\s*\(\s*["'`]([a-zA-Z0-9_]+)["'`]\s*\)/i
              );
              if (fromMatch) {
                recordDbQuery(
                  SUPABASE_OP_MAP[propName],
                  fromMatch[1],
                  astNode.getText(sf)
                );
              }
            }

            // Drizzle ORM: db.select().from(tbl) | db.insert/update/delete(tbl)
            if (propName === "from" && astNode.arguments[0]) {
              const chainText = objExpr.getText(sf);
              if (/\bdb\s*\.\s*select\b/i.test(chainText)) {
                const tbl =
                  astNode.arguments[0]
                    .getText(sf)
                    .replace(/['"`]/g, "")
                    .split(".")
                    .pop() ?? "";
                if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tbl)) {
                  recordDbQuery("SELECT", tbl, astNode.getText(sf));
                }
              }
            }
            if (
              (propName === "insert" ||
                propName === "update" ||
                propName === "delete") &&
              astNode.arguments[0] &&
              objName &&
              /^(?:db|drizzle|tx)$/i.test(objName)
            ) {
              const tbl =
                astNode.arguments[0]
                  .getText(sf)
                  .replace(/['"`]/g, "")
                  .split(".")
                  .pop() ?? "";
              if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tbl)) {
                recordDbQuery(propName.toUpperCase(), tbl, astNode.getText(sf));
              }
            }

            // Mongoose / TypeORM: UserModel.find(...) / userRepo.findOne(...)
            if (
              propName in MONGOOSE_OP_MAP &&
              objName &&
              (/Model$/.test(objName) || /Repo(?:sitory)?$/i.test(objName))
            ) {
              const tbl = objName.replace(/(?:Model|Repository|Repo)$/i, "");
              if (tbl) {
                recordDbQuery(
                  MONGOOSE_OP_MAP[propName],
                  tbl,
                  astNode.getText(sf)
                );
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

      // 5. Next.js App Router: app/api/**/route.ts exporting GET/POST/PUT/PATCH/DELETE
      const nextRoutePath = inferNextJsRoutePath(file.relPath);
      if (nextRoutePath) {
        for (const sym of [...node.symbols]) {
          if (sym.exported && NEXT_HTTP_EXPORTS.has(sym.name)) {
            const method = sym.name;
            const routeId = `route:${nodeId}:${method}:${nextRoutePath}:${sym.line}`;
            const symId = symbolNodeId(nodeId, `route:${method}:${nextRoutePath}`);
            ctx.expressRoutes.push({
              id: routeId,
              nodeId,
              fileAbs: file.absPath,
              fileRel: file.relPath,
              method,
              localPath: nextRoutePath,
              fullPath: nextRoutePath,
              handlerName: sym.name,
              handlerTargetNodeId: nodeId,
              symbolId: symId,
              line: sym.line,
              isMountedOnApp: true,
            });
            registerSymbol(
              {
                id: symId,
                name: `${method} ${nextRoutePath}`,
                kind: "route",
                exported: true,
                line: sym.line,
                httpMethod: method,
                httpPath: nextRoutePath,
                detail: "Next.js Route Handler",
              },
              true
            );
          }
        }
      }

      // 6. NestJS Decorators (@Controller + @Get/@Post/...) & Constructor DI
      for (const stmt of sf.statements) {
        if (!ts.isClassDeclaration(stmt)) continue;

        // Constructor DI mapping: constructor(private readonly svc: MyService)
        for (const member of stmt.members) {
          if (!ts.isConstructorDeclaration(member)) continue;
          for (const param of member.parameters) {
            if (
              ts.isIdentifier(param.name) &&
              param.type &&
              ts.isTypeReferenceNode(param.type) &&
              ts.isIdentifier(param.type.typeName)
            ) {
              const typeBinding = importMap.get(param.type.typeName.text);
              if (typeBinding) {
                importMap.set(param.name.text, {
                  targetNodeId: typeBinding.targetNodeId,
                  isNamespace: true,
                });
              }
            }
          }
        }

        const ctrlDec = getDecoratorArg(stmt, new Set(["Controller"]));
        if (!ctrlDec) continue;
        const ctrlPrefix = ctrlDec.arg ? joinUrlSegments("", ctrlDec.arg) : "";

        for (const member of stmt.members) {
          if (!ts.isMethodDeclaration(member) || !member.name) continue;
          const httpDec = getDecoratorArg(member, NEST_HTTP_DECORATORS);
          if (!httpDec) continue;
          const method = httpDec.name.toUpperCase();
          const localPath = httpDec.arg ? joinUrlSegments("", httpDec.arg) : "/";
          const fullPath = joinUrlSegments(ctrlPrefix, localPath);
          const line = getLineNumber(sf, member.getStart(sf));
          const mName = member.name.getText(sf);
          const routeId = `route:${nodeId}:${method}:${fullPath}:${line}`;
          const symId = symbolNodeId(nodeId, `route:${method}:${fullPath}`);
          ctx.expressRoutes.push({
            id: routeId,
            nodeId,
            fileAbs: file.absPath,
            fileRel: file.relPath,
            method,
            localPath: fullPath,
            fullPath,
            handlerName: mName,
            handlerTargetNodeId: nodeId,
            symbolId: symId,
            line,
            isMountedOnApp: true,
          });
          registerSymbol(
            {
              id: symId,
              name: `${method} ${fullPath}`,
              kind: "route",
              exported: true,
              line,
              httpMethod: method,
              httpPath: fullPath,
              detail: `NestJS → ${mName}()`,
            },
            true
          );
        }
      }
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
