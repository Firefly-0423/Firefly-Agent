import { mkdtemp, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FileToolOutputStore } from "./file-tool-output-store";
import { ephemeralConversations } from "../../../base/storage/ephemeral-conversations";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "firefly-artifact-")); });
afterEach(async () => { ephemeralConversations.release("private"); await rm(root, { recursive: true, force: true }); });
const input = { conversationId: "one", runId: "run", toolCallId: "call", toolName: "read_file", outcome: "success" as const,
  truncatedForModel: false, output: "x".repeat(4094) + "你😀尾" + "z".repeat(10000) };

it("writes only large bodies as session-local artifacts and preserves the legacy reader", async () => {
  const store = new FileToolOutputStore(root);
  const small = await store.put({ ...input, toolCallId: "inline", output: "x".repeat(4096) });
  expect(small.artifactRef).toBeUndefined();
  const ref = await store.put(input);
  expect(ref.artifactRef).toMatch(/^artifact:\/\/v1\/[0-9a-f]{64}$/u);
  const [key] = await readdir(join(root, ".firefly", "sessions"));
  expect(await readdir(join(root, ".firefly", "sessions", key, "artifacts"))).toEqual([ref.recordId + ".utf8"]);
  expect(await store.read({ conversationId: "one", resultRef: ref.resultRef, offset: 4094, length: 2 }))
    .toMatchObject({ content: "你😀" });
  expect(await store.readArtifact({ conversationId: "one", artifactRef: ref.artifactRef!, byteOffset: 4094, length: 7 }))
    .toMatchObject({ content: "你😀", nextByteOffset: 4101 });
  await store.deleteConversation("one");
  expect(await store.readArtifact({ conversationId: "one", artifactRef: ref.artifactRef!, byteOffset: 0, length: 32 })).toBeNull();
  expect(await readdir(join(root, ".firefly", "sessions"))).toEqual([]);
});

it("rejects other sessions, parents or sibling owners and detects corruption in the requested block", async () => {
  const store = new FileToolOutputStore(root);
  const ref = await store.put({ ...input, ownerSessionId: "child" });
  const page = { artifactRef: ref.artifactRef!, byteOffset: 8000, length: 32 };
  for (const acl of [{ conversationId: "elsewhere", ownerSessionId: "child" }, { conversationId: "one" }, { conversationId: "one", ownerSessionId: "other" }])
    expect(await store.readArtifact({ ...page, ...acl })).toBeNull();
  expect(await store.readArtifact({ ...page, conversationId: "one", ownerSessionId: "child" })).not.toBeNull();
  for (const ownerSessionId of [undefined,"other","child"]) {
    expect(await store.read({conversationId:"one",ownerSessionId,resultRef:ref.resultRef,offset:0,length:20,forModel:true})).toBeNull();
    expect(await store.find({conversationId:"one",ownerSessionId,resultRef:ref.resultRef,query:"你",forModel:true})).toBeNull();
  }
  const [key] = await readdir(join(root, ".firefly", "sessions"));
  const f = await open(join(root, ".firefly", "sessions", key, "artifacts", ref.recordId + ".utf8"), "r+");
  try { await f.write(Buffer.from("Z"), 0, 1, 8008); } finally { await f.close(); }
  await expect(store.readArtifact({ ...page, conversationId: "one", ownerSessionId: "child" })).rejects.toThrow("ARTIFACT_BLOCK_MISMATCH");
});

it("keeps legacy model reads owner-scoped, including strict and temporary routes", async () => {
  const store = new FileToolOutputStore(root);
  const temporary = "private-legacy-owner";
  ephemeralConversations.mark(temporary);
  try {
    for (const conversationId of ["one", temporary]) {
      const options = { ...input, conversationId, artifactPaging: false };
      const child = await store.put({ ...options, ownerSessionId: "child" });
      const parent = await store.put({ ...options, toolCallId: "parent" });
      for (const own of [{ resultRef: child.resultRef, ownerSessionId: "child" }, { resultRef: parent.resultRef }]) {
        expect(await store.read({ ...own, conversationId, offset: 4094, length: 2, forModel: true }))
          .toMatchObject({ content: "你😀" });
        expect((await store.find({ ...own, conversationId, query: "你", forModel: true }))?.matches)
          .toMatchObject([{ offset: 4094 }]);
      }
      for (const scope of [{ conversationId }, { conversationId, ownerSessionId: "sibling" },
        { conversationId: "another", ownerSessionId: "child" }]) {
        const request = { ...scope, resultRef: child.resultRef, forModel: true };
        expect(await store.read({ ...request, offset: 4094, length: 2 })).toBeNull();
        expect(await store.find({ ...request, query: "你" })).toBeNull();
      }
    }
  } finally {
    await store.deleteConversation(temporary);
    ephemeralConversations.release(temporary);
  }
});

it("never writes transient conversations and releases their snapshots on delete", async () => {
  const store = new FileToolOutputStore(root);
  ephemeralConversations.mark("private");
  const ref = await store.put({ ...input, conversationId: "private" });
  expect(await readdir(root)).toEqual([]);
  const page = { artifactRef: ref.artifactRef!, conversationId: "private", byteOffset: 4094, length: 7 };
  expect(await store.readArtifact(page)).toMatchObject({ content: "你😀" });
  await store.deleteConversation("private");
  expect(await store.readArtifact(page)).toBeNull();
  expect(await readdir(root)).toEqual([]);
});

it("denies each model page of a credential-shaped artifact even when the field straddles two pages", async () => {
  const store = new FileToolOutputStore(root);
  const synthetic = "fake-artifact-credential-value";
  const output = "x".repeat(4087) + "\napi_key=" + synthetic + "\nordinary tail".repeat(500);
  const ref = await store.put({...input,output});
  expect(ref.artifactRef).toBeTruthy();
  for (const byteOffset of [0,4080,4096,4120]) {
    expect(await store.readArtifact({artifactRef:ref.artifactRef!,conversationId:"one",byteOffset,length:32})).toBeNull();
  }
  const raw = await store.read({resultRef:ref.resultRef,conversationId:"one",offset:4088,length:60});
  expect(raw?.content).toContain(synthetic);
  const legacy = await store.put({...input,toolCallId:"explicit-legacy",artifactPaging:false});
  expect(legacy.artifactRef).toBeUndefined();
});
