import {isRunFailureCode,publicRunFailure} from "../../../shared/run-failure";
import {verifiedWireHttpStatus,httpFailure} from "./wire-attempt";

/** Finite known class/code vocabulary. No provider-controlled identifier or status text. */
const names=new Set(["Error","TypeError","SyntaxError","RangeError","AbortError","TimeoutError","DOMException","AgentRuntimeError","AgentExecutionError",
 "ContextError","TranscriptWriteError","TranscriptPersistenceError","APIError","APIConnectionError","APIConnectionTimeoutError","BadRequestError",
 "AuthenticationError","PermissionDeniedError","NotFoundError","ConflictError","UnprocessableEntityError","RateLimitError","InternalServerError",
 "GoogleGenerativeAIError"]);
const systemCodes=new Set(["ECONNRESET","ECONNREFUSED","ECONNABORTED","ETIMEDOUT","ENETUNREACH","EHOSTUNREACH","EPIPE","ENOTFOUND","EAI_AGAIN",
 "EACCES","EPERM","ENOENT","ENOTDIR","EISDIR","ESRCH","EEXIST","EBADF","EBUSY","ENOSPC","EMFILE","ENFILE","EADDRINUSE","EADDRNOTAVAIL",
 "ERR_SOCKET_CLOSED","UND_ERR_CONNECT_TIMEOUT","UND_ERR_SOCKET","UND_ERR_HEADERS_TIMEOUT","UND_ERR_BODY_TIMEOUT","UND_ERR_ABORTED"]);
export function causeCodes(error:unknown):string {
 const parts:string[]=[];
 const seen=new Set<object>();
 for(let cause=error,depth=0;cause&&typeof cause==="object"&&depth<6&&!seen.has(cause);depth++){
  seen.add(cause);
  try{
   const {name,code}=cause as {name?:unknown;code?:unknown};
   const status=verifiedWireHttpStatus(cause);
   const label=[typeof name==="string"&&names.has(name)?name:undefined,
    status??(isRunFailureCode(code)||typeof code==="string"&&systemCodes.has(code)?code:undefined)].filter(v=>v!==undefined).join(":");
   if(label)parts.push(label);
   cause=(cause as {cause?:unknown}).cause;
  }catch{break}
 }
 return parts.join(" <- ");
}

/** Model telemetry keeps a finite public class or a status from its actual wire marker.
 * Do not pass a provider Error (or its arbitrary code/name) to the persistent sanitizer. */
export function modelDiagnosticErrorType(error:unknown,attempt?:object):string {
 try{return (attempt?httpFailure(attempt):undefined)??publicRunFailure(error,"model").code}
 catch{return "E_MODEL_REQUEST_FAILED"}
}
