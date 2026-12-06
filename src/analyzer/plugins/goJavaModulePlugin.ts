import * as fs from "node:fs";
import * as path from "node:path";
import type {
  GraphNode,
  SubRole,
  SymbolInfo,
} from "../../shared/graphTypes";
import {
  findMatchingClose,
  lineNumberAt,
  stripCCommentsPreserveLines,
} from "../braceParser";
import { toPosixPath } from "../fileScanner";
import type { AnalyzerContext, AnalyzerPlugin, ScannedFile } from "../types";
import { dbTableNodeId } from "./sqlSchemaPlugin";
import {
  externalPkgNodeId,
  fileNodeId,
  symbolNodeId,
} from "./tsModulePlugin";

const GO_STDLIB_PREFIXES = new Set([
  "fmt",
  "os",
  "io",
  "net",
  "log",
  "time",
  "math",
  "sync",
  "sort",
  "strings",
  "strconv",
  "errors",
  "context",
  "encoding",
  "database",
  "path",
  "regexp",
  "bytes",
  "bufio",
  "crypto",
  "reflect",
  "runtime",
  "testing",
  "flag",
]);

const GORM_OP_MAP: Record<string, string> = {
  Find: "SELECT",
  First: "SELECT",
  Take: "SELECT",
  Last: "SELECT",
  Count: "SELECT",
  Scan: "SELECT",
  Create: "INSERT",
  Save: "UPDATE",
  Update: "UPDATE",
  Updates: "UPDATE",
  Delete: "DELETE",
};

const JPA_OP_MAP: Record<string, string> = {
  findAll: "SELECT",
  findById: "SELECT",
  findOne: "SELECT",
  existsById: "SELECT",
  count: "SELECT",
  save: "INSERT",
  saveAll: "INSERT",
  delete: "DELETE",
  deleteById: "DELETE",
};

function normalizeRoute(raw: string): string {
  let p = raw.trim();
  p = p.replace(/\{([A-Za-z_][A-Za-z0-9_]*)(?::[^}]+)?\}/g, ":$1");
  if (!p.startsWith("/")) p = "/" + p;
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

function joinPaths(a: string, b: string): string {
  const pa = a === "/" ? "" : a.replace(/\/+$/, "");
  const pb = b === "/" ? "" : b.startsWith("/") ? b : `/${b}`;
  return `${pa}${pb}` || "/";
}

function inferRole(file: ScannedFile, text: string): SubRole {
  const base = path.basename(file.relPath, file.ext).toLowerCase();
  const lower = file.relPath.toLowerCase();
  if (base === "main" || /\bSpringApplication\.run\b/.test(text)) return "server";
  if (
    base.includes("router") ||
    base.includes("route") ||
    /\bgin\.Default\b|\becho\.New\b|\bfiber\.New\b/.test(text)
  ) {
    return "router";
  }
  if (
    base.includes("controller") ||
    base.includes("handler") ||
    /@(?:RestController|Controller)\b/.test(text)
  ) {
    return "controller";
  }
  if (base.includes("service") || /@Service\b/.test(text)) return "service";
  if (
    base.includes("repository") ||
    base.includes("repo") ||
    /@Repository\b|extends\s+(?:JpaRepository|CrudRepository)\b/.test(text)
  ) {
    return "repository";
  }
  if (base.includes("model") || base.includes("entity") || /@Entity\b/.test(text)) {
    return "schema";
  }
  if (base.includes("middleware") || lower.includes("/middleware/")) return "middleware";
  if (base.includes("config") || /@Configuration\b/.test(text)) return "config";
  return "other";
}

function resolveGoImportFiles(
  importPath: string,
  goFiles: ScannedFile[]
): ScannedFile[] {
  const segs = importPath.split("/").filter(Boolean);
  for (let start = 0; start < segs.length; start++) {
    const suffix = segs.slice(start).join("/");
    const matches = goFiles.filter((f) => {
      const dir = path.dirname(f.relPath).replace(/\\/g, "/");
      return dir === suffix || dir.endsWith("/" + suffix);
    });
    if (matches.length > 0) return matches;
  }
  return [];
}

function resolveJavaFile(
  fqnOrClass: string,
  javaFiles: ScannedFile[]
): ScannedFile | undefined {
  const fqnPath = fqnOrClass.replace(/\./g, "/");
  const exact = javaFiles.find(
    (f) => f.relPath.endsWith(`/${fqnPath}.java`) || f.relPath === `${fqnPath}.java`
  );
  if (exact) return exact;
  const simple = fqnOrClass.split(".").pop() ?? fqnOrClass;
  return javaFiles.find((f) => path.basename(f.relPath, ".java") === simple);
}

