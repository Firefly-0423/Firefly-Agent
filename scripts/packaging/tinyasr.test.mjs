import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { unpackModel, validateCatalog, validateHelper, verifyPayload, releaseFiles } from './tinyasr.mjs';
const catalog=JSON.parse(await readFile(new URL('../../native/tinyasr/model-catalog.json',import.meta.url)));
const hash=b=>createHash('sha256').update(b).digest('hex');
test('only Mandarin and English are bundled, Cantonese has an authenticated on-demand pack',()=>{
  validateCatalog(catalog);
  assert.deepEqual(catalog.packs.filter(p=>p.bundled).map(p=>p.id).sort(), ['en-ru-uk','zh']);
  assert.equal(catalog.packs.find(p=>p.id==='yue').bundled,false);
  assert.equal(catalog.packs.length,38);
  assert.equal(releaseFiles.some(p=>p.endsWith('yue.tzf')),false);
  const bad=structuredClone(catalog);bad.packs[1].url='https://untrusted.invalid/music';assert.throws(()=>validateCatalog(bad));
});
test('gzip input and raw output are verified independently before bytes ship',()=>{
  const raw=Buffer.from('fixture'),gz=gzipSync(raw);
  const model={bytes:gz.length,sha256:hash(gz),rawBytes:raw.length,rawSha256:hash(raw)};
  assert.deepEqual(unpackModel(model,gz),raw);
  assert.throws(()=>unpackModel({...model,bytes:gz.length-1},gz));
  assert.throws(()=>unpackModel({...model,rawSha256:'bad'},gz));
  assert.throws(()=>unpackModel({...model,rawBytes:raw.length-1},gz));
  assert.throws(()=>verifyPayload(Buffer.from('a'),{bytes:1,sha256:'b'}));
});
test('rejects a DLL or non-x64 input, not just an .exe filename',()=>{
  const b=Buffer.alloc(1024);b.write('MZ');b.writeUInt32LE(128,60);b.write('PE\0\0',128);
  b.writeUInt16LE(0x8664,132);b.writeUInt16LE(2,150);b.writeUInt16LE(0x20b,152);
  validateHelper(b);b.writeUInt16LE(0xaa64,132);assert.throws(()=>validateHelper(b));
  b.writeUInt16LE(0x8664,132);b.writeUInt16LE(0x2002,150);assert.throws(()=>validateHelper(b));
});
