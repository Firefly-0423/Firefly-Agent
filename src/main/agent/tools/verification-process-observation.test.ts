import { EventEmitter } from "node:events";
import { describe, it, expect, vi } from "vitest";
vi.mock("cross-spawn", () => ({ default: vi.fn() }));
import spawn from "cross-spawn";
import { VerificationRunner, type VerificationStep, type VerificationProcessObservation } from "./verification-runner";

const step: VerificationStep = { type:"test", id:"fixture", packageRoot:process.cwd(), cwd:process.cwd(), executable:"fixture", args:[], source:"vitest", trust:"builtin" };
function setup() {
  const child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),kill:vi.fn(),killed:false});
  vi.mocked(spawn).mockReset().mockReturnValue(child as never);
  const events:VerificationProcessObservation[]=[];
  const onProcess=(event:VerificationProcessObservation)=>{events.push(event)};
  return {child,events,onProcess};
}
describe("bounded host observations at the real runner boundary",()=>{
  it("emits nothing on dispatch; actual OS spawn, then close, do not include any output or argv",async()=>{
    const {child,events,onProcess}=setup();
    const run=new VerificationRunner().runStep(step,{permissionLevel:"full",onProcess});
    expect(events).toEqual([]);
    child.emit("spawn");child.stdout.emit("data","non-evidence");child.emit("close",0,null);
    await run;
    expect(events).toEqual([{type:"started"},{type:"closed",exitCode:0,signalExit:false,timedOut:false,cancelled:false}]);
  });
  it("latches cancellation over a subsequent clean exit and never publishes a second terminal fact",async()=>{
    const {child,events,onProcess}=setup(),abort=new AbortController();
    const run=new VerificationRunner().runStep(step,{permissionLevel:"full",signal:abort.signal,onProcess});
    child.emit("spawn");abort.abort();child.emit("close",0,null);child.emit("close",0,null);await run;
    expect(events).toEqual([{type:"started"},{type:"closed",exitCode:0,signalExit:false,timedOut:false,cancelled:true}]);
  });
  it("timeout stays visible independently of zero exit",async()=>{
    vi.useFakeTimers();
    try {
      const {child,events,onProcess}=setup();
      const run=new VerificationRunner().runStep(step,{permissionLevel:"full",defaultTimeoutMs:1,onProcess});
      child.emit("spawn");await vi.advanceTimersByTimeAsync(2);child.emit("close",0,null);await run;
      expect(events).toEqual([{type:"started"},{type:"closed",exitCode:0,signalExit:false,timedOut:true,cancelled:false}]);
    } finally {vi.useRealTimers()}
  });
  it("does not mistake a pre-spawn OS error or a following close for an exit-0 process",async()=>{
    const {child,events,onProcess}=setup(); const run=new VerificationRunner().runStep(step,{permissionLevel:"full",onProcess});
    child.emit("error",new Error("ENOENT"));child.emit("close",0,null);await run;
    expect(events).toEqual([{type:"failed_to_start"}]);
  });
  it("a failure in the observer never changes the command result or authorizes a denied command",async()=>{
    const {child}=setup(),onProcess=vi.fn(()=>{throw Error("observation unavailable")});
    const runner=new VerificationRunner();const run=runner.runStep(step,{permissionLevel:"full",onProcess});
    child.emit("spawn");child.emit("close",0,null);expect((await run).exitCode).toBe(0);expect(onProcess).toHaveBeenCalled();
    const denied=await runner.runStep({...step,trust:"custom"},{permissionLevel:"per-action",onProcess});
    expect(denied.skipped).toBe(true);expect(spawn).toHaveBeenCalledTimes(1);
  });
});
