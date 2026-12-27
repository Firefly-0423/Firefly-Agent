import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import test from "node:test";
import { boot } from "./protocol-probe.mjs";

// Each value is synthetic. A fault may apply a write *after* the client exits.
class Isolated {
  kv = new Map();
  file = null;
  next = null;
  deferred = [];
  fault(op, key, when) { this.next = {op, key, when}; }
  effect(op, key, fn) {
    if (this.next?.op !== op || this.next.key !== key) return fn();
    const {when} = this.next;
    this.next = null;
    if (when === "later") this.deferred.push(fn);
    if (when === "after") fn();
    throw Error("SYSTEM_RESULT_UNKNOWN");
  }
  get(key) { return this.effect("get",key,() => structuredClone(this.kv.get(key) ?? null)); }
  set(key,value) { return this.effect("set",key,() => this.kv.set(key,structuredClone(value))); }
  remove(key) { return this.effect("remove",key,() => this.kv.delete(key)); }
  readFile() {
    if (this.file === null) return null;
    return {...JSON.parse(this.file),tag:createHash("sha256").update(this.file).digest("hex")};
  }
  writeFile(run,project) { this.file = JSON.stringify({run,project}); return this.readFile(); }
  releaseDeferred() {
    const tasks = this.deferred.splice(0);
    assert.equal(tasks.length,1);
    tasks[0]();
  }
}
function normal(io,run,project) { const app=boot(io,run); app.stop(project); return app.restored; }

test("normal close restores the project once, not again after an unsealed crash", () => {
  const io = new Isolated();
  assert.equal(normal(io,"one","project-A"),null);
  assert.equal(boot(io,"two").restored,"project-A");
  assert.equal(boot(io,"three").restored,null);
});
test("an in-flight old exit write plus a rolled-back file cannot undo a later revocation", () => {
  const io = new Isolated();
  const a = boot(io,"one");
  io.fault("set","seal","later");
  assert.throws(() => a.stop("project-A"),/SYSTEM_RESULT_UNKNOWN/);
  const staleFile = io.file;
  assert.equal(normal(io,"two",null),null);
  io.releaseDeferred(); io.file=staleFile;
  assert.equal(boot(io,"three").restored,null);
});
test("a failed startup cannot issue grants; even a late startup write cannot revive an old exit", () => {
  const io = new Isolated();
  normal(io,"one","project-A"); const prior=io.file;
  io.fault("set","active","later");
  assert.throws(() => boot(io,"unconfirmed"),/SYSTEM_RESULT_UNKNOWN/);
  normal(io,"two",null); io.releaseDeferred(); io.file=prior;
  assert.equal(boot(io,"three").restored,null);
});
test("a successful system save after irreversible freeze remains valid without a caller ACK", () => {
  const io = new Isolated(); const a=boot(io,"one"); io.fault("set","seal","after");
  assert.throws(() => a.stop("project-A"),/SYSTEM_RESULT_UNKNOWN/);
  assert.throws(() => a.stop("project-B"),/ALREADY_FROZEN/);
  assert.equal(boot(io,"two").restored,"project-A");
});
test("a missing file or altered bytes cannot authorize even with an existing seal", () => {
  for (const file of [null,JSON.stringify({run:"one",project:"project-B"})]) {
    const io = new Isolated(); normal(io,"one","project-A"); io.file=file;
    assert.equal(boot(io,"two").restored,null);
    assert.equal(io.get("seal"),null);
  }
});
test("malformed local state consumes the old seal even if somebody restores a good backup later", () => {
  const io = new Isolated();normal(io,"one","project-A");const old=io.file;
  io.file="{bad";
  assert.equal(boot(io,"two").restored,null);
  assert.equal(io.get("seal"),null);
  io.file=old;
  assert.equal(boot(io,"three").restored,null);
});
test("an unconfirmed consume never publishes a grant; later delete cannot restore one", () => {
  const io = new Isolated();
  normal(io,"one","project-A"); io.fault("remove","seal","later");
  assert.throws(() => boot(io,"two"),/SYSTEM_RESULT_UNKNOWN/);
  io.releaseDeferred();
  assert.equal(boot(io,"three").restored,null);
});
test("credential read errors do not masquerade as a fresh, mutable owner", () => {
  const io = new Isolated();
  normal(io,"one","project-A"); io.fault("get","seal","before");
  assert.throws(() => boot(io,"two"),/SYSTEM_RESULT_UNKNOWN/);
  assert.equal(boot(io,"three").restored,"project-A");
});