export class GoJavaModulePlugin implements AnalyzerPlugin {
  readonly name = "go-java-module-analyzer";

  run(ctx: AnalyzerContext): void {
    const goFiles = ctx.files.filter((f) => f.ext === ".go");
    const javaFiles = ctx.files.filter((f) => f.ext === ".java");
    if (goFiles.length === 0 && javaFiles.length === 0) return;

    for (const file of goFiles) {
      this.analyzeGoFile(file, goFiles, ctx);
    }
    for (const file of javaFiles) {
      this.analyzeJavaFile(file, javaFiles, ctx);
    }
  }

  private addExternalPkg(
    ctx: AnalyzerContext,
    node: GraphNode,
    pkgName: string,
    ecosystem: string,
    line: number
  ) {
    const pkgId = externalPkgNodeId(pkgName);
    if (!node.externalImports.includes(pkgName)) {
      node.externalImports.push(pkgName);
    }
    if (!ctx.nodes.has(pkgId)) {
      ctx.addNode({
        id: pkgId,
        label: pkgName,
        sublabel: `${ecosystem} package`,
        kind: "external-pkg",
        layer: "external",
        role: "package",
        symbols: [],
        externalImports: [],
        envVars: [],
        metadata: { packageName: pkgName, ecosystem },
      });
    }
    ctx.addEdge({
      id: `edge:ext:${node.id}->${pkgId}`,
      source: node.id,
      target: pkgId,
      kind: "external-import",
      line,
    });
  }

