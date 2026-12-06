export interface BraceBlock {
  startIdx: number; // index of `{` in cleaned source
  endIdx: number; // index of matching `}` in cleaned source
  startLine: number;
  endLine: number;
  innerText: string;
}

export interface ParsedStatement {
  kind:
    | "if"
    | "else-if"
    | "else"
    | "for"
    | "while"
    | "do-while"
    | "switch"
    | "case"
    | "default"
    | "try"
    | "catch"
    | "finally"
    | "return"
    | "throw"
    | "defer"
    | "go"
    | "break"
    | "continue"
    | "stmt";
  line: number;
  endLine: number;
  header: string; // condition / loop / catch clause / expression
  text: string;
  body: ParsedStatement[];
}

/**
 * Strips `//` and `/* ... *\/` comments while preserving exact `\n` line counts
 * so every character index maps to its true 1-based line number in the original file.
 */
export function stripCCommentsPreserveLines(source: string): string {
  let out = "";
  let i = 0;
  const n = source.length;
  let quote: '"' | "'" | "`" | null = null;

  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : "";

    if (quote) {
      out += ch;
      if (ch === "\\" && quote !== "`" && i + 1 < n) {
        out += source[++i];
      } else if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }

    if (ch === "/" && next === "/") {
      while (i < n && source[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n) {
        if (source[i] === "*" && i + 1 < n && source[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i++;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    }
    out += ch;
    i++;
  }

  return out;
}

export function lineNumberAt(text: string, idx: number): number {
  let line = 1;
  const limit = Math.min(idx, text.length);
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Finds the matching closing delimiter (`}`, `)`, `]`) starting at `openIdx`,
 * skipping string/char/raw literals.
 */
export function findMatchingClose(
  text: string,
  openIdx: number,
  openCh = "{",
  closeCh = "}"
): number {
  let depth = 0;
  let quote: '"' | "'" | "`" | null = null;

  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && quote !== "`") {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === openCh) {
      depth++;
    } else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length - 1;
}

/**
 * Parses statements inside a Go or Java function/method body into a structured
 * control-flow statement tree (`ParsedStatement[]`) with exact 1-based line numbers.
 */
export function parseBraceBody(
  cleanedFullText: string,
  bodyStartIdx: number,
  bodyEndIdx: number,
  lang: "go" | "java"
): ParsedStatement[] {
  const stmts: ParsedStatement[] = [];
  let i = bodyStartIdx;

  const skipWs = () => {
    while (i < bodyEndIdx && /\s/.test(cleanedFullText[i])) i++;
  };

  const readUntilStmtEnd = (start: number): { end: number; hasBlock: boolean; braceIdx: number } => {
    let parenDepth = 0;
    let bracketDepth = 0;
    let quote: '"' | "'" | "`" | null = null;
    let cur = start;

    while (cur < bodyEndIdx) {
      const ch = cleanedFullText[cur];
      if (quote) {
        if (ch === "\\" && quote !== "`") cur++;
        else if (ch === quote) quote = null;
        cur++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        cur++;
        continue;
      }
      if (ch === "(") parenDepth++;
      else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === "[") bracketDepth++;
      else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      else if (parenDepth === 0 && bracketDepth === 0) {
        if (ch === "{") {
          const closeBrace = findMatchingClose(cleanedFullText, cur, "{", "}");
          return { end: closeBrace + 1, hasBlock: true, braceIdx: cur };
        }
        if (ch === ";") {
          return { end: cur + 1, hasBlock: false, braceIdx: -1 };
        }
        if (lang === "go" && ch === "\n") {
          // Go newline terminates statement unless line ends with continuation operator
          const before = cleanedFullText.slice(start, cur).trimEnd();
          if (before.length > 0 && !/[,\+\-\*\/&\|=:\.(]$/.test(before)) {
            return { end: cur + 1, hasBlock: false, braceIdx: -1 };
          }
        }
      }
      cur++;
    }
    return { end: bodyEndIdx, hasBlock: false, braceIdx: -1 };
  };

  while (i < bodyEndIdx) {
    skipWs();
    if (i >= bodyEndIdx) break;
    if (cleanedFullText[i] === ";") {
      i++;
      continue;
    }

    const stmtStart = i;
    const startLine = lineNumberAt(cleanedFullText, stmtStart);

    // Check `case ...:` or `default:` inside switch/select
    const ahead = cleanedFullText.slice(stmtStart, Math.min(bodyEndIdx, stmtStart + 80));
    const caseMatch = ahead.match(/^(case\b[^:\n{]+|default)\s*:/);
    if (caseMatch) {
      const colonIdx = stmtStart + caseMatch[0].length - 1;
      const isDefault = caseMatch[1].trim() === "default";
      const header = isDefault
        ? "default"
        : caseMatch[1].replace(/^case\s+/, "").trim();
      i = colonIdx + 1;

      // Read body up to next `case` / `default` at this block level
      const caseBodyStart = i;
      let scan = i;
      let depth = 0;
      let q: '"' | "'" | "`" | null = null;
      while (scan < bodyEndIdx) {
        const ch = cleanedFullText[scan];
        if (q) {
          if (ch === "\\" && q !== "`") scan++;
          else if (ch === q) q = null;
          scan++;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          q = ch;
          scan++;
          continue;
        }
        if (ch === "{") depth++;
        else if (ch === "}") depth = Math.max(0, depth - 1);
        else if (depth === 0) {
          const slice = cleanedFullText.slice(scan, Math.min(bodyEndIdx, scan + 40));
          if (/^(?:case\b[^:\n{]+|default)\s*:/.test(slice)) {
            break;
          }
        }
        scan++;
      }
      const body = parseBraceBody(cleanedFullText, caseBodyStart, scan, lang);
      stmts.push({
        kind: isDefault ? "default" : "case",
        line: startLine,
        endLine: lineNumberAt(cleanedFullText, Math.max(caseBodyStart, scan - 1)),
        header,
        text: caseMatch[0].trim(),
        body,
      });
      i = scan;
      continue;
    }

    const { end, hasBlock, braceIdx } = readUntilStmtEnd(stmtStart);
    const headerSlice = (
      hasBlock
        ? cleanedFullText.slice(stmtStart, braceIdx)
        : cleanedFullText.slice(stmtStart, end)
    )
      .replace(/;$/, "")
      .trim();

    if (!headerSlice && !hasBlock) {
      i = Math.max(end, i + 1);
      continue;
    }

    const endLine = lineNumberAt(cleanedFullText, Math.max(stmtStart, end - 1));

    if (hasBlock) {
      const innerBody = parseBraceBody(
        cleanedFullText,
        braceIdx + 1,
        end - 1,
        lang
      );

      // Classify block-bearing statements
      if (/^else\s+if\b/.test(headerSlice)) {
        const cond = stripOuterParens(headerSlice.replace(/^else\s+if\s*/, "").trim());
        stmts.push({
          kind: "else-if",
          line: startLine,
          endLine,
          header: cond,
          text: headerSlice,
          body: innerBody,
        });
      } else if (/^else\b/.test(headerSlice)) {
        stmts.push({
          kind: "else",
          line: startLine,
          endLine,
          header: "else",
          text: "else",
          body: innerBody,
        });
      } else if (/^if\b/.test(headerSlice)) {
        const cond = stripOuterParens(headerSlice.replace(/^if\s*/, "").trim());
        stmts.push({
          kind: "if",
          line: startLine,
          endLine,
          header: cond,
          text: headerSlice,
          body: innerBody,
        });
      } else if (/^for\b/.test(headerSlice)) {
        const hdr = stripOuterParens(headerSlice.replace(/^for\s*/, "").trim()) || "forever";
        stmts.push({
          kind: "for",
          line: startLine,
          endLine,
          header: hdr,
          text: headerSlice,
          body: innerBody,
        });
      } else if (/^while\b/.test(headerSlice)) {
        const cond = stripOuterParens(headerSlice.replace(/^while\s*/, "").trim());
        stmts.push({
          kind: "while",
          line: startLine,
          endLine,
          header: cond,
          text: headerSlice,
          body: innerBody,
        });
      } else if (/^do\b/.test(headerSlice)) {
        // Consume trailing `while (cond);`
        let nextPos = end;
        while (nextPos < bodyEndIdx && /\s/.test(cleanedFullText[nextPos])) nextPos++;
        const trailing = cleanedFullText.slice(nextPos, Math.min(bodyEndIdx, nextPos + 120));
        const wm = trailing.match(/^while\s*\(([^)]+)\)\s*;?/);
        let cond = "true";
        let finalEnd = end;
        if (wm) {
          cond = wm[1].trim();
          finalEnd = nextPos + wm[0].length;
        }
        stmts.push({
          kind: "do-while",
          line: startLine,
          endLine: lineNumberAt(cleanedFullText, finalEnd - 1),
          header: cond,
          text: `do { ... } while (${cond})`,
          body: innerBody,
        });
        i = finalEnd;
        continue;
      } else if (/^(?:switch|select)\b/.test(headerSlice)) {
        const expr = stripOuterParens(
          headerSlice.replace(/^(?:switch|select)\s*/, "").trim()
        );
        stmts.push({
          kind: "switch",
          line: startLine,
          endLine,
          header: expr || (headerSlice.startsWith("select") ? "select" : "switch"),
          text: headerSlice,
          body: innerBody,
        });
      } else if (/^try\b/.test(headerSlice)) {
        stmts.push({
          kind: "try",
          line: startLine,
          endLine,
          header: headerSlice,
          text: headerSlice,
          body: innerBody,
        });
      } else if (/^catch\b/.test(headerSlice)) {
        const ex = stripOuterParens(headerSlice.replace(/^catch\s*/, "").trim());
        stmts.push({
          kind: "catch",
          line: startLine,
          endLine,
          header: ex || "Exception",
          text: headerSlice,
          body: innerBody,
        });
      } else if (/^finally\b/.test(headerSlice)) {
        stmts.push({
          kind: "finally",
          line: startLine,
          endLine,
          header: "finally",
          text: "finally",
          body: innerBody,
        });
      } else {
        // Inline literal / closure / anonymous struct block (e.g. `user := User{ ... }`)
        const fullStmt = cleanedFullText.slice(stmtStart, end).trim();
        stmts.push({
          kind: "stmt",
          line: startLine,
          endLine,
          header: fullStmt,
          text: fullStmt,
          body: [],
        });
      }

      i = end;
      continue;
    }

    // Non-block statement
    if (/^return(?:\s+|$)/.test(headerSlice)) {
      stmts.push({
        kind: "return",
        line: startLine,
        endLine,
        header: headerSlice.replace(/^return\s*/, "").trim(),
        text: headerSlice,
        body: [],
      });
    } else if (/^(?:throw\b|panic\s*\()/.test(headerSlice)) {
      stmts.push({
        kind: "throw",
        line: startLine,
        endLine,
        header: headerSlice.replace(/^throw\s+/, "").trim(),
        text: headerSlice,
        body: [],
      });
    } else if (lang === "go" && /^defer\s+/.test(headerSlice)) {
      stmts.push({
        kind: "defer",
        line: startLine,
        endLine,
        header: headerSlice.replace(/^defer\s+/, "").trim(),
        text: headerSlice,
        body: [],
      });
    } else if (lang === "go" && /^go\s+/.test(headerSlice)) {
      stmts.push({
        kind: "go",
        line: startLine,
        endLine,
        header: headerSlice.replace(/^go\s+/, "").trim(),
        text: headerSlice,
        body: [],
      });
    } else if (/^break\b/.test(headerSlice)) {
      stmts.push({ kind: "break", line: startLine, endLine, header: "break", text: headerSlice, body: [] });
    } else if (/^continue\b/.test(headerSlice)) {
      stmts.push({ kind: "continue", line: startLine, endLine, header: "continue", text: headerSlice, body: [] });
    } else if (lang === "java" && /^if\s*\(/.test(headerSlice)) {
      // Single-line Java `if (cond) return x;`
      const openP = headerSlice.indexOf("(");
      const closeP = findMatchingClose(headerSlice, openP, "(", ")");
      const cond = headerSlice.slice(openP + 1, closeP).trim();
      const rest = headerSlice.slice(closeP + 1).trim();
      const inner = rest
        ? parseBraceBody(rest, 0, rest.length, "java")
        : [];
      stmts.push({
        kind: "if",
        line: startLine,
        endLine,
        header: cond,
        text: `if (${cond})`,
        body: inner,
      });
    } else {
      stmts.push({
        kind: "stmt",
        line: startLine,
        endLine,
        header: headerSlice,
        text: headerSlice,
        body: [],
      });
    }

    i = Math.max(end, i + 1);
  }

  return stmts;
}

function stripOuterParens(s: string): string {
  const t = s.trim();
  if (t.startsWith("(") && t.endsWith(")")) {
    if (findMatchingClose(t, 0, "(", ")") === t.length - 1) {
      return t.slice(1, -1).trim();
    }
  }
  return t;
}
