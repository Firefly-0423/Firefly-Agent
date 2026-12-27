// One opaque marker per logical attempt. The transport records dispatch without
// calling application code inside the final permission check / fetch boundary.
const sent = new WeakMap<object, {requests:number;failure?:string}>();

export function markSent(attempt?: object): void {
  if (attempt && typeof attempt === "object") sent.set(attempt, {requests:(sent.get(attempt)?.requests??0)+1});
}

export function wasSent(attempt: object): boolean {
  return sent.has(attempt);
}

export function wireRequestCount(attempt:object):number {return sent.get(attempt)?.requests??0;}

// Never carry response bodies or provider-supplied messages across this boundary.
export function noteHttpStatus(attempt: object | undefined, status: number): string | undefined {
  if (!Number.isInteger(status) || status < 400 || status > 599) return undefined;
  const code = `HTTP_${status}`;
  const state=attempt&&sent.get(attempt);if(state)state.failure=code;
  return code;
}

// A retry discards the previous temporary HTTP answer. Keep its physical
// request debit, but do not attribute a later admission refusal to that answer.
export function discardHttpFailureForRetry(attempt?: object): void {
  const state=attempt&&sent.get(attempt);
  if (state) delete state.failure;
}

export function httpFailure(attempt: object): string | undefined {
  return sent.get(attempt)?.failure;
}

// An error-chain number is diagnostic only when this process observed a marked
// request's actual HTTP response. Never infer it from error.message/status.
const observedHttpStatus=Symbol("observed HTTP status");
export function attachWireFailure(error:unknown,attempt?:object):void{
 if(!error||typeof error!=="object"||!attempt)return;
 const code=httpFailure(attempt);
 try{
  Object.defineProperty(error,observedHttpStatus,{value:code?Number(code.slice(5)):undefined,configurable:true});
 }catch{/* Optional metadata cannot change the error or its retry behavior. */}
}
export function verifiedWireHttpStatus(error:unknown):number|undefined{
 if(!error||typeof error!=="object")return undefined;
 try{
  const value=Object.getOwnPropertyDescriptor(error,observedHttpStatus)?.value;
  return typeof value==="number"&&Number.isInteger(value)&&value>=400&&value<=599?value:undefined;
 }catch{return undefined}
}
