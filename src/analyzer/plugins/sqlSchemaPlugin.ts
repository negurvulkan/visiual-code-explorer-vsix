import * as fs from "node:fs";
import type { SymbolInfo } from "../../shared/graphTypes";
import type { AnalyzerContext, AnalyzerPlugin } from "../types";

export function dbTableNodeId(tableName: string): string {
  return `db:${tableName.toLowerCase()}`;
}

function parseCreateTables(
  sqlText: string
): {
  tableName: string;
  line: number;
  columns: { name: string; type: string; line: number }[];
}[] {
  const results: {
    tableName: string;
    line: number;
    columns: { name: string; type: string; line: number }[];
  }[] = [];

  const createRe =
    /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[a-zA-Z0-9_"]+\.)?["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?\s*\(([\s\S]*?)\)\s*;/gi;

  let match: RegExpExecArray | null;
  while ((match = createRe.exec(sqlText)) !== null) {
    const tableName = match[1].toLowerCase();
    const before = sqlText.slice(0, match.index);
    const startLine = before.split("\n").length;
    const body = match[2];
    const bodyStartLine =
      sqlText.slice(0, match.index + match[0].indexOf("(")).split("\n").length;

    const columns: { name: string; type: string; line: number }[] = [];
    const lines = body.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const cleaned = lines[i].replace(/--.*$/, "").trim().replace(/,$/, "");
      if (!cleaned) {
        continue;
      }
      if (
        /^(PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|CONSTRAINT)\b/i.test(
          cleaned
        )
      ) {
        continue;
      }
      const colMatch = cleaned.match(
        /^["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?\s+([a-zA-Z0-9_(), ]+)/
      );
      if (colMatch) {
        columns.push({
          name: colMatch[1],
          type: colMatch[2].trim().split(/\s+/).slice(0, 2).join(" "),
          line: bodyStartLine + i,
        });
      }
    }

    results.push({ tableName, line: startLine, columns });
  }

  return results;
}

function parsePrismaModels(
  prismaText: string
): {
  tableName: string;
  modelName: string;
  line: number;
  columns: { name: string; type: string; line: number }[];
}[] {
  const results: {
    tableName: string;
    modelName: string;
    line: number;
    columns: { name: string; type: string; line: number }[];
  }[] = [];

  const modelRe = /^\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*?)^\s*\}/gm;
  let match: RegExpExecArray | null;
  while ((match = modelRe.exec(prismaText)) !== null) {
    const modelName = match[1];
    const body = match[2];
    const startLine = prismaText.slice(0, match.index).split("\n").length;
    const bodyStartLine =
      prismaText.slice(0, match.index + match[0].indexOf("{")).split("\n").length;

    let mappedName: string | undefined;
    const columns: { name: string; type: string; line: number }[] = [];
    const lines = body.split("\n");

    for (let i = 0; i < lines.length; i++) {
      const cleaned = lines[i].replace(/\/\/.*$/, "").trim();
      if (!cleaned) continue;
      const mapMatch = cleaned.match(/^@@map\(\s*["']([^"']+)["']\s*\)/);
      if (mapMatch) {
        mappedName = mapMatch[1].toLowerCase();
        continue;
      }
      if (cleaned.startsWith("@@")) continue;
      const colMatch = cleaned.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s+([a-zA-Z0-9_\[\]?]+)/);
      if (colMatch) {
        columns.push({
          name: colMatch[1],
          type: colMatch[2],
          line: bodyStartLine + i,
        });
      }
    }

    results.push({
      tableName: mappedName ?? modelName.toLowerCase(),
      modelName,
      line: startLine,
      columns,
    });
  }

  return results;
}

export class SqlSchemaPlugin implements AnalyzerPlugin {
  readonly name = "sql-schema-analyzer";

  run(ctx: AnalyzerContext): void {
    // 1. Parse .sql and .prisma schema files
    for (const file of ctx.files) {
      if (file.ext !== ".sql" && file.ext !== ".prisma") {
        continue;
      }
      let text = "";
      try {
        text = fs.readFileSync(file.absPath, "utf8");
      } catch {
        continue;
      }

      const tables =
        file.ext === ".prisma"
          ? parsePrismaModels(text).map((m) => ({
              tableName: m.tableName,
              modelAlias: m.modelName.toLowerCase(),
              line: m.line,
              columns: m.columns,
              kindLabel: `Prisma Model (${m.columns.length} fields)`,
            }))
          : parseCreateTables(text).map((t) => ({
              tableName: t.tableName,
              modelAlias: undefined as string | undefined,
              line: t.line,
              columns: t.columns,
              kindLabel: `DB Table (${t.columns.length} cols)`,
            }));

      for (const tbl of tables) {
        const nodeId = dbTableNodeId(tbl.tableName);
        const location = {
          filePath: file.absPath,
          relativePath: file.relPath,
          line: tbl.line,
        };

        const columnSymbols: SymbolInfo[] = tbl.columns.map((c) => ({
          id: `sym:${nodeId}::col:${c.name}`,
          name: `${c.name}: ${c.type}`,
          kind: "column",
          line: c.line,
          detail: file.ext === ".prisma" ? "Prisma Field" : "SQL Column",
        }));

        const tableMeta = {
          tableName: tbl.tableName,
          nodeId,
          columns: tbl.columns,
          location,
        };
        ctx.dbTables.set(tbl.tableName, tableMeta);
        if (tbl.modelAlias && tbl.modelAlias !== tbl.tableName) {
          ctx.dbTables.set(tbl.modelAlias, tableMeta);
        }

        ctx.addNode({
          id: nodeId,
          label: tbl.tableName,
          sublabel: tbl.kindLabel,
          kind: "db-table",
          layer: "database",
          role: "table",
          location,
          symbols: columnSymbols,
          externalImports: [],
          envVars: [],
          metadata: {
            schemaFile: file.relPath,
            columnCount: tbl.columns.length,
            columns: tbl.columns.map((c) => `${c.name} (${c.type})`),
          },
        });
      }
    }

    // 2. Wire SQL/ORM queries from backend repositories/modules -> DB tables
    for (const q of ctx.sqlQueries) {
      const tblKey = q.tableName.toLowerCase();
      const mapped = ctx.dbTables.get(tblKey);
      const tableId = mapped?.nodeId ?? dbTableNodeId(tblKey);

      if (!ctx.nodes.has(tableId)) {
        // Create inferred table node so query still visualizes cleanly
        ctx.addNode({
          id: tableId,
          label: tblKey,
          sublabel: "DB Table (inferred)",
          kind: "db-table",
          layer: "database",
          role: "table",
          symbols: [],
          externalImports: [],
          envVars: [],
          metadata: {
            inferredFromQuery: true,
          },
        });
      }

      ctx.addEdge({
        id: `edge:db:${q.sourceNodeId}->${tableId}:${q.operation}`,
        source: q.sourceNodeId,
        target: tableId,
        kind: "db-query",
        label: q.operation,
        detail: q.snippet,
        line: q.line,
      });

      if (q.symbolId && ctx.nodes.has(q.symbolId)) {
        ctx.addEdge({
          id: `edge:sym-db:${q.symbolId}->${tableId}:${q.operation}`,
          source: q.symbolId,
          target: tableId,
          kind: "symbol-call",
          label: q.operation,
          detail: q.snippet,
          line: q.line,
          isSatelliteEdge: true,
        });
      }
    }
  }
}
