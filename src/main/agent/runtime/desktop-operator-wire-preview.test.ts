import { DESKTOP_OPERATOR_MAX_WINDOW, createDesktopOperatorWindow } from "./desktop-operator-window";
import { expect, it, vi } from "vitest";
import type { ChatMessage } from "../../model/providers/types";

const serialize = (messages: readonly ChatMessage[], maxOutput: number) => JSON.stringify({messages, maxOutput});
const makeWindow = (preview?: (png: Buffer) => Iterable<{ png: Buffer; width: number; height: number }>) =>
  createDesktopOperatorWindow({ objective: "Click the purple synthetic light", doneWhen: "One receipt",
    modelContextWindow: 65_536, maxOutputTokens: 256, signal: new AbortController().signal,
    stillAuthorized: () => true, preview });
const huge = (valid = () => true) => ({ snapshotId: "synthetic-full-frame", png: Buffer.alloc(70_000, 1), width: 1600, height: 900, valid });

it("fits a full-frame preview under the unchanged hard limit and maps only current preview coordinates back to the original frame", () => {
  const encoded = Buffer.alloc(24_000, 2);
  const preview = vi.fn(() => [{png: Buffer.alloc(60_000, 3), width: 960, height: 540}, {png: encoded, width: 800, height: 450}]);
  const lane = makeWindow(preview);
  lane.observe({ snapshotId: "older", png: Buffer.from("unused frame"), valid: () => true });
  const frame = huge();
  expect(lane.observe(frame)).toBe(true);
  const wanted = encoded.toString("base64");
  const job = lane.prepare(serialize);
  expect(job.frameCount).toBe(1);
  expect(job.latestSnapshotId).toBe(frame.snapshotId);
  expect(job.body).toContain(wanted);
  expect(job.body).not.toContain(Buffer.from("unused frame").toString("base64"));
  expect(job.conservativeTokens).toBe(Buffer.byteLength(job.body) + 256 + 256);
  expect(job.conservativeTokens).toBeLessThanOrEqual(DESKTOP_OPERATOR_MAX_WINDOW);
  expect(job.toOriginalPoint(0, 0)).toEqual({x: 0, y: 0});
  expect(job.toOriginalPoint(799, 449)).toEqual({x: 1599, y: 899});
  expect(job.toOriginalPoint(400, 225)).toEqual({x: 801, y: 451});
  expect(() => job.toOriginalPoint(800, 449)).toThrow("DESKTOP_OPERATOR_REPLY_INVALID");
  expect(encoded.every(x => x === 0)).toBe(true);
  expect(frame.png.every(x => x === 1)).toBe(true);
  lane.observe({ snapshotId: "replacement", png: Buffer.from("new frame"), valid: () => true });
  expect(() => job.toOriginalPoint(0, 0)).toThrow("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
});

it("does not serialize a downsample when the immutable target lease dies inside the reduction", () => {
  let live = true;
  const encoded = Buffer.alloc(20_000, 3);
  const lane = makeWindow(() => {live = false; return [{png:encoded, width: 800, height: 450}];});
  lane.observe(huge(() => live));
  const wire = vi.fn(serialize);
  expect(() => lane.prepare(wire)).toThrow("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
  expect(wire.mock.calls.flatMap(([messages]) => messages).every(message => !JSON.stringify(message).includes("AwMD"))).toBe(true);
  expect(encoded.every(x => x === 0)).toBe(true);
});

it("keeps admissible original frames without invoking the preview path", () => {
  const preview = vi.fn(() => []);
  const lane = makeWindow(preview);
  const raw = Buffer.from("current native pixels");
  lane.observe({ snapshotId:"ok", png:raw, width:1600, height:900, valid:()=>true });
  const job=lane.prepare(serialize);
  expect(job.body).toContain(raw.toString("base64"));
  expect(preview).not.toHaveBeenCalled();
  expect(job.toOriginalPoint(100, 201)).toEqual({x:100,y:201});
});

it("explains a hard-window rejection through dimension and byte counts only", () => {
  const png = Buffer.alloc(58_000, 15);
  const lane = makeWindow(() => [{png, width:512, height:288}]);
  lane.observe({...huge(),snapshotId:"SYNTHETIC_PRIVATE_METADATA"});
  let rejected: unknown;
  try { lane.prepare(serialize); } catch (failure) { rejected = failure; }
  expect(rejected).toMatchObject({ message:"DESKTOP_OPERATOR_WINDOW_EXCEEDED", measurements:{
    limit: 65_536, attempts:[
      {kind:"original",width:1600,height:900,frames:1,imageBytes:70_000,bodyBytes:expect.any(Number), envelopeBytes:expect.any(Number),total:expect.any(Number)},
      {kind:"preview",width:512,height:288,frames:1,imageBytes:58_000,bodyBytes:expect.any(Number),envelopeBytes:expect.any(Number),total:expect.any(Number)},
    ], previewsGenerated:1,
  } });
  const record = JSON.stringify(rejected);
  expect(record).not.toMatch(/SYNTHETIC_PRIVATE_METADATA|Click the purple synthetic light|data:image|Dw8PDw8P/);
  expect(png.every(x=>x===0)).toBe(true);
});
