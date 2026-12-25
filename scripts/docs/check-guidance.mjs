import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A small offline check for the two root indexes. Use ordinary inline Markdown
// links and stable, explicit HTML id/name anchors in these maintained indexes.
const limits = new Map([["AGENTS.md", 4096], ["FIREFLY.md", 22528]]);
const utf8 = new TextDecoder("utf-8", { fatal: true });

// Resolve one segment at a time: Windows existence checks alone accept wrong
// casing. Never follow a junction/symlink to inspect a linked file or anchor.
function localFile(root, name) {
  let current = root;
  for (const part of name.split("/")) {
    const entry = readdirSync(current, { withFileTypes: true }).find(e => e.name === part);
    if (!entry || !(entry.isFile() || entry.isDirectory())) return null;
    current = join(current, part);
    if (entry.isFile() && current !== join(root, ...name.split("/"))) return null;
  }
  return lstatSync(current).isFile() ? current : null;
}

function linkTargets(text) {
  return Array.from(text.matchAll(/\[[^\]\r\n]*\]\(([^)\r\n]*)\)/g), m => m[1]);
}

export function checkGuidance(root) {
  const errors = [], softOver = [], anchors = new Map();
  let totalBytes = 0;
  for (const [file, soft] of limits) {
    if (!readdirSync(root).includes(file)) { errors.push("FILE_MISSING:" + file); continue; }
    const path = join(root, file);
    if (!lstatSync(path).isFile()) { errors.push("FILE_NOT_REGULAR:" + file); continue; }
    const bytes = readFileSync(path);
    totalBytes += bytes.byteLength;
    if (bytes.byteLength > soft) softOver.push(file);
    let text;
    try { text = utf8.decode(bytes); }
    catch { errors.push("INVALID_UTF8:" + file); continue; }
    const targets = linkTargets(text);
    const prose = text.replace(/\]\([^)\r\n]*\)/g, "]()");
    if (/\b(?:https?|notion|file):\/\//i.test(prose)) errors.push("EXTERNAL_REFERENCE:" + file);
    if (file === "AGENTS.md" && !targets.includes("FIREFLY.md")) errors.push("CANONICAL_LINK_MISSING");
    for (const ref of targets) {
      const [relative, anchor, ...extra] = ref.split("#");
      // Reject ambiguous/non-local syntax without echoing possibly private URLs.
      if (!/^[A-Za-z0-9_./-]*$/.test(relative) || extra.length || (anchor !== undefined && !/^[a-z0-9-]+$/.test(anchor))
          || (relative && relative.split("/").some(s => !s || s === "." || s === "..")) || !ref) {
        errors.push("LINK_NOT_LOCAL:" + file); continue;
      }
      const destination = localFile(root, relative || file);
      if (!destination) { errors.push("LINK_PATH:" + file + ":" + relative); continue; }
      if (!anchor) continue;
      if (!anchors.has(destination)) anchors.set(destination,
        new Set(Array.from(readFileSync(destination, "utf8").matchAll(/<a (?:id|name)="([a-z0-9-]+)"><\/a>/g), m => m[1])));
      if (!anchors.get(destination).has(anchor)) errors.push("LINK_ANCHOR:" + file + ":" + ref);
    }
  }
  if (totalBytes > 32768) errors.push("SIZE_LIMIT");
  return { totalBytes, softOver, errors };
}
