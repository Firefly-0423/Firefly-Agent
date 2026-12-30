"use strict";
// Entirely standalone. Does not import/register Firefly's production browser tools.
const { app, BrowserWindow, WebContentsView, session } = require("electron");
const fs = require("node:fs"), path = require("node:path"), { pathToFileURL } = require("node:url");
const { anchor } = require("./geometry.cjs");
if (!process.argv.includes("--manual-lab")) { console.error("Pass --manual-lab only for an agreed visible test."); app.quit(); }
else {
  const base = path.resolve(__dirname, "../../../.firefly/browser-action-lab");
  fs.mkdirSync(path.join(base,"profile"),{recursive:true});
  app.setPath("userData",path.join(base,"profile"));
  app.whenReady().then(async()=> {
    const sprites = {}, hotspots = {};
    for(const key of ["text","link"]) {
      sprites[key] = "data:image/png;base64,"+fs.readFileSync(path.join(base,"media",key+".png")).toString("base64");
      hotspots[key]=JSON.parse(fs.readFileSync(path.join(base,"media",key+".json"),"utf8"));
    }
    const localSession = session.fromPartition("browser-action-lab");
    const allowed = new Set(["fixture.html","fixture.js","fixture.css","hud.html","hud.css"].map(x=>pathToFileURL(path.join(__dirname,x)).href));
    localSession.webRequest.onBeforeRequest((details,reply)=>reply({cancel:!allowed.has(details.url) && !details.url.startsWith("data:image/png;base64,")}));
    localSession.setPermissionRequestHandler((_w,_p,cb)=>cb(false));
    const prefs = { sandbox:true,contextIsolation:true,nodeIntegration:false,devTools:false,session:localSession };
    const parent = new BrowserWindow({title:"流萤 · 光标点透实验（非产品）",width:820,height:530,minWidth:760,minHeight:510,show:false,autoHideMenuBar:true,webPreferences:prefs});
    const page = new WebContentsView({webPreferences:prefs}); parent.contentView.addChildView(page);
    const hud = new BrowserWindow({ parent,show:false,frame:false,transparent:true,focusable:false,skipTaskbar:true,hasShadow:false,resizable:false,width:150,height:46,webPreferences:prefs });
    hud.setIgnoreMouseEvents(true); hud.setFocusable(false);
    for(const wc of [page.webContents,hud.webContents,parent.webContents]) {
      wc.setWindowOpenHandler(()=>({action:"deny"})); wc.on("will-navigate",e=>e.preventDefault());
      wc.on("will-attach-webview",e=>e.preventDefault());
    }
    const size={width:150,height:46}; let stopped=false, stage="idle", interval;
    let focusRetained=false, typed=false, applied=false, clicked=false;
    const stop = ()=> { stopped=true; clearInterval(interval);if(!hud.isDestroyed())hud.hide(); };
    parent.on("closed",()=>{stop();if(!page.webContents.isDestroyed())page.webContents.close();app.quit();});
    const bounds=()=>{const [w,h]=parent.getContentSize();return {x:0,y:0,width:w,height:h};};
    const geometryChanged=()=>{if(stage!=="idle")stop();if(!parent.isDestroyed())page.setBounds(bounds());};
    parent.on("resize",geometryChanged);parent.on("move",geometryChanged);parent.on("minimize",stop);
    parent.on("blur",()=>{if(stage!=="idle")stop();});
    function fixed(code) {
      if(page.webContents.getURL()!==pathToFileURL(path.join(__dirname,"fixture.html")).href || stopped) throw Error("fixture ended");
      return page.webContents.executeJavaScriptInIsolatedWorld(999,[{code}]);
    }
    const pause=ms=>new Promise(ok=>setTimeout(ok,ms));
    const active=()=>!stopped&&!parent.isDestroyed()&&parent.isVisible()&&parent.isFocused()&&!parent.isMinimized();
    async function cue(id,label) {
      if(!active())return false;
      const meta=await fixed(`(()=>{const b=document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();return {box:{x:b.x,y:b.y,width:b.width,height:b.height},viewport:{width:innerWidth,height:innerHeight}}})()`);
      // No remote pages, lookup interface, arbitrary selector or text read in this experiment.
      const key=id==="word"?"text":"link";
      const target=anchor(meta.box,meta.viewport,page.getBounds(),parent.getContentBounds(),size,{x:hotspots[key].x,y:hotspots[key].y+1});
      if(!target||!active())return false;
      await hud.webContents.executeJavaScript(`document.querySelector("img").src=${JSON.stringify(sprites[key])};document.querySelector("span").textContent=${JSON.stringify(label)}; void 0`);
      if(!active())return false;
      if(hud.isVisible()) {
        const prev=hud.getBounds();
        for(let i=1;i<=8;i++){await pause(24);if(!active())return false;const t=i/8;hud.setBounds({...target,x:Math.round(prev.x+(target.x-prev.x)*t),y:Math.round(prev.y+(target.y-prev.y)*t)});}
      } else { hud.setBounds(target);hud.showInactive(); }
      return active();
    }
    const note=txt=>fixed(`document.getElementById("status").textContent=${JSON.stringify(txt)}; void 0`);
    async function execute(){
      if(!await cue("word","输入样例"))return;
      await pause(550);if(!active())return;
      await fixed('const box=document.getElementById("word"); box.value="SPRING";box.dispatchEvent(new Event("input",{bubbles:true}));document.body.dataset.phase="check-focus";void 0');
      focusRetained=parent.isFocused()&&page.webContents.isFocused()&&await fixed('document.activeElement===document.getElementById("word")');
      await note("请直接在键盘上按一个字母（不要用鼠标点输入框）。不读取或记录你按了哪个字母。");
      for(let i=0;i<1200 && active();i++){await pause(100);if(!active())return;if(await fixed('document.body.dataset.keyboard==="yes"')){typed=true;break;}}
      if(!typed || !active()) { stop();return; }
      if(!await cue("apply","点击样例"))return;
      await pause(500);if(!active())return;
      applied=await fixed('document.body.dataset.phase="agent-click";document.getElementById("apply").click(); document.body.dataset.applied==="yes"');
      if(!active())return;
      // Only a trusted OS click in the actual sprite's overlap with the button counts.
      const sprite = hud.getBounds(), origin = parent.getContentBounds(), view = page.getBounds();
      const corner = {x:sprite.x-origin.x-view.x,y:sprite.y-origin.y-view.y+1};
      await fixed(`Object.assign(document.body.dataset,{phase:"check-click",spriteX:String(${corner.x}),spriteY:String(${corner.y})});void 0`);
      await note("请用自己的鼠标直接点击覆盖在绿色按钮上的小流萤。如果能点到下方按钮，页面会显示结果。");
      for(let i=0;i<1200 && active();i++){await pause(100);if(!active())return;if(await fixed('document.body.dataset.manual==="yes"')){clicked=true;break;}}
      if(!active())return;
      hud.hide();
      await note("键盘焦点："+(focusRetained&&typed?"保留":"未证实")+"；页面按钮动作："+(applied?"成功":"未证实")+"；人工点击穿透："+(clicked?"成功":"未证实")+"。这是独立样例，不是流萤产品验收。");
      fs.writeFileSync(path.join(base,"receipt.json"),JSON.stringify({fixtureOnly:true,time:new Date().toISOString(),focusRetained,typed,applied,clicked},null,2));
      stage="finished";
    }
    await Promise.all([page.webContents.loadFile(path.join(__dirname,"fixture.html")),hud.loadFile(path.join(__dirname,"hud.html"))]);
    page.setBounds(bounds());parent.show();page.webContents.focus();
    interval=setInterval(async()=>{if(stage!=="idle"||stopped||!parent.isFocused())return;try{
      if(await fixed('document.body.dataset.start==="yes"')&&stage==="idle"){stage="active";clearInterval(interval);await execute();}
    }catch{stop();}},120);
  }).catch(e=>{ console.error("Local fixture did not start:",e.message);app.quit();});
}