  private registerSymbol(
    ctx: AnalyzerContext,
    node: GraphNode,
    file: ScannedFile,
    created: Set<string>,
    sym: SymbolInfo,
    createSatellite = true
  ) {
    node.symbols.push(sym);
    if (!createSatellite || created.has(sym.id)) return;
    created.add(sym.id);
    ctx.addNode({
      id: sym.id,
      label: sym.name,
      sublabel: sym.detail ?? file.name,
      kind: "symbol",
      layer: node.layer,
      role: sym.kind === "route" ? "route" : "function",
      parentId: node.id,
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
      },
    });
    ctx.addEdge({
      id: `edge:contains:${node.id}->${sym.id}`,
      source: node.id,
      target: sym.id,
      kind: "contains",
      isSatelliteEdge: true,
    });
  }

  private scanSqlAndEnv(
    ctx: AnalyzerContext,
    node: GraphNode,
    file: ScannedFile,
    cleaned: string,
    lang: "go" | "java"
  ) {
    // Env vars
    const envRe =
      lang === "go"
        ? /\bos\.(?:Getenv|LookupEnv)\s*\(\s*["']([A-Z0-9_]+)["']/g
        : /(?:\bSystem\.getenv\s*\(\s*"([A-Z0-9_]+)"|@Value\s*\(\s*"\$\{([A-Z0-9_.-]+)(?::[^}]*)?\}")/g;
    let em: RegExpExecArray | null;
    while ((em = envRe.exec(cleaned)) !== null) {
      const envName = em[1] || em[2];
      if (!envName) continue;
      if (!node.envVars.includes(envName)) node.envVars.push(envName);
      ctx.usedEnvVars.push({
        name: envName,
        sourceNodeId: node.id,
        location: {
          filePath: file.absPath,
          relativePath: file.relPath,
          line: lineNumberAt(cleaned, em.index),
        },
      });
    }

    const recordDb = (op: string, table: string, line: number, snippet: string) => {
      const tbl = table.toLowerCase();
      ctx.sqlQueries.push({
        sourceNodeId: node.id,
        sourceFileAbs: file.absPath,
        sourceFileRel: file.relPath,
        operation: op,
        tableName: tbl,
        snippet: snippet.replace(/\s+/g, " ").trim().slice(0, 140),
        line,
      });
      node.symbols.push({
        id: `sym-sql:${node.id}:${line}:${op}:${tbl}`,
        name: `${op} ${tbl}`,
        kind: "sql-query",
        line,
        sqlOp: op,
        sqlTable: tbl,
        detail: lang === "go" ? "Go DB Query" : "Java DB Query",
      });
    };

    // Raw SQL strings
    const sqlPats: Array<[RegExp, string]> = [
      [/["'`]([^"'`]*\bSELECT\b[\s\S]*?\bFROM\s+["']?([a-zA-Z_][a-zA-Z0-9_]*)["']?[^"'`]*)["'`]/gi, "SELECT"],
      [/["'`]([^"'`]*\bINSERT\s+INTO\s+["']?([a-zA-Z_][a-zA-Z0-9_]*)["']?[^"'`]*)["'`]/gi, "INSERT"],
      [/["'`]([^"'`]*\bUPDATE\s+["']?([a-zA-Z_][a-zA-Z0-9_]*)["']?[^"'`]*)["'`]/gi, "UPDATE"],
      [/["'`]([^"'`]*\bDELETE\s+FROM\s+["']?([a-zA-Z_][a-zA-Z0-9_]*)["']?[^"'`]*)["'`]/gi, "DELETE"],
    ];
    for (const [re, op] of sqlPats) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(cleaned)) !== null) {
        recordDb(op, m[2], lineNumberAt(cleaned, m.index), m[1]);
      }
    }

    if (lang === "go") {
      const gormRe =
        /\.(Find|First|Take|Last|Count|Scan|Create|Save|Update|Updates|Delete)\s*\(\s*&?([A-Za-z_][A-Za-z0-9_]*)/g;
      let gm: RegExpExecArray | null;
      while ((gm = gormRe.exec(cleaned)) !== null) {
        const op = GORM_OP_MAP[gm[1]];
        if (op) {
          recordDb(op, gm[2], lineNumberAt(cleaned, gm.index), gm[0]);
        }
      }
    } else {
      const jpaRe =
        /\b([a-zA-Z_][a-zA-Z0-9_]*(?:Repository|Repo))\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g;
      let jm: RegExpExecArray | null;
      while ((jm = jpaRe.exec(cleaned)) !== null) {
        const tbl = jm[1].replace(/(?:Repository|Repo)$/i, "").toLowerCase();
        let op = JPA_OP_MAP[jm[2]];
        if (!op) {
          if (/^(?:find|get|read|exists|count)/i.test(jm[2])) op = "SELECT";
          else if (/^(?:save|create)/i.test(jm[2])) op = "INSERT";
          else if (/^(?:delete|remove)/i.test(jm[2])) op = "DELETE";
        }
        if (op && tbl) {
          recordDb(op, tbl, lineNumberAt(cleaned, jm.index), jm[0]);
        }
      }
    }
  }

  private analyzeGoFile(
    file: ScannedFile,
    goFiles: ScannedFile[],
    ctx: AnalyzerContext
  ) {
    let sourceText = "";
    try {
      sourceText = fs.readFileSync(file.absPath, "utf8");
    } catch {
      return;
    }

    const cleaned = stripCCommentsPreserveLines(sourceText);
    const nodeId = fileNodeId(file.relPath);
    const layer = ctx.inferLayer(file.relPath);
    const role = inferRole(file, cleaned);

    const node: GraphNode = {
      id: nodeId,
      label: file.name,
      sublabel: toPosixPath(path.dirname(file.relPath)),
      kind: "file",
      layer,
      role,
      location: { filePath: file.absPath, relativePath: file.relPath, line: 1 },
      symbols: [],
      externalImports: [],
      envVars: [],
      metadata: { language: "go", lines: sourceText.split("\n").length },
    };
    ctx.addNode(node);

    const created = new Set<string>();

    // Imports
    const handleImport = (importPath: string, line: number) => {
      const targets = resolveGoImportFiles(importPath, goFiles);
      if (targets.length > 0) {
        for (const t of targets) {
          if (t.absPath === file.absPath) continue;
          const targetId = fileNodeId(t.relPath);
          ctx.addEdge({
            id: `edge:import:${nodeId}->${targetId}`,
            source: nodeId,
            target: targetId,
            kind: "import",
            line,
          });
        }
        return;
      }
      const firstSeg = importPath.split("/")[0];
      if (!GO_STDLIB_PREFIXES.has(firstSeg) && importPath.includes(".")) {
        const pkgLabel = importPath.split("/").slice(0, 3).join("/");
        this.addExternalPkg(ctx, node, pkgLabel, "go", line);
      }
    };

    const blockImpRe = /\bimport\s*\(([\s\S]*?)\)/g;
    let im: RegExpExecArray | null;
    while ((im = blockImpRe.exec(cleaned)) !== null) {
      const baseLine = lineNumberAt(cleaned, im.index);
      im[1].split("\n").forEach((ln, idx) => {
        const m = ln.match(/["']([^"']+)["']/);
        if (m) handleImport(m[1], baseLine + idx);
      });
    }
    const singleImpRe = /^\s*import\s+(?:[A-Za-z_][A-Za-z0-9_]*\s+)?["']([^"']+)["']/gm;
    while ((im = singleImpRe.exec(cleaned)) !== null) {
      handleImport(im[1], lineNumberAt(cleaned, im.index));
    }

    // Structs with gorm/db tags -> DB Table nodes
    const structRe = /\btype\s+([A-Z][A-Za-z0-9_]*)\s+struct\s*\{/g;
    let sm: RegExpExecArray | null;
    while ((sm = structRe.exec(cleaned)) !== null) {
      const sName = sm[1];
      const openB = cleaned.indexOf("{", sm.index);
      const closeB = findMatchingClose(cleaned, openB, "{", "}");
      const body = cleaned.slice(openB + 1, closeB);
      if (/`[^`]*(?:gorm:|db:|sql:)[^`]*`/.test(body)) {
        const tblName = sName.toLowerCase();
        const tblNodeId = dbTableNodeId(tblName);
        const columns: { name: string; type: string; line: number }[] = [];
        const baseLine = lineNumberAt(cleaned, openB);
        body.split("\n").forEach((ln, idx) => {
          const fm = ln.match(/^\s*([A-Z][A-Za-z0-9_]*)\s+([A-Za-z0-9_.*\[\]]+)/);
          if (fm) columns.push({ name: fm[1], type: fm[2], line: baseLine + idx });
        });
        const location = {
          filePath: file.absPath,
          relativePath: file.relPath,
          line: lineNumberAt(cleaned, sm.index),
        };
        ctx.dbTables.set(tblName, { tableName: tblName, nodeId: tblNodeId, columns, location });
        ctx.addNode({
          id: tblNodeId,
          label: tblName,
          sublabel: `Go Model (${columns.length} fields)`,
          kind: "db-table",
          layer: "database",
          role: "table",
          location,
          symbols: columns.map((c) => ({
            id: `sym:${tblNodeId}::col:${c.name}`,
            name: `${c.name}: ${c.type}`,
            kind: "column",
            line: c.line,
            detail: "Struct Field",
          })),
          externalImports: [],
          envVars: [],
          metadata: { schemaFile: file.relPath, columnCount: columns.length },
        });
      }
    }

    // Functions & Methods
    const funcRe =
      /\bfunc\s+(?:\(\s*[A-Za-z_][A-Za-z0-9_]*\s+\*?([A-Za-z_][A-Za-z0-9_]*)\s*\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
    let fm: RegExpExecArray | null;
    while ((fm = funcRe.exec(cleaned)) !== null) {
      const qName = fm[1] ? `${fm[1]}.${fm[2]}` : fm[2];
      const line = lineNumberAt(cleaned, fm.index);
      const exported = /^[A-Z]/.test(fm[2]);
      this.registerSymbol(
        ctx,
        node,
        file,
        created,
        {
          id: symbolNodeId(nodeId, `fn:${qName}`),
          name: qName,
          kind: "function",
          exported,
          line,
          detail: "Go func",
        },
        exported
      );
    }

    // Go Router groups & routes (Gin, Echo, Fiber, Chi, net/http)
    const groupPrefixes = new Map<string, string>();
    const groupRe =
      /\b([A-Za-z_][A-Za-z0-9_]*)\s*:?=\s*([A-Za-z_][A-Za-z0-9_]*)\.Group\s*\(\s*["']([^"']+)["']/g;
    let gm: RegExpExecArray | null;
    while ((gm = groupRe.exec(cleaned)) !== null) {
      const parent = groupPrefixes.get(gm[2]) ?? "";
      groupPrefixes.set(gm[1], joinPaths(parent, normalizeRoute(gm[3])));
    }

    const routeRe =
      /\b([A-Za-z_][A-Za-z0-9_]*)\.(GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete)\s*\(\s*["']([^"']+)["']\s*,\s*([A-Za-z_][A-Za-z0-9_.]*)/g;
    let rm: RegExpExecArray | null;
    while ((rm = routeRe.exec(cleaned)) !== null) {
      if (rm[1] === "http" || rm[1] === "client") continue;
      const method = rm[2].toUpperCase();
      const fullPath = joinPaths(groupPrefixes.get(rm[1]) ?? "", normalizeRoute(rm[3]));
      const line = lineNumberAt(cleaned, rm.index);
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
        handlerName: rm[4],
        symbolId: symId,
        line,
        isMountedOnApp: true,
      });
      this.registerSymbol(
        ctx,
        node,
        file,
        created,
        {
          id: symId,
          name: `${method} ${fullPath}`,
          kind: "route",
          exported: true,
          line,
          httpMethod: method,
          httpPath: fullPath,
          detail: `Go → ${rm[4]}`,
        },
        true
      );
    }

    const stdRe =
      /\b[A-Za-z_][A-Za-z0-9_]*\.HandleFunc\s*\(\s*["'](?:(GET|POST|PUT|PATCH|DELETE)\s+)?([^"']+)["']\s*,\s*([A-Za-z_][A-Za-z0-9_.]*)/g;
    while ((rm = stdRe.exec(cleaned)) !== null) {
      const method = (rm[1] ?? "GET").toUpperCase();
      const fullPath = normalizeRoute(rm[2]);
      const line = lineNumberAt(cleaned, rm.index);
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
        handlerName: rm[3],
        symbolId: symId,
        line,
        isMountedOnApp: true,
      });
      this.registerSymbol(
        ctx,
        node,
        file,
        created,
        {
          id: symId,
          name: `${method} ${fullPath}`,
          kind: "route",
          exported: true,
          line,
          httpMethod: method,
          httpPath: fullPath,
          detail: `net/http → ${rm[3]}`,
        },
        true
      );
    }

    this.scanSqlAndEnv(ctx, node, file, cleaned, "go");
  }

  private analyzeJavaFile(
    file: ScannedFile,
    javaFiles: ScannedFile[],
    ctx: AnalyzerContext
  ) {
    let sourceText = "";
    try {
      sourceText = fs.readFileSync(file.absPath, "utf8");
    } catch {
      return;
    }

    const cleaned = stripCCommentsPreserveLines(sourceText);
    const nodeId = fileNodeId(file.relPath);
    const layer = ctx.inferLayer(file.relPath);
    const role = inferRole(file, cleaned);

    const node: GraphNode = {
      id: nodeId,
      label: file.name,
      sublabel: toPosixPath(path.dirname(file.relPath)),
      kind: "file",
      layer,
      role,
      location: { filePath: file.absPath, relativePath: file.relPath, line: 1 },
      symbols: [],
      externalImports: [],
      envVars: [],
      metadata: { language: "java", lines: sourceText.split("\n").length },
    };
    ctx.addNode(node);

    const created = new Set<string>();

    // Imports
    const impRe = /^\s*import\s+(?:static\s+)?([A-Za-z0-9_.*]+)\s*;/gm;
    let im: RegExpExecArray | null;
    while ((im = impRe.exec(cleaned)) !== null) {
      const fqn = im[1];
      const line = lineNumberAt(cleaned, im.index);
      const target = resolveJavaFile(fqn, javaFiles);
      if (target && target.absPath !== file.absPath) {
        const targetId = fileNodeId(target.relPath);
        ctx.addEdge({
          id: `edge:import:${nodeId}->${targetId}`,
          source: nodeId,
          target: targetId,
          kind: "import",
          line,
        });
      } else if (!fqn.startsWith("java.") && !fqn.startsWith("javax.")) {
        const pkgRoot = fqn.split(".").slice(0, 2).join(".");
        if (pkgRoot) this.addExternalPkg(ctx, node, pkgRoot, "maven", line);
      }
    }

    // Classes, @Entity tables, Spring @RequestMapping + @GetMapping/@PostMapping/...
    const classRe =
      /((?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s*)*)(?:public\s+|protected\s+|private\s+)?(?:abstract\s+|final\s+)?(?:class|interface|record)\s+([A-Za-z_][A-Za-z0-9_]*)[^{]*\{/g;
    let cm: RegExpExecArray | null;
    while ((cm = classRe.exec(cleaned)) !== null) {
      const annos = cm[1] ?? "";
      const clsName = cm[2];
      const openBrace = cm.index + cm[0].length - 1;
      const closeBrace = findMatchingClose(cleaned, openBrace, "{", "}");
      const body = cleaned.slice(openBrace + 1, closeBrace);

      // @Entity -> DB Table node
      if (/@Entity\b/.test(annos)) {
        const tblM = annos.match(/@Table\s*\([\s\S]*?name\s*=\s*"([^"]+)"/);
        const tblName = (tblM ? tblM[1] : clsName).toLowerCase();
        const tblNodeId = dbTableNodeId(tblName);
        const columns: { name: string; type: string; line: number }[] = [];
        const fieldRe = /(?:private|protected|public)\s+([A-Za-z0-9_<>]+)\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*;/g;
        let fm: RegExpExecArray | null;
        while ((fm = fieldRe.exec(body)) !== null) {
          columns.push({
            name: fm[2],
            type: fm[1],
            line: lineNumberAt(cleaned, openBrace + 1 + fm.index),
          });
        }
        const location = {
          filePath: file.absPath,
          relativePath: file.relPath,
          line: lineNumberAt(cleaned, cm.index),
        };
        const meta = { tableName: tblName, nodeId: tblNodeId, columns, location };
        ctx.dbTables.set(tblName, meta);
        if (clsName.toLowerCase() !== tblName) {
          ctx.dbTables.set(clsName.toLowerCase(), meta);
        }
        ctx.addNode({
          id: tblNodeId,
          label: tblName,
          sublabel: `JPA Entity (${columns.length} fields)`,
          kind: "db-table",
          layer: "database",
          role: "table",
          location,
          symbols: columns.map((c) => ({
            id: `sym:${tblNodeId}::col:${c.name}`,
            name: `${c.name}: ${c.type}`,
            kind: "column",
            line: c.line,
            detail: "JPA Column",
          })),
          externalImports: [],
          envVars: [],
          metadata: { schemaFile: file.relPath, columnCount: columns.length },
        });
      }

      // Same-package injected field links (even without explicit `import`)
      const diFieldRe =
        /(?:private|protected|public)\s+(?:final\s+)?([A-Z][A-Za-z0-9_]*)\s+[a-zA-Z_][a-zA-Z0-9_]*\s*(?:=|;)/g;
      let dm: RegExpExecArray | null;
      while ((dm = diFieldRe.exec(body)) !== null) {
        const target = resolveJavaFile(dm[1], javaFiles);
        if (target && target.absPath !== file.absPath) {
          const targetId = fileNodeId(target.relPath);
          ctx.addEdge({
            id: `edge:import:${nodeId}->${targetId}`,
            source: nodeId,
            target: targetId,
            kind: "import",
            line: lineNumberAt(cleaned, openBrace + 1 + dm.index),
          });
        }
      }

      const reqMapM = annos.match(
        /@RequestMapping\s*\(\s*(?:(?:value|path)\s*=\s*)?"([^"]+)"/
      );
      const classPrefix = reqMapM ? normalizeRoute(reqMapM[1]) : "";

      // Methods & Spring HTTP Mappings
      const methRe =
        /((?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s*)*)(?:public|protected|private)\s+(?:static\s+|final\s+)*([A-Za-z_][A-Za-z0-9_<>,\s\[\]?]*?)\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\([^)]*\)\s*(?:throws\s+[^{]+)?\{/g;
      let mm: RegExpExecArray | null;
      while ((mm = methRe.exec(body)) !== null) {
        const methAnnos = mm[1] ?? "";
        const methName = mm[3];
        if (methName === clsName) continue;
        const line = lineNumberAt(cleaned, openBrace + 1 + mm.index);
        this.registerSymbol(
          ctx,
          node,
          file,
          created,
          {
            id: symbolNodeId(nodeId, `fn:${clsName}.${methName}`),
            name: `${clsName}.${methName}`,
            kind: "function",
            exported: true,
            line,
            detail: "Java method",
          },
          true
        );

        const springM = methAnnos.match(
          /@(Get|Post|Put|Patch|Delete)Mapping\s*(?:\(\s*(?:(?:value|path)\s*=\s*)?(?:"([^"]*)")?\s*\))?/
        );
        if (springM) {
          const method = springM[1].toUpperCase();
          const local = springM[2] ? normalizeRoute(springM[2]) : "/";
          const fullPath = joinPaths(classPrefix, local);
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
            handlerName: methName,
            handlerTargetNodeId: nodeId,
            symbolId: symId,
            line,
            isMountedOnApp: true,
          });
          this.registerSymbol(
            ctx,
            node,
            file,
            created,
            {
              id: symId,
              name: `${method} ${fullPath}`,
              kind: "route",
              exported: true,
              line,
              httpMethod: method,
              httpPath: fullPath,
              detail: `Spring → ${methName}()`,
            },
            true
          );
        }
      }
    }

    this.scanSqlAndEnv(ctx, node, file, cleaned, "java");
  }
}
