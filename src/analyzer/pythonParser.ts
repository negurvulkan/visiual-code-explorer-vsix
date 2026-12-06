export interface PyLogicalLine {
  line: number; // 1-based start line
  endLine: number; // 1-based end line
  indent: number; // leading spaces count (tabs = 4 spaces)
  text: string; // trimmed logical line without trailing comment
  raw: string; // original slice for snippets
}

export type PyStmtKind =
  | "import"
  | "class"
  | "def"
  | "if"
  | "elif"
  | "else"
  | "for"
  | "while"
  | "match"
  | "case"
  | "try"
  | "except"
  | "finally"
  | "with"
  | "return"
  | "raise"
  | "break"
  | "continue"
  | "pass"
  | "stmt";

export interface PyStmt {
  kind: PyStmtKind;
  line: number;
  endLine: number;
  text: string;
  raw: string;
  decorators: Array<{ text: string; line: number }>;
  isAsync?: boolean;
  name?: string; // for def / class
  params?: string[]; // for def
  returnType?: string; // for def
  headerExpr?: string; // condition / loop header / match expr / except / with
  body: PyStmt[];
}

function measureIndent(line: string): number {
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") count++;
    else if (ch === "\t") count += 4;
    else break;
  }
  return count;
}

/**
 * Strips inline `#` comments outside quotes and updates delimiter/triple-quote state.
 */
