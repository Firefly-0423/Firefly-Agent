type Row = Record<string, unknown>;
export function asRecord(text: unknown): Row | undefined {
  if (typeof text !== "string") return;
  try {
    const row: unknown = JSON.parse(text);
    return row && typeof row === "object" && !Array.isArray(row) ? row as Row : undefined;
  } catch { return; }
}

/** Fit only eligible payload fields. Preserve the host's outcome, trust label,
 * reference and coordinates. Page content must always be an exact source prefix. */
export function toolReceiptEnvelope(raw: string) {
  const parsed = asRecord(raw);
  if (!parsed || typeof parsed.outcome !== "string" || typeof parsed.tool !== "string") return;
  const row: Row = parsed;
  const points = new Map<string,string[]>();
  let size = 0;
  function transform(limit: number, track: boolean): string {
    let remaining = limit;
    function take(text: string, inlineNotice: boolean): string {
      let chars = points.get(text);
      if (!chars) { chars = Array.from(text); points.set(text, chars); }
      if (track) size += chars.length;
      if (remaining >= chars.length) { remaining -= chars.length; return text; }
      const kept = remaining; remaining = 0;
      return kept ? chars.slice(0, kept).join("") + (inlineNotice ? "[tool output omitted]" : "") : "";
    }
    function page(source: Row): Row {
      const out = {...source};
      if (typeof source.content === "string") {
        const visible = take(source.content, false);
        out.content = visible;
        if (visible !== source.content) {
          if (typeof source.byteOffset === "number" && Number.isSafeInteger(source.byteOffset)) {
            out.nextByteOffset = source.byteOffset + Buffer.byteLength(visible, "utf8");
          } else if (typeof source.offset === "number" && Number.isSafeInteger(source.offset)) {
            out.nextOffset = source.offset + Array.from(visible).length;
          } else { throw Error("E_RECEIPT_BUDGET_UNPROVABLE"); }
          out.receiptBudgetTruncated = true;
        }
      }
      if (Array.isArray(source.matches)) {
        out.matches = source.matches.map(match => {
          if (typeof match?.preview !== "string") return match;
          const preview = take(match.preview, false);
          if (preview !== match.preview) out.receiptBudgetTruncated = true;
          return { ...match, preview };
        });
      }
      return out;
    }
    if (row.tool === "load_artifact" && typeof row.content === "string" && typeof row.artifactRef === "string")
      return JSON.stringify(page(row));
    const out = { ...row };
    for (const key of ["output", "content", "message", "preview"]) {
      const value = row[key]; if (typeof value !== "string") continue;
      const nested = key === "output" ? asRecord(value) : undefined;
      if (nested && (typeof nested.resultRef === "string" || typeof nested.artifactRef === "string")) {
        out[key] = JSON.stringify(page(nested));
      } else { out[key] = take(value, true); }
    }
    return JSON.stringify(out);
  }
  const minimum = transform(0, true);
  return { size, minimum, renderPrefix: (n: number) => transform(n, false) };
}
