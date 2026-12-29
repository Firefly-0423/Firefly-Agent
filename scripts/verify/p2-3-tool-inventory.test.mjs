import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const file = fileURLToPath(new URL("./p2-3-tool-inventory.mjs", import.meta.url));
const report = JSON.parse(execFileSync(process.execPath,[file],{encoding:"utf8"}));
test("distinguishes fixed host tools and conditional slots from fixtures, provider views, and dynamic registrations", () => {
  const rows=report.rows, has=(id,kind)=>rows.some(r=>r.name===id && r.kind===kind);
  for (const id of ["read_file","delegate_agent","read_tool_result","computer_use_desktop"]) assert.ok(has(id,"host"),id);
  for (const id of ["mcp_load_schema","mcp_call_tool","mcp_search_tools"]) assert.ok(has(id,"slot"),id);
  assert.ok(rows.some(r=>r.name==="lookup_inventory" && r.kind==="fixture"));
  for (const source of ["mcp-adapter.ts","tool-service.ts"]) assert.ok(rows.some(r=>r.source.endsWith(source)&&r.kind==="external"));
  assert.ok(rows.some(r=>r.kind==="wire"));
});
test("includes named protocol fields, aliases, output and error evidence for every static row", () => {
  for (const r of report.rows.filter(r=>["host","slot"].includes(r.kind))) {
    for (const dim of ["namespace","verbs","parameters","output","errors"]) assert.ok(r.audit[dim],r.name+" "+dim);
  }
  for (const retired of ["invoke_skill", "read_skill_reference"]) assert.ok(!report.rows.some(r => r.name === retired && r.kind === "host"));
  const mcp=report.rows.find(r=>r.name==="install_mcp_server"); assert.ok(mcp.fields.includes("serverId") && mcp.fields.includes("id"));
  assert.equal(report.unexpectedFixedNameCollisions.length,0);
});
