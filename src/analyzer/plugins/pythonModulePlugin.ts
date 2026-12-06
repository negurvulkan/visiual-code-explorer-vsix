import * as fs from "node:fs";
import * as path from "node:path";
import type {
  GraphNode,
  SubRole,
  SymbolInfo,
} from "../../shared/graphTypes";
import { toPosixPath } from "../fileScanner";
import { parsePythonModule, type PyStmt } from "../pythonParser";
import type { AnalyzerContext, AnalyzerPlugin, ScannedFile } from "../types";
import { dbTableNodeId } from "./sqlSchemaPlugin";
import {
  externalPkgNodeId,
  fileNodeId,
  symbolNodeId,
} from "./tsModulePlugin";

const PYTHON_STDLIB = new Set([
  "os",
  "sys",
  "re",
  "json",
  "math",
  "time",
  "datetime",
  "typing",
  "pathlib",
  "logging",
  "asyncio",
  "collections",
  "functools",
  "itertools",
  "dataclasses",
  "enum",
  "uuid",
  "abc",
  "io",
  "copy",
  "hashlib",
  "secrets",
  "random",
  "urllib",
  "http",
  "unittest",
  "contextlib",
  "__future__",
]);

const DJANGO_OP_MAP: Record<string, string> = {
  all: "SELECT",
  filter: "SELECT",
  get: "SELECT",
  first: "SELECT",
  count: "SELECT",
  exists: "SELECT",
  create: "INSERT",
  bulk_create: "INSERT",
  update: "UPDATE",
  update_or_create: "UPSERT",
  delete: "DELETE",
};

function normalizePyRoute(raw: string): string {
  let p = raw.trim();
  p = p.replace(/\{([A-Za-z_][A-Za-z0-9_]*)(?::[^}]+)?\}/g, ":$1");
  p = p.replace(/<(?:[A-Za-z_][A-Za-z0-9_]*:)?([A-Za-z_][A-Za-z0-9_]*)>/g, ":$1");
  if (!p.startsWith("/")) p = "/" + p;
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

function joinPaths(a: string, b: string): string {
  const pa = a === "/" ? "" : a.replace(/\/+$/, "");
  const pb = b === "/" ? "" : b.startsWith("/") ? b : `/${b}`;
  return `${pa}${pb}` || "/";
}

