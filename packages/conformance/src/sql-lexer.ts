export type Dialect = "pg" | "sqlite";
export type Token = {
  kind: "word" | "quoted" | "literal" | "parameter" | "symbol";
  text: string;
  start: number;
  end: number;
};
export type Group = { kind: "group"; start: number; end: number; items: Part[] };
export type Part = Token | Group;

// Retain exact source spans. Only unquoted words participate in clause recognition.
export function lex(sql: string, dialect: Dialect): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < sql.length) {
    const start = i;
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (sql.startsWith("--", i)) {
      while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") i++;
      // Snapshot batches delimit statements with parameter metadata instead of semicolons.
      if (sql.startsWith("-- Parameters:", start) && tokens.length && key(tokens.at(-1)) !== ";")
        tokens.push({ kind: "symbol", text: ";", start, end: start });
      continue;
    }
    if (sql.startsWith("/*", i)) {
      let depth = 1;
      i += 2;
      while (depth && i < sql.length) {
        if (dialect === "pg" && sql.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (sql.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else i++;
      }
      if (depth) throw new SyntaxError("Unterminated comment at " + start);
      continue;
    }
    let kind: Token["kind"] = "symbol";
    const dollar =
      dialect === "pg" && ch === "$" ? /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i))?.[0] : undefined;
    if (dollar) {
      const end = sql.indexOf(dollar, i + dollar.length);
      if (end < 0) throw new SyntaxError("Unterminated dollar string at " + start);
      i = end + dollar.length;
      kind = "literal";
    } else if (
      ch === "'" ||
      ch === '"' ||
      (dialect === "sqlite" && (ch === "[" || ch.charCodeAt(0) === 96))
    ) {
      const close = ch === "[" ? "]" : ch;
      const escaped =
        dialect === "pg" &&
        ch === "'" &&
        /[eE]/.test(sql[i - 1] ?? "") &&
        !/[\w$]/.test(sql[i - 2] ?? "");
      i++;
      while (i < sql.length) {
        if (escaped && sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] !== close) {
          i++;
          continue;
        }
        if (close !== "]" && sql[i + 1] === close) {
          i += 2;
          continue;
        }
        break;
      }
      if (i >= sql.length) throw new SyntaxError("Unterminated quote at " + start);
      i++;
      kind = ch === "'" ? "literal" : "quoted";
    } else if (
      (ch === "$" && dialect === "pg" && /\d/.test(sql[i + 1] ?? "")) ||
      (ch === "?" && dialect === "sqlite")
    ) {
      i++;
      while (i < sql.length && /\d/.test(sql[i])) i++;
      const index = sql.slice(start + 1, i);
      if (index && (!Number.isSafeInteger(Number(index)) || Number(index) < 1))
        throw new SyntaxError("Invalid parameter at " + start);
      kind = "parameter";
    } else if (/[a-zA-Z_\u0080-\uffff]/.test(ch)) {
      i++;
      while (i < sql.length && /[\w$\u0080-\uffff]/.test(sql[i])) i++;
      kind = "word";
    } else if (/\d/.test(ch)) {
      i++;
      while (i < sql.length && /[\d.]/.test(sql[i])) i++;
      kind = "literal";
    } else {
      const operator = ["#>>", "->>", "::", "<>", "!=", "<=", ">=", "||", "->", "#>", "=="].find(
        (s) => sql.startsWith(s, i),
      );
      i += operator?.length ?? 1;
    }
    tokens.push({ kind, text: sql.slice(start, i), start, end: i });
  }
  return tokens;
}

export function key(part: Part | undefined) {
  if (part?.kind === "word") return part.text.toUpperCase();
  return part?.kind === "symbol" ? part.text : "";
}

export function identifier(part: Part | undefined) {
  if (part?.kind === "word") return part.text.toLowerCase();
  if (part?.kind === "quoted") {
    const quote = part.text[0];
    return part.text.slice(1, -1).replaceAll(quote + quote, quote);
  }
  return undefined;
}

// Parentheses delimit expression lists, subqueries and source aliases before clause parsing.
export function group(tokens: Token[]): Part[] {
  const root: Part[] = [];
  const stack: Group[] = [];
  for (const token of tokens) {
    const items = stack.at(-1)?.items ?? root;
    if (key(token) === "(") {
      const nested: Group = { kind: "group", start: token.start, end: token.end, items: [] };
      items.push(nested);
      stack.push(nested);
    } else if (key(token) === ")") {
      const nested = stack.pop();
      if (!nested) throw new SyntaxError("Unexpected ) at " + token.start);
      nested.end = token.end;
    } else items.push(token);
  }
  if (stack.length) throw new SyntaxError("Unclosed ( at " + stack.at(-1)!.start);
  return root;
}
