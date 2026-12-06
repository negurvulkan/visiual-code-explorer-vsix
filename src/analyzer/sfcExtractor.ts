import * as ts from "typescript";

export interface ExtractedScript {
  code: string;
  scriptKind: ts.ScriptKind;
  isSfc: boolean;
}

/**
 * Extracts executable JS/TS code from Vue (.vue), Svelte (.svelte), or Astro (.astro)
 * Single-File Components while preserving exact 1-based line numbers.
 */
export function extractScriptFromFile(
  content: string,
  ext: string
): ExtractedScript {
  const lower = ext.toLowerCase();

  if (lower === ".vue" || lower === ".svelte") {
    const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    const chunks: Array<{ startIdx: number; body: string; isTs: boolean }> = [];
    let m: RegExpExecArray | null;
    while ((m = scriptRe.exec(content)) !== null) {
      const attrs = m[1] ?? "";
      const body = m[2] ?? "";
      const isTs = /\blang\s*=\s*["'](?:ts|tsx|typescript)["']/i.test(attrs);
      const bodyStartIdx = m.index + m[0].indexOf(">") + 1;
      chunks.push({ startIdx: bodyStartIdx, body, isTs });
    }

    if (chunks.length === 0) {
      return { code: "", scriptKind: ts.ScriptKind.TS, isSfc: true };
    }

    let out = "";
    let currentLine = 1;
    let anyTs = false;

    for (const chunk of chunks) {
      if (chunk.isTs) anyTs = true;
      const targetLine = content.slice(0, chunk.startIdx).split("\n").length;
      if (targetLine > currentLine) {
        out += "\n".repeat(targetLine - currentLine);
        currentLine = targetLine;
      } else if (out.length > 0 && !out.endsWith("\n")) {
        out += "\n";
        currentLine++;
      }
      out += chunk.body;
      currentLine += chunk.body.split("\n").length - 1;
    }

    return {
      code: out,
      scriptKind: anyTs ? ts.ScriptKind.TS : ts.ScriptKind.JS,
      isSfc: true,
    };
  }

  if (lower === ".astro") {
    const fmMatch = content.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---/);
    if (!fmMatch) {
      return { code: "", scriptKind: ts.ScriptKind.TS, isSfc: true };
    }
    return {
      code: "\n" + fmMatch[1],
      scriptKind: ts.ScriptKind.TS,
      isSfc: true,
    };
  }

  const scriptKind =
    lower === ".tsx"
      ? ts.ScriptKind.TSX
      : lower === ".jsx"
        ? ts.ScriptKind.JSX
        : lower === ".js" || lower === ".mjs" || lower === ".cjs"
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;

  return { code: content, scriptKind, isSfc: false };
}
