// A boundary scanner, not a PowerShell parser. Unknown headers retain the old position-zero behavior.
type Token = { kind: "word" | "string" | "group" | "separator" | "comment" | "other"; text: string; start: number; end: number };

function tokenize(source: string): Token[] | undefined {
  const tokens: Token[] = [];
  const stack: string[] = [];
  const closing: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  let groupStart = 0;
  let i = 0;
  const emit = (kind: Token["kind"], start: number) => {
    if (stack.length === 0) tokens.push({ kind, text: source.slice(start, i), start, end: i });
  };
  while (i < source.length) {
    const start = i;
    const ch = source[i];
    if (ch === "`") {
      if (++i === source.length) return undefined;
      const continuation = /[\r\n]/.test(source[i]);
      i += source[i] === "\r" && source[i + 1] === "\n" ? 2 : 1;
      if (!continuation) emit("other", start);
      continue;
    }
    if (source.startsWith("<#", i)) {
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        if (source.startsWith("<#", i)) { depth++; i += 2; }
        else if (source.startsWith("#>", i)) { depth--; i += 2; }
        else i++;
      }
      if (depth !== 0) return undefined;
      emit("comment", start);
      continue;
    }
    if (ch === "#") {
      while (i < source.length && !/[\r\n]/.test(source[i])) i++;
      emit("comment", start);
      continue;
    }
    if (ch === "@" && /['"]/.test(source[i + 1] ?? "") && /^@['"][ \t]*\r?\n/.test(source.slice(i))) {
      const quote = source[i + 1];
      i = source.indexOf("\n", i) + 1;
      let closed = false;
      while (i < source.length) {
        if ((i === 0 || source[i - 1] === "\n") && source.startsWith(`${quote}@`, i)) {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return undefined;
      emit("string", start);
      continue;
    }
    if (ch === "'" || ch === '"') {
      i++;
      let closed = false;
      while (i < source.length) {
        if (ch === '"' && source[i] === "`") { i += 2; continue; }
        if (source[i] === ch) {
          if (source[i + 1] === ch) { i += 2; continue; }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return undefined;
      emit("string", start);
      continue;
    }
    if (ch in closing) {
      if (stack.length === 0) groupStart = i;
      stack.push(closing[ch]);
      i++;
      continue;
    }
    if (/[)\]}]/.test(ch)) {
      if (stack.pop() !== ch) return undefined;
      i++;
      emit("group", groupStart);
      continue;
    }
    if (/[\r\n;]/.test(ch)) { i++; emit("separator", start); continue; }
    if (/\s/.test(ch)) { i++; continue; }
    if (/[\p{L}\p{N}_.:-]/u.test(ch)) {
      while (i < source.length && /[\p{L}\p{N}_.:-]/u.test(source[i])) i++;
      emit("word", start);
      continue;
    }
    i++;
    emit("other", start);
  }
  return stack.length === 0 ? tokens : undefined;
}

const blockOrder = ["dynamicparam", "begin", "process", "end", "clean"];

// EOF terminates a using statement, but the inserted next statement then needs its own separator.
type Insertion = number | { position: number; separator: "\n" } | { positions: number[] };

function findInsertion(command: string): Insertion {
  const tokens = tokenize(command);
  if (!tokens) return 0;
  let i = 0;
  const skipTrivia = () => {
    while (tokens[i]?.kind === "separator" || tokens[i]?.kind === "comment") i++;
  };
  const word = (value: string) => tokens[i]?.kind === "word" && tokens[i].text.toLowerCase() === value;
  skipTrivia();
  let hasHeader = false;
  while (word("using")) {
    const statement: Token[] = [];
    while (i < tokens.length && tokens[i].kind !== "separator") {
      if (tokens[i].kind !== "comment") statement.push(tokens[i]);
      i++;
    }
    const kind = statement[1]?.text.toLowerCase();
    const argument = statement[2];
    if (!argument) return 0;
    if (kind === "namespace") {
      if (statement.length !== 3 || argument.kind !== "word" || !/^[\p{L}_][\p{L}\p{N}_.]*$/u.test(argument.text)) return 0;
    } else if (kind === "module" || kind === "assembly") {
      const path = command.slice(argument.start, statement.at(-1)!.end);
      const simple = (statement.length === 3 && argument.kind === "string") || /^[\p{L}\p{N}_./\\:-]+$/u.test(path);
      const moduleSpec = kind === "module" && statement.length === 4 && argument.text === "@" && statement[3].text.startsWith("{");
      if (!simple && !moduleSpec) return 0;
    } else return 0;
    if (i === tokens.length) return { position: command.length, separator: "\n" };
    hasHeader = true;
    skipTrivia();
  }
  const bodyStart = i;
  let hasAttributes = false;
  while (tokens[i]?.kind === "group" && tokens[i].text.startsWith("[")) {
    hasAttributes = true;
    i++;
    skipTrivia();
  }
  if (word("param")) {
    i++;
    skipTrivia();
    if (tokens[i]?.kind !== "group" || !tokens[i].text.startsWith("(")) return 0;
    i++;
    hasHeader = true;
    skipTrivia();
  } else if (hasAttributes) return hasHeader ? tokens[bodyStart].start : 0;

  if (tokens[i]?.kind === "word" && blockOrder.includes(tokens[i].text.toLowerCase())) {
    const blocks = new Map<string, number>();
    while (i < tokens.length) {
      const name = tokens[i].text.toLowerCase();
      if (tokens[i].kind !== "word" || !blockOrder.includes(name) || blocks.has(name)) return 0;
      i++;
      skipTrivia();
      if (tokens[i]?.kind !== "group" || !tokens[i].text.startsWith("{")) return 0;
      blocks.set(name, tokens[i].start + 1);
      i++;
      skipTrivia();
    }
    // Which blocks run depends on the call: process is skipped without pipeline input, so set the encoding at the
    // start of every named block. Setting it again is harmless.
    return { positions: [...blocks.values()].sort((a, b) => a - b) };
  }
  if (!hasHeader) return 0;
  if (tokens[i]) return tokens[i].start;
  // Do not append inside an unterminated line comment at EOF.
  const last = tokens.at(-1);
  return last?.kind === "comment" && last.text.startsWith("#") ? last.start : command.length;
}

/** Ascending offsets; slicing at them never changes, drops or reorders user text. */
export function powershellPreamblePositions(command: string): number[] {
  const insertion = findInsertion(command);
  if (typeof insertion === "number") return [insertion];
  return "positions" in insertion ? insertion.positions : [insertion.position];
}

export function insertPowershellPreamble(command: string, preamble: string): string {
  const insertion = findInsertion(command);
  if (typeof insertion !== "number" && "separator" in insertion) {
    return command.slice(0, insertion.position) + insertion.separator + preamble + command.slice(insertion.position);
  }
  let out = "";
  let from = 0;
  for (const position of powershellPreamblePositions(command)) {
    out += command.slice(from, position) + preamble;
    from = position;
  }
  return out + command.slice(from);
}
