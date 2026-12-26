import { Terminal, type IDisposable, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { TERMINAL_LIMITS } from "../../../../../shared/user-terminal-types";
import type { TerminalPanelSurface, TerminalViewport } from "./terminal-panel-controller";

const FONT_SIZE=13;
const LINE_HEIGHT=1.2;
const SANS_FALLBACK='"Cascadia Mono", Consolas, monospace';
const LIGHT_ANSI:ITheme={
  black:"#1f2430",red:"#c9372c",green:"#0c8570",yellow:"#9a6700",
  blue:"#1d5bbf",magenta:"#8250df",cyan:"#0e7490",white:"#3b4352",
  brightBlack:"#646e82",brightRed:"#b42318",brightGreen:"#0a7360",brightYellow:"#a16207",
  brightBlue:"#2563eb",brightMagenta:"#7c3aed",brightCyan:"#0891b2",brightWhite:"#1f2430",
  selectionBackground:"rgba(12, 133, 112, 0.18)",selectionInactiveBackground:"rgba(12, 133, 112, 0.10)",
  cursorAccent:"#ffffff",
};
const DARK_ANSI:ITheme={
  black:"#1c1e24",red:"#f87171",green:"#2eb89b",yellow:"#eab308",
  blue:"#60a5fa",magenta:"#c084fc",cyan:"#22d3ee",white:"#d4d8e2",
  brightBlack:"#6b7280",brightRed:"#fca5a5",brightGreen:"#63dfc5",brightYellow:"#facc15",
  brightBlue:"#93c5fd",brightMagenta:"#d8b4fe",brightCyan:"#67e8f9",brightWhite:"#f3f5f8",
  selectionBackground:"rgba(99, 223, 197, 0.24)",selectionInactiveBackground:"rgba(99, 223, 197, 0.12)",
  cursorAccent:"#111216",
};
function isDarkTheme():boolean {
  return document.documentElement.getAttribute("data-ui-theme")==="firefly-dark";
}
function buildXtermTheme(host:HTMLElement):ITheme {
  const style=getComputedStyle(host);
  const dark=isDarkTheme();
  return {
    ...(dark?DARK_ANSI:LIGHT_ANSI),
    background:color(style.backgroundColor,dark?"#16181d":"#f6f7fa"),
    foreground:color(style.color,dark?"#e4e7ee":"#1f2430"),
    cursor:color(style.getPropertyValue("--ff-action")||style.getPropertyValue("--ff-firefly-dot"),dark?"#63dfc5":"#0c8570"),
  };
}
function fontFamily(element: HTMLElement): string {
  return getComputedStyle(element).fontFamily || SANS_FALLBACK;
}
function color(value:string,fallback:string):string {
  const candidate=value.trim();
  return /^#[\da-f]{3,8}$/i.test(candidate) || /^rgba?\([\d., %]+\)$/.test(candidate) && candidate!=="rgba(0, 0, 0, 0)"
    ? candidate : fallback;
}
export function measureTerminalViewport(host: HTMLElement): TerminalViewport | null {
  const rect=host.getBoundingClientRect();
  if (rect.width<=0 || rect.height<=0) return null; // Do not resize hidden/split panes to zero.
  const probe=document.createElement("span");
  probe.textContent="0000000000000000";
  Object.assign(probe.style,{position:"absolute",visibility:"hidden",pointerEvents:"none",whiteSpace:"pre",
    fontFamily:fontFamily(host),fontSize:FONT_SIZE+"px",lineHeight:String(LINE_HEIGHT)});
  host.appendChild(probe);
  try {
    const metrics=probe.getBoundingClientRect();
    const cellWidth=Math.ceil(metrics.width/16),cellHeight=Math.ceil(metrics.height);
    if (cellWidth<=0 || cellHeight<=0) return null;
    return {
      cols:Math.max(TERMINAL_LIMITS.minCols,Math.min(TERMINAL_LIMITS.maxCols,Math.floor((rect.width-14)/cellWidth))),
      rows:Math.max(TERMINAL_LIMITS.minRows,Math.min(TERMINAL_LIMITS.maxRows,Math.floor(rect.height/cellHeight))),
    };
  } finally { probe.remove(); }
}

/** No background compositor or model. Confirm after visible frames; if a hidden
 * document cannot provide this proof, keep the Main exclusion fail-closed. */
function clearedPresentation(node: HTMLElement): Promise<boolean> {
  if (node.isConnected || node.childNodes.length) return Promise.resolve(false);
  return new Promise(resolve=>{
    let done=false,frame=0;
    const finish=(ok:boolean)=>{
      if(done)return; done=true; clearTimeout(timeout);
      if(frame)cancelAnimationFrame(frame);
      resolve(ok);
    };
    const timeout=setTimeout(()=>finish(false),5000);
    const verify=()=>!node.isConnected && node.childNodes.length===0 && document.visibilityState==="visible";
    try {
      frame=requestAnimationFrame(()=>{
        if(done)return;
        frame=requestAnimationFrame(()=>finish(verify()));
      });
    } catch { finish(false); }
  });
}

/** Only the official core emulator. Terminal bytes are not HTML, model input,
 * an external link, a clipboard command, or a command string parser. */
export function createXtermSurface(host:HTMLElement,size:TerminalViewport,send:(bytes:Uint8Array)=>void,rejectInput:()=>void):TerminalPanelSurface {
  const node=document.createElement("div");
  node.className="ff-terminal-workspace__emulator";
  host.appendChild(node);
  let terminal:Terminal|undefined;
  const disposables:IDisposable[]=[];
  let disposed=false;
  let pending:((value:boolean)=>void)|undefined;
  let clearing:Promise<boolean>|undefined;
  try {
    terminal=new Terminal({
      cols:size.cols,rows:size.rows,fontFamily:fontFamily(host),fontSize:FONT_SIZE,lineHeight:LINE_HEIGHT,
      scrollback:1000,cursorBlink:true,cursorStyle:"block",allowProposedApi:false,
      minimumContrastRatio:4.5,
      theme:buildXtermTheme(host),
      // No clipboard sequences, clickable URIs, add-ons or terminal window control.
      linkHandler:{activate:()=>{},hover:()=>{},allowNonHttpProtocols:false},
      windowOptions:{},
    });
    if (typeof MutationObserver!=="undefined") {
      const themeObserver=new MutationObserver(()=>{
        if (!disposed && terminal) terminal.options.theme=buildXtermTheme(host);
      });
      themeObserver.observe(document.documentElement,{attributes:true,attributeFilter:["data-ui-theme"]});
      disposables.push({dispose:()=>themeObserver.disconnect()});
    }
    disposables.push(terminal.parser.registerOscHandler(52,()=>true),terminal.parser.registerOscHandler(8,()=>true));
    disposables.push(terminal.onData(data=>{
      if(disposed)return;
      if(data.length>TERMINAL_LIMITS.writeBytes){rejectInput();return;}
      send(new TextEncoder().encode(data));
    }));
    disposables.push(terminal.onBinary(data=>{
      if(disposed)return;
      if(data.length>TERMINAL_LIMITS.writeBytes){rejectInput();return;}
      send(Uint8Array.from(data,c=>c.charCodeAt(0)&255));
    }));
    terminal.open(node);
  } catch(error) {
    for(const item of disposables) try{item.dispose();}catch{/* remove what was created */}
    try{terminal?.dispose();}finally{node.replaceChildren();node.remove();}
    throw error;
  }
  const emulator=terminal;
  return {
    write(bytes) {
      if(disposed||pending)return Promise.resolve(false);
      return new Promise(resolve=>{
        pending=resolve;
        try {
          emulator.write(bytes,()=>{
            if(pending===resolve){pending=undefined;resolve(!disposed);}
          });
        } catch {pending=undefined;resolve(false);}
      });
    },
    resize(next) { if(!disposed)emulator.resize(next.cols,next.rows); },
    reset() { if(!disposed)emulator.reset(); },
    clear() {
      if(clearing)return clearing;
      disposed=true;
      let disposedCleanly=true;
      try { emulator.options.disableStdin=true; } catch { disposedCleanly=false; }
      for (const item of disposables) try { item.dispose(); } catch { disposedCleanly=false; }
      try { emulator.reset(); } catch { disposedCleanly=false; }
      try { emulator.dispose(); } catch { disposedCleanly=false; }
      pending?.(false); pending=undefined;
      try { node.replaceChildren(); node.remove(); } catch { disposedCleanly=false; }
      clearing=disposedCleanly ? clearedPresentation(node) : Promise.resolve(false);
      return clearing;
    },
  };
}
