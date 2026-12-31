// The app uses Node classic module resolution. Load the pinned package lazily;
// idle/Chat-only runs without budgeted text must not initialize the encoder.
let ordinary: ((s:string, options:{allowedSpecial:Set<never>;disallowedSpecial:Set<never>})=>number[])|undefined;
function encode(s:string,opts:typeof options):number[] {
  ordinary ??= (require("gpt-tokenizer/encoding/o200k_base") as {encode:NonNullable<typeof ordinary>}).encode;
  return ordinary(s,opts);
}

/** Firefly's pinned accounting unit (not a vendor billing estimate). No heuristic fallback. */
const options={ allowedSpecial:new Set<never>(), disallowedSpecial:new Set<never>() };
const fail=():never=>{throw Error("LOCAL_TOKEN_COUNT_UNAVAILABLE")};
export const countLocalTokens=(value:string):number=>{
  if(Buffer.byteLength(value,"utf8")>8*1024*1024) return fail();
  return encode(value,options).length;
};
