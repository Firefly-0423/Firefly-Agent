import type { ConversationMode } from "../../../shared/chat-types";
import type { ToolModeOverrides } from "../../../shared/mode-overrides";

// Process-local evidence paired with process-local catalog refs. A listener/model round need
// not observe the intervening false value. Never grants a capability, writes a setting, or adds a wire tool.
const modes = ["chat", "work", "code"] as const;
const clocks = new Map<string,number>();
let sequence = 0, floor = 0, chatEnhancementRevoked = 0;
const key = (mode:ConversationMode,toolId:string) => mode + ":" + toolId;

export function toolModeRevocation(mode:ConversationMode|undefined,toolId:string,requiresChatEnhancement=false):number {
  if(mode===undefined)return 0;
  return Math.max(clocks.get(key(mode,toolId)) ?? floor,mode==="chat"&&requiresChatEnhancement?chatEnhancementRevoked:0);
}

export function recordChatEnhancementDisabled():void { chatEnhancementRevoked=++sequence; }

export function recordCommittedToolModeRevocations(before:ToolModeOverrides,after:ToolModeOverrides):void {
  for(const id of new Set([...Object.keys(before),...Object.keys(after)])){
    for(const mode of modes){
      const previous = before[id]?.[mode], next = after[id]?.[mode];
      if(previous === next || !(next === false || (previous === true && next === undefined)))continue;
      const entry = key(mode,id);
      // Pressure conservatively retires every older ref; bounded memory must not resurrect one.
      if(clocks.size >= 4096 && !clocks.has(entry)){clocks.clear();floor=++sequence;}
      clocks.set(entry,++sequence);
    }
  }
}
