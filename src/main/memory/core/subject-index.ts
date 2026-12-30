import {createHmac,hkdfSync} from "node:crypto";
/** Existing opaque lookup index; do not retain the raw subject for a forgotten fact. */
export function subjectIndex(key:Uint8Array,subject:string):Buffer{
  const derived=Buffer.from(hkdfSync("sha256",key,Buffer.alloc(0),"FireflyMemorySubjectIndex-v1",32));
  try{return createHmac("sha256",derived).update(subject,"utf8").digest()}finally{derived.fill(0)}
 }