function inferPythonRole(file: ScannedFile, source: string): SubRole {
  const base = path.basename(file.relPath, ".py").toLowerCase();
  const lower = file.relPath.toLowerCase();

  if (base === "main" || base === "wsgi" || base === "asgi" || /\buvicorn\.run\b/.test(source)) {
    return "server";
  }
  if (/\b(?:FastAPI|Flask)\s*\(/.test(source)) {
    return "app";
  }
  if (
    base.includes("router") ||
    base.includes("routes") ||
    base === "urls" ||
    lower.includes("/routers/") ||
    /\b(?:APIRouter|Blueprint)\s*\(/.test(source)
  ) {
    return "router";
  }
  if (base.includes("view") || base.includes("controller")) return "controller";
  if (base.includes("service") || lower.includes("/services/")) return "service";
  if (base.includes("repo") || lower.includes("/repositories/")) return "repository";
  if (base.includes("model") || base.includes("schema")) return "schema";
  if (base.includes("middleware")) return "middleware";
  if (base.includes("config") || base.includes("settings")) return "config";
  if (base.includes("util") || base.includes("helper") || base === "db" || base === "database") {
    return "util";
  }
  return "other";
}

function resolvePyImport(
  fromAbs: string,
  modulePath: string,
  importedName: string,
  pyFiles: ScannedFile[]
): { targetFile: ScannedFile; resolvedSymbol: string } | null {
  const pyByAbs = new Map(pyFiles.map((f) => [f.absPath, f]));

  if (modulePath.startsWith(".")) {
    let dots = 0;
    while (dots < modulePath.length && modulePath[dots] === ".") dots++;
    let baseDir = path.dirname(fromAbs);
    for (let i = 1; i < dots; i++) baseDir = path.dirname(baseDir);
    const rest = modulePath.slice(dots).replace(/\./g, path.sep);
    const baseTarget = rest ? path.join(baseDir, rest) : baseDir;

    if (importedName !== "*") {
      const subMod = pyByAbs.get(path.join(baseTarget, `${importedName}.py`));
      if (subMod) return { targetFile: subMod, resolvedSymbol: "*" };
      const subPkg = pyByAbs.get(path.join(baseTarget, importedName, "__init__.py"));
      if (subPkg) return { targetFile: subPkg, resolvedSymbol: "*" };
    }
    const direct = pyByAbs.get(`${baseTarget}.py`);
    if (direct) return { targetFile: direct, resolvedSymbol: importedName };
    const init = pyByAbs.get(path.join(baseTarget, "__init__.py"));
    if (init) return { targetFile: init, resolvedSymbol: importedName };
    return null;
  }

  const modSlashes = modulePath.replace(/\./g, "/");
  if (importedName !== "*") {
    const withSym = `${modSlashes}/${importedName}`;
    const subHit = pyFiles.find(
      (f) =>
        f.relPath.endsWith(`/${withSym}.py`) ||
        f.relPath === `${withSym}.py` ||
        f.relPath.endsWith(`/${withSym}/__init__.py`) ||
        f.relPath === `${withSym}/__init__.py`
    );
    if (subHit) return { targetFile: subHit, resolvedSymbol: "*" };
  }
  const hit = pyFiles.find(
    (f) =>
      f.relPath.endsWith(`/${modSlashes}.py`) ||
      f.relPath === `${modSlashes}.py` ||
      f.relPath.endsWith(`/${modSlashes}/__init__.py`) ||
      f.relPath === `${modSlashes}/__init__.py`
  );
  return hit ? { targetFile: hit, resolvedSymbol: importedName } : null;
}

export class PythonModulePlugin implements AnalyzerPlugin {
  readonly name = "python-module-analyzer";

  run(ctx: AnalyzerContext): void {
    const pyFiles = ctx.files.filter((f) => f.ext === ".py");
    if (pyFiles.length === 0) return;

    for (const file of pyFiles) {
      let sourceText = "";
      try {
        sourceText = fs.readFileSync(file.absPath, "utf8");
      } catch {
        continue;
      }

      const stmts = parsePythonModule(sourceText);
      const nodeId = fileNodeId(file.relPath);
      const layer = ctx.inferLayer(file.relPath);
      const role = inferPythonRole(file, sourceText);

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
          language: "python",
          lines: sourceText.split("\n").length,
        },
      };
      ctx.addNode(node);

      const importMap = new Map<string, string>(); // localName -> targetNodeId
      const routerPrefixes = new Map<string, string>();
      const createdSymIds = new Set<string>();

      const registerSymbol = (sym: SymbolInfo, createSatellite = true) => {
        node.symbols.push(sym);
        if (!createSatellite || createdSymIds.has(sym.id)) return;
        createdSymIds.add(sym.id);

        ctx.addNode({
          id: sym.id,
          label: sym.name,
          sublabel: sym.detail ?? file.name,
          kind: "symbol",
          layer,
          role: sym.kind === "route" ? "route" : "function",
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

      const addExternalPkg = (pkgName: string, line: number) => {
        const root = pkgName.split(".")[0];
        if (!root || PYTHON_STDLIB.has(root)) return;
        const pkgId = externalPkgNodeId(root);
        if (!node.externalImports.includes(root)) {
          node.externalImports.push(root);
        }
        if (!ctx.nodes.has(pkgId)) {
          ctx.addNode({
            id: pkgId,
            label: root,
            sublabel: "Python package",
            kind: "external-pkg",
            layer: "external",
            role: "package",
            symbols: [],
            externalImports: [],
            envVars: [],
            metadata: { packageName: root, ecosystem: "pypi" },
          });
        }
        ctx.addEdge({
          id: `edge:ext:${nodeId}->${pkgId}`,
          source: nodeId,
          target: pkgId,
          kind: "external-import",
          line,
        });
      };

      const recordDbQuery = (
        op: string,
        tableName: string,
        snippet: string,
        line: number,
        fnName?: string
      ) => {
        const tbl = tableName.toLowerCase();
        const enclosingSymId = fnName ? symbolNodeId(nodeId, `fn:${fnName}`) : undefined;
        ctx.sqlQueries.push({
          sourceNodeId: nodeId,
          sourceFileAbs: file.absPath,
          sourceFileRel: file.relPath,
          functionName: fnName,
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
          detail: fnName ? `in ${fnName}()` : "Python DB Query",
        });
      };

      const inspectBodyStatements = (list: PyStmt[], enclosingFn?: string) => {
        for (const s of list) {
          const text = s.text;

          // Env vars: os.getenv("X") / os.environ.get("X") / os.environ["X"]
          const envRe =
            /\bos\.(?:getenv|environ\.get)\s*\(\s*["']([A-Z0-9_]+)["']|\bos\.environ\[\s*["']([A-Z0-9_]+)["']\s*\]/g;
          let em: RegExpExecArray | null;
          while ((em = envRe.exec(text)) !== null) {
            const envName = em[1] || em[2];
            if (!node.envVars.includes(envName)) node.envVars.push(envName);
            ctx.usedEnvVars.push({
              name: envName,
              sourceNodeId: nodeId,
              location: {
                filePath: file.absPath,
                relativePath: file.relPath,
                line: s.line,
              },
            });
          }

          // Python HTTP calls: requests.get / httpx.post
          const httpM = text.match(
            /\b(?:requests|httpx|client|http_client|session)\.(get|post|put|patch|delete|head|options)\s*\(\s*[fFrRuUbB]?["'`]([^"'`]+)["'`]/i
          );
          if (httpM) {
            const method = httpM[1].toUpperCase();
            const rawUrl = httpM[2];
            const normalizedPath = normalizePyRoute(
              rawUrl.replace(/^https?:\/\/[^/]+/i, "").split("?")[0]
            );
            const callId = `httpcall:${nodeId}:${s.line}:${method}:${normalizedPath}`;
            ctx.httpCalls.push({
              id: callId,
              sourceNodeId: nodeId,
              sourceFileAbs: file.absPath,
              sourceFileRel: file.relPath,
              functionName: enclosingFn,
              symbolId: enclosingFn ? symbolNodeId(nodeId, `fn:${enclosingFn}`) : undefined,
              method,
              rawUrl,
              normalizedPath,
              line: s.line,
            });
          }

          // Raw SQL queries
          const sqlPatterns: Array<[RegExp, string]> = [
            [/\bSELECT\b[\s\S]*?\bFROM\s+["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?/i, "SELECT"],
            [/\bINSERT\s+INTO\s+["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?/i, "INSERT"],
            [/\bUPDATE\s+["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?/i, "UPDATE"],
            [/\bDELETE\s+FROM\s+["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?/i, "DELETE"],
          ];
          let foundDb = false;
          for (const [re, op] of sqlPatterns) {
            const m = text.match(re);
            if (m) {
              recordDbQuery(op, m[1], text, s.line, enclosingFn);
              foundDb = true;
              break;
            }
          }

          // SQLAlchemy / SQLModel queries
          if (!foundDb) {
            const sqlaM = text.match(/\b(?:select|query)\s*\(\s*([A-Z][A-Za-z0-9_]*)\b/);
            if (sqlaM) {
              recordDbQuery("SELECT", sqlaM[1], text, s.line, enclosingFn);
              foundDb = true;
            }
          }
          if (!foundDb) {
            const sessM = text.match(
              /\b(?:db|session|sess)\.(get|add|delete|merge)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)/
            );
            if (sessM) {
              const op =
                sessM[1] === "get"
                  ? "SELECT"
                  : sessM[1] === "add"
                    ? "INSERT"
                    : sessM[1] === "merge"
                      ? "UPDATE"
                      : "DELETE";
              recordDbQuery(op, sessM[2], text, s.line, enclosingFn);
              foundDb = true;
            }
          }

          // Django ORM queries
          if (!foundDb) {
            const djM = text.match(/\b([A-Z][A-Za-z0-9_]*)\.objects\.([a-z_]+)\s*\(/);
            if (djM && djM[2] in DJANGO_OP_MAP) {
              recordDbQuery(DJANGO_OP_MAP[djM[2]], djM[1], text, s.line, enclosingFn);
            }
          }

          if (s.body.length > 0) {
            inspectBodyStatements(s.body, enclosingFn);
          }
        }
      };

      // Pass 1: imports
      for (const s of stmts) {
        if (s.kind !== "import") continue;
        const fromM = s.text.match(
          /^from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z0-9_.]+)\s+import\s+\(?([\s\S]+?)\)?$/
        );
        if (fromM) {
          const mod = fromM[1].trim();
          const items = fromM[2].split(",").map((x) => x.trim()).filter(Boolean);
          let resolvedAnyInternal = false;
          for (const item of items) {
            if (item === "*") continue;
            const asM = item.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/);
            const importedName = asM ? asM[1] : item;
            const localName = asM ? asM[2] : item;
            const hit = resolvePyImport(file.absPath, mod, importedName, pyFiles);
            if (hit) {
              resolvedAnyInternal = true;
              const targetId = fileNodeId(hit.targetFile.relPath);
              importMap.set(localName, targetId);
              ctx.addEdge({
                id: `edge:import:${nodeId}->${targetId}`,
                source: nodeId,
                target: targetId,
                kind: "import",
                line: s.line,
              });
            }
          }
          if (!resolvedAnyInternal && !mod.startsWith(".")) {
            addExternalPkg(mod, s.line);
          }
          continue;
        }

        const impM = s.text.match(/^import\s+([\s\S]+)$/);
        if (impM) {
          const items = impM[1].split(",").map((x) => x.trim()).filter(Boolean);
          for (const item of items) {
            const asM = item.match(/^([A-Za-z0-9_.]+)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/);
            const mod = asM ? asM[1] : item;
            const localName = asM ? asM[2] : mod.split(".").pop() ?? mod;
            const hit = resolvePyImport(file.absPath, mod, "*", pyFiles);
            if (hit) {
              const targetId = fileNodeId(hit.targetFile.relPath);
              importMap.set(localName, targetId);
              ctx.addEdge({
                id: `edge:import:${nodeId}->${targetId}`,
                source: nodeId,
                target: targetId,
                kind: "import",
                line: s.line,
              });
            } else {
              addExternalPkg(mod, s.line);
            }
          }
        }
      }

      // Pass 2: classes (including SQLAlchemy/SQLModel/Django models), functions, routes, mounts
      for (const s of stmts) {
        if (s.kind === "stmt") {
          const apiRouterM = s.text.match(
            /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*APIRouter\s*\([\s\S]*?prefix\s*=\s*["']([^"']+)["']/
          );
          if (apiRouterM) routerPrefixes.set(apiRouterM[1], normalizePyRoute(apiRouterM[2]));

          const bpM = s.text.match(
            /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*Blueprint\s*\([\s\S]*?url_prefix\s*=\s*["']([^"']+)["']/
          );
          if (bpM) routerPrefixes.set(bpM[1], normalizePyRoute(bpM[2]));

          // Mounts: app.include_router / app.register_blueprint / Django include()
          const incM = s.text.match(
            /\.(?:include_router|register_blueprint)\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*)(?:[\s\S]*?(?:prefix|url_prefix)\s*=\s*["']([^"']+)["'])?/
          );
          if (incM) {
            const targetVar = incM[1].split(".")[0];
            const prefix = incM[2] ? normalizePyRoute(incM[2]) : "/";
            const targetNodeId = importMap.get(targetVar);
            ctx.expressMounts.push({
              appNodeId: nodeId,
              prefix,
              targetNodeId,
              targetVarName: targetVar,
              line: s.line,
            });
            if (targetNodeId) {
              ctx.addEdge({
                id: `edge:mount:${nodeId}->${targetNodeId}:${prefix}`,
                source: nodeId,
                target: targetNodeId,
                kind: "route-mount",
                label: prefix,
                line: s.line,
              });
            }
          }

          if (s.text.includes("urlpatterns") || /\bpath\s*\(/.test(s.text)) {
            const djIncRe = /path\s*\(\s*["']([^"']*)["']\s*,\s*include\s*\(\s*["']([^"']+)["']\s*\)/g;
            let dm: RegExpExecArray | null;
            while ((dm = djIncRe.exec(s.text)) !== null) {
              const hit = resolvePyImport(file.absPath, dm[2], "*", pyFiles);
              if (hit) {
                const targetNodeId = fileNodeId(hit.targetFile.relPath);
                const prefix = dm[1] ? normalizePyRoute(dm[1]) : "/";
                ctx.expressMounts.push({
                  appNodeId: nodeId,
                  prefix,
                  targetNodeId,
                  targetVarName: dm[2],
                  line: s.line,
                });
                ctx.addEdge({
                  id: `edge:mount:${nodeId}->${targetNodeId}:${prefix}`,
                  source: nodeId,
                  target: targetNodeId,
                  kind: "route-mount",
                  label: prefix,
                  line: s.line,
                });
              }
            }

            const pathRe = /path\s*\(\s*["']([^"']*)["']\s*,\s*([A-Za-z_][A-Za-z0-9_.]*)/g;
            let pm: RegExpExecArray | null;
            while ((pm = pathRe.exec(s.text)) !== null) {
              if (pm[2] === "include") continue;
              const localPath = normalizePyRoute(pm[1] || "/");
              const routeId = `route:${nodeId}:GET:${localPath}:${s.line}`;
              const symId = symbolNodeId(nodeId, `route:GET:${localPath}`);
              ctx.expressRoutes.push({
                id: routeId,
                nodeId,
                fileAbs: file.absPath,
                fileRel: file.relPath,
                method: "GET",
                localPath,
                fullPath: localPath,
                handlerName: pm[2],
                symbolId: symId,
                line: s.line,
                isMountedOnApp: false,
              });
              registerSymbol(
                {
                  id: symId,
                  name: `GET ${localPath}`,
                  kind: "route",
                  exported: true,
                  line: s.line,
                  httpMethod: "GET",
                  httpPath: localPath,
                  detail: `Django → ${pm[2]}`,
                },
                true
              );
            }
          }

          inspectBodyStatements([s]);
          continue;
        }

        if (s.kind === "class" && s.name) {
          const bases = s.headerExpr ?? "";
          const isOrmModel =
            /\b(?:Base|DeclarativeBase|SQLModel|models\.Model|db\.Model)\b/.test(bases) ||
            s.body.some((b) => /^__tablename__\s*=/.test(b.text));

          if (isOrmModel) {
            const tblStmt = s.body.find((b) => /^__tablename__\s*=/.test(b.text));
            const tblMatch = tblStmt?.text.match(/["']([^"']+)["']/);
            const tableName = (tblMatch ? tblMatch[1] : s.name).toLowerCase();
            const modelAlias = s.name.toLowerCase();
            const tblNodeId = dbTableNodeId(tableName);

            const columns: { name: string; type: string; line: number }[] = [];
            for (const b of s.body) {
              if (b.kind !== "stmt" || b.text.startsWith("__")) continue;
              const colM = b.text.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*(?::\s*([^=]+))?(?:=\s*(.+))?/);
              if (colM) {
                columns.push({
                  name: colM[1],
                  type: (colM[2] ?? colM[3] ?? "Field").trim().slice(0, 28),
                  line: b.line,
                });
              }
            }

            const location = {
              filePath: file.absPath,
              relativePath: file.relPath,
              line: s.line,
            };
            const tableMeta = { tableName, nodeId: tblNodeId, columns, location };
            ctx.dbTables.set(tableName, tableMeta);
            if (modelAlias !== tableName) ctx.dbTables.set(modelAlias, tableMeta);

            ctx.addNode({
              id: tblNodeId,
              label: tableName,
              sublabel: `Python Model (${columns.length} fields)`,
              kind: "db-table",
              layer: "database",
              role: "table",
              location,
              symbols: columns.map((c) => ({
                id: `sym:${tblNodeId}::col:${c.name}`,
                name: `${c.name}: ${c.type}`,
                kind: "column",
                line: c.line,
                detail: "ORM Field",
              })),
              externalImports: [],
              envVars: [],
              metadata: {
                schemaFile: file.relPath,
                columnCount: columns.length,
              },
            });
          }

          for (const m of s.body) {
            if (m.kind === "def" && m.name) {
              const fnName = `${s.name}.${m.name}`;
              registerSymbol(
                {
                  id: symbolNodeId(nodeId, `fn:${fnName}`),
                  name: fnName,
                  kind: "function",
                  exported: !m.name.startsWith("_"),
                  line: m.line,
                  detail: "Python Method",
                },
                !m.name.startsWith("_")
              );
              inspectBodyStatements(m.body, fnName);
            }
          }
          continue;
        }

        if (s.kind === "def" && s.name) {
          const fnName = s.name;
          const isStub =
            s.body.length === 0 ||
            (s.body.length === 1 && s.body[0].kind === "pass") ||
            /\bNotImplementedError\b|\b(?:FAKE|MOCK|DUMMY)_/.test(s.raw);

          const symId = symbolNodeId(nodeId, `fn:${fnName}`);
          registerSymbol(
            {
              id: symId,
              name: fnName,
              kind: "function",
              exported: !fnName.startsWith("_"),
              line: s.line,
              isStub,
              stubReason: isStub ? "Python stub / pass / NotImplementedError" : undefined,
              detail: s.isAsync ? "async def" : "def",
            },
            !fnName.startsWith("_")
          );

          if (isStub) {
            ctx.stubs.push({
              nodeId,
              symbolId: symId,
              functionName: fnName,
              reason: "Python stub / pass / NotImplementedError",
              location: {
                filePath: file.absPath,
                relativePath: file.relPath,
                line: s.line,
              },
            });
          }

          // Extract FastAPI / Flask decorator routes
          for (const dec of s.decorators) {
            const methodM = dec.text.match(
              /^@([A-Za-z_][A-Za-z0-9_]*)\.(get|post|put|patch|delete|head|options)\s*\(\s*["']([^"']*)["']/i
            );
            const routeEntries: Array<{ routerVar: string; method: string; path: string }> = [];
            if (methodM) {
              routeEntries.push({
                routerVar: methodM[1],
                method: methodM[2].toUpperCase(),
                path: normalizePyRoute(methodM[3] || "/"),
              });
            } else {
              const flM = dec.text.match(
                /^@([A-Za-z_][A-Za-z0-9_]*)\.route\s*\(\s*["']([^"']+)["']([\s\S]*)\)/
              );
              if (flM) {
                const methodsM = (flM[3] ?? "").match(/methods\s*=\s*\[([^\]]+)\]/);
                const methods = methodsM
                  ? methodsM[1]
                      .split(",")
                      .map((x) => x.replace(/['"\s]/g, "").toUpperCase())
                      .filter(Boolean)
                  : ["GET"];
                for (const m of methods) {
                  routeEntries.push({
                    routerVar: flM[1],
                    method: m,
                    path: normalizePyRoute(flM[2]),
                  });
                }
              }
            }

            for (const re of routeEntries) {
              const localPrefix = routerPrefixes.get(re.routerVar) ?? "";
              const localPath = joinPaths(localPrefix, re.path);
              const routeId = `route:${nodeId}:${re.method}:${localPath}:${dec.line}`;
              const rSymId = symbolNodeId(nodeId, `route:${re.method}:${localPath}`);
              const isMountedOnApp =
                re.routerVar === "app" || role === "app" || role === "server";

              ctx.expressRoutes.push({
                id: routeId,
                nodeId,
                fileAbs: file.absPath,
                fileRel: file.relPath,
                method: re.method,
                localPath,
                fullPath: localPath,
                handlerName: fnName,
                handlerTargetNodeId: nodeId,
                symbolId: rSymId,
                line: dec.line,
                isMountedOnApp,
              });
              registerSymbol(
                {
                  id: rSymId,
                  name: `${re.method} ${localPath}`,
                  kind: "route",
                  exported: true,
                  line: dec.line,
                  httpMethod: re.method,
                  httpPath: localPath,
                  detail: `Python → ${fnName}()`,
                },
                true
              );
            }
          }

          inspectBodyStatements(s.body, fnName);
        }
      }
    }
  }
}