function scanLineStructure(
  line: string,
  state: { tripleQuote: '"""' | "'''" | null; bracketDepth: number }
): { codePart: string; endedInTriple: boolean } {
  let out = "";
  let i = 0;
  let quote: '"' | "'" | null = null;

  while (i < line.length) {
    const ch = line[i];
    const next3 = line.slice(i, i + 3);

    if (state.tripleQuote) {
      if (next3 === state.tripleQuote) {
        out += next3;
        state.tripleQuote = null;
        i += 3;
        continue;
      }
      out += ch;
      i++;
      continue;
    }

    if (quote) {
      if (ch === "\\" && i + 1 < line.length) {
        out += line.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      out += ch;
      i++;
      continue;
    }

    // Outside quotes
    if (ch === "#") {
      break;
    }
    if (next3 === '"""' || next3 === "'''") {
      state.tripleQuote = next3;
      out += next3;
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      state.bracketDepth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      state.bracketDepth = Math.max(0, state.bracketDepth - 1);
    }
    out += ch;
    i++;
  }

  return { codePart: out, endedInTriple: state.tripleQuote !== null };
}

/**
 * Splits a Python source string into indentation-preserving logical lines
 * (joining multi-line parenthesized expressions, triple-quoted strings, and `\` continuations).
 */
export function tokenizePythonLogicalLines(source: string): PyLogicalLine[] {
  const rawLines = source.split(/\r?\n/);
  const logical: PyLogicalLine[] = [];

  const state: { tripleQuote: '"""' | "'''" | null; bracketDepth: number } = {
    tripleQuote: null,
    bracketDepth: 0,
  };

  let curStartLine = 0;
  let curIndent = 0;
  let accCode = "";
  let accRaw: string[] = [];

  for (let idx = 0; idx < rawLines.length; idx++) {
    const lineNum = idx + 1;
    const rawLine = rawLines[idx];

    if (curStartLine === 0) {
      // Skip blank & comment-only lines when not inside a continuation
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      curStartLine = lineNum;
      curIndent = measureIndent(rawLine);
    }

    const { codePart } = scanLineStructure(rawLine, state);
    const trimmedRight = codePart.trimEnd();
    const hasBackslashCont =
      state.tripleQuote === null && trimmedRight.endsWith("\\");

    const piece = hasBackslashCont
      ? trimmedRight.slice(0, -1).trimEnd()
      : trimmedRight;

    if (accCode.length === 0) {
      accCode = piece.trim();
    } else {
      accCode += " " + piece.trim();
    }
    accRaw.push(rawLine);

    if (
      state.bracketDepth === 0 &&
      state.tripleQuote === null &&
      !hasBackslashCont
    ) {
      const cleaned = accCode.trim();
      if (cleaned) {
        logical.push({
          line: curStartLine,
          endLine: lineNum,
          indent: curIndent,
          text: cleaned,
          raw: accRaw.join("\n").trim(),
        });
      }
      curStartLine = 0;
      accCode = "";
      accRaw = [];
    }
  }

  if (curStartLine > 0 && accCode.trim()) {
    logical.push({
      line: curStartLine,
      endLine: rawLines.length,
      indent: curIndent,
      text: accCode.trim(),
      raw: accRaw.join("\n").trim(),
    });
  }

  return logical;
}

function splitTopLevelCommas(str: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && i + 1 < str.length) {
        cur += str[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function parseDefSignature(text: string): {
  isAsync: boolean;
  name: string;
  params: string[];
  returnType?: string;
} | null {
  const m = text.match(
    /^(async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([\s\S]*?)\)\s*(?:->\s*([\s\S]+?))?\s*:\s*$/
  );
  if (!m) return null;
  const rawParams = splitTopLevelCommas(m[3] ?? "");
  const params = rawParams
    .map((p) => p.split(/[=:]/)[0].trim())
    .filter((p) => p && p !== "self" && p !== "cls" && p !== "/" && p !== "*");
  return {
    isAsync: Boolean(m[1]),
    name: m[2],
    params,
    returnType: m[4]?.trim(),
  };
}

function classifyLogicalLine(
  line: PyLogicalLine,
  decorators: Array<{ text: string; line: number }>
): PyStmt {
  const t = line.text;

  // Imports
  if (/^(?:import|from)\s+/.test(t)) {
    return {
      kind: "import",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      body: [],
    };
  }

  // Class definition
  const clsMatch = t.match(/^class\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\(([\s\S]*?)\))?\s*:/);
  if (clsMatch) {
    return {
      kind: "class",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      name: clsMatch[1],
      headerExpr: clsMatch[2]?.trim(),
      body: [],
    };
  }

  // Function / method definition
  const defSig = parseDefSignature(t);
  if (defSig) {
    return {
      kind: "def",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      isAsync: defSig.isAsync,
      name: defSig.name,
      params: defSig.params,
      returnType: defSig.returnType,
      body: [],
    };
  }

  // Control flow headers
  const ifM = t.match(/^if\s+([\s\S]+?)\s*:\s*(.*)$/);
  if (ifM) {
    return {
      kind: "if",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      headerExpr: ifM[1].trim(),
      body: ifM[2]?.trim()
        ? [classifyInlineBody(ifM[2].trim(), line)]
        : [],
    };
  }

  const elifM = t.match(/^elif\s+([\s\S]+?)\s*:\s*(.*)$/);
  if (elifM) {
    return {
      kind: "elif",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      headerExpr: elifM[1].trim(),
      body: elifM[2]?.trim()
        ? [classifyInlineBody(elifM[2].trim(), line)]
        : [],
    };
  }

  const elseM = t.match(/^else\s*:\s*(.*)$/);
  if (elseM) {
    return {
      kind: "else",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      body: elseM[1]?.trim()
        ? [classifyInlineBody(elseM[1].trim(), line)]
        : [],
    };
  }

  const forM = t.match(/^(async\s+)?for\s+([\s\S]+?)\s*:\s*(.*)$/);
  if (forM) {
    return {
      kind: "for",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      isAsync: Boolean(forM[1]),
      headerExpr: forM[2].trim(),
      body: forM[3]?.trim()
        ? [classifyInlineBody(forM[3].trim(), line)]
        : [],
    };
  }

  const whileM = t.match(/^while\s+([\s\S]+?)\s*:\s*(.*)$/);
  if (whileM) {
    return {
      kind: "while",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      headerExpr: whileM[1].trim(),
      body: whileM[2]?.trim()
        ? [classifyInlineBody(whileM[2].trim(), line)]
        : [],
    };
  }

  const matchM = t.match(/^match\s+([\s\S]+?)\s*:\s*$/);
  if (matchM) {
    return {
      kind: "match",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      headerExpr: matchM[1].trim(),
      body: [],
    };
  }

  const caseM = t.match(/^case\s+([\s\S]+?)\s*:\s*(.*)$/);
  if (caseM) {
    return {
      kind: "case",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      headerExpr: caseM[1].trim(),
      body: caseM[2]?.trim()
        ? [classifyInlineBody(caseM[2].trim(), line)]
        : [],
    };
  }

  if (/^try\s*:\s*$/.test(t)) {
    return {
      kind: "try",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      body: [],
    };
  }

  const exceptM = t.match(/^except(?:\s+([\s\S]+?))?\s*:\s*(.*)$/);
  if (exceptM) {
    return {
      kind: "except",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      headerExpr: exceptM[1]?.trim() ?? "Exception",
      body: exceptM[2]?.trim()
        ? [classifyInlineBody(exceptM[2].trim(), line)]
        : [],
    };
  }

  if (/^finally\s*:\s*$/.test(t)) {
    return {
      kind: "finally",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      body: [],
    };
  }

  const withM = t.match(/^(async\s+)?with\s+([\s\S]+?)\s*:\s*(.*)$/);
  if (withM) {
    return {
      kind: "with",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      isAsync: Boolean(withM[1]),
      headerExpr: withM[2].trim(),
      body: withM[3]?.trim()
        ? [classifyInlineBody(withM[3].trim(), line)]
        : [],
    };
  }

  if (/^return(?:\s+|$)/.test(t)) {
    return {
      kind: "return",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      headerExpr: t.replace(/^return\s*/, "").trim(),
      body: [],
    };
  }

  if (/^raise(?:\s+|$)/.test(t)) {
    return {
      kind: "raise",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      headerExpr: t.replace(/^raise\s*/, "").trim(),
      body: [],
    };
  }

  if (t === "break") {
    return {
      kind: "break",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      body: [],
    };
  }

  if (t === "continue") {
    return {
      kind: "continue",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      body: [],
    };
  }

  if (t === "pass" || t === "...") {
    return {
      kind: "pass",
      line: line.line,
      endLine: line.endLine,
      text: t,
      raw: line.raw,
      decorators,
      body: [],
    };
  }

  return {
    kind: "stmt",
    line: line.line,
    endLine: line.endLine,
    text: t,
    raw: line.raw,
    decorators,
    body: [],
  };
}

function classifyInlineBody(text: string, parent: PyLogicalLine): PyStmt {
  return classifyLogicalLine(
    {
      line: parent.line,
      endLine: parent.endLine,
      indent: parent.indent + 4,
      text,
      raw: text,
    },
    []
  );
}

/**
 * Parses Python source into a nested block AST (`PyStmt[]`) with exact line ranges.
 */
export function parsePythonModule(source: string): PyStmt[] {
  const lines = tokenizePythonLogicalLines(source);
  let pos = 0;

  const parseBlock = (minIndent: number): PyStmt[] => {
    const stmts: PyStmt[] = [];
    let pendingDecorators: Array<{ text: string; line: number }> = [];

    while (pos < lines.length) {
      const cur = lines[pos];
      if (cur.indent < minIndent) {
        break;
      }
      if (cur.indent > minIndent && stmts.length === 0 && pendingDecorators.length === 0) {
        // Normalize initial block indent
        minIndent = cur.indent;
      }

      if (cur.text.startsWith("@")) {
        pendingDecorators.push({ text: cur.text, line: cur.line });
        pos++;
        continue;
      }

      const stmt = classifyLogicalLine(cur, pendingDecorators);
      pendingDecorators = [];
      pos++;

      // Check if next logical line is indented deeper -> child block
      if (pos < lines.length && lines[pos].indent > cur.indent) {
        const childIndent = lines[pos].indent;
        const children = parseBlock(childIndent);
        stmt.body.push(...children);
        if (children.length > 0) {
          stmt.endLine = Math.max(
            stmt.endLine,
            children[children.length - 1].endLine
          );
        }
      }

      stmts.push(stmt);
    }

    return stmts;
  };

  return parseBlock(0);
}
