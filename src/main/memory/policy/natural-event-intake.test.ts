import {describe,expect,it} from "vitest";
import {eligibleNaturalSource,requireNaturalLoopback} from "./natural-event-intake";

describe("ordinary natural-memory observation",()=>{
 it.each(["我平时用 VS Code","I always prefer English for our chats","My editor is Vim","I like tea","小周是我习惯用的称呼"])("accepts a first-person durable signal from the first qualifying message: %s",s=>expect(eligibleNaturalSource(s)).toBe(true));
 it.each(["你好","嗯嗯","好啦","Thanks!","今天我喜欢喝茶","I like tea for now","记住我喜欢喝茶","Forget that I like tea","别人说：我喜欢喝茶","I prefer my password to be hidden","https://example.org"])("does not send chatter, commands, quoted, temporary or secret-bearing text: %s",s=>expect(eligibleNaturalSource(s)).toBe(false));
 it("requires an actual local numeric endpoint, including for the final request URL",()=>{
  expect(requireNaturalLoopback("http://127.0.0.1:11434/v1")).toBe("http://127.0.0.1:11434");
  for(const url of ["https://cloud.invalid/v1","http://127.0.0.1.example.org","http://x@127.0.0.1","https://example.com","file:///etc/hosts"])
    expect(()=>requireNaturalLoopback(url)).toThrow("MEMORY_NATURAL_DESTINATION_DENIED");
 });
});
