import { describe, expect, it } from "vitest";
import { LiveChildControls } from "./live-child-controls";

const parent = {parentSessionId:"p", workspaceRoot:"A", parentFileAccessLevel:"per-action" as const};
const key = {taskId:"task",childRunId:"run"};
const info = {...key,...parent,description:"inspect",agentId:"research",modelProfileId:"m",fileAccessLevel:"read-only" as const};
const profileKnown = (id:string) => id === "m" || id === "n";
describe("live child control surface", () => {
  it("tracks only actual executions, counts real steps, keeps the latest terminal view without exposing private observations", () => {
    const controls = new LiveChildControls();
    expect(() => controls.status(parent,key)).toThrow();
    const entry = controls.start(info,profileKnown);
    entry.observe({kind:"round",phase:"start"});entry.observe({kind:"tool",phase:"start",toolName:"read_file",toolCallId:"r"});
    entry.todos([{status:"completed"},{status:"pending"}]);
    expect(controls.status(parent,key)).toMatchObject({taskId:"task",childRunId:"run",status:"running",progress:{rounds:1,tools:1,completedTodos:1,totalTodos:2,stage:"tools",activeTools:["read_file"]}});
    expect(() => controls.status({...parent,parentSessionId:"sibling"},key)).toThrow();
    expect(() => controls.status({...parent,workspaceRoot:"B"},key)).toThrow();
    entry.observe({kind:"tool",phase:"end",toolCallId:"r"});
    expect(controls.status(parent,key).progress).toMatchObject({stage:"model",activeTools:[]});
    entry.finish("completed");
    expect(controls.status(parent,key).status).toBe("completed");
    expect(() => controls.configure(parent,key,{modelProfileId:"n"})).toThrow();
  });
  it("immediately clamps an active worker when its parent is lowered, before the sidebar is polled",()=>{
    let cap:"per-action"|"read-only"="per-action";
    const controls=new LiveChildControls(), lease=controls.start({...info,fileAccessLevel:"per-action",parentLevel:()=>cap},profileKnown);
    expect(lease.level()).toBe("per-action");cap="read-only";
    expect(lease.level()).toBe("read-only");expect(controls.status(parent,key).controls.parentFileAccessLevel).toBe("read-only");
    expect(()=>controls.configure(parent,key,{fileAccessLevel:"per-action"})).toThrow("SIDE_TASK_UNAVAILABLE");
  });
  it("keeps requested and effective model separate, rejects unknown profiles and access above the parent", () => {
    const controls = new LiveChildControls();
    controls.start(info,profileKnown);
    expect(() => controls.configure(parent,key,{fileAccessLevel:"full"})).toThrow();
    expect(() => controls.configure(parent,key,{modelProfileId:"missing"})).toThrow();
    expect(controls.configure(parent,key,{modelProfileId:"n"}).controls).toMatchObject({modelProfileId:"m",pending:{modelProfileId:"n"}});
  });
});
