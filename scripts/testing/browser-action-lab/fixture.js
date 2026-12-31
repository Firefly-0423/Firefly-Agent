"use strict";
const start = document.getElementById("start"), field = document.getElementById("word");
const apply = document.getElementById("apply"), status = document.getElementById("status");
const mark = (key,value) => { document.body.dataset[key] = value; };
start.addEventListener("click", e => {
  if (!e.isTrusted || document.body.dataset.start) return;
  mark("start","yes"); field.focus(); status.textContent = "流萤先输入固定样例，再点击按钮。";
});
field.addEventListener("input",e => { if(e.isTrusted && document.body.dataset.phase === "check-focus") mark("keyboard","yes"); });
apply.addEventListener("click", e => {
  if (e.isTrusted && document.body.dataset.phase === "check-click") {
    const x=Number(document.body.dataset.spriteX), y=Number(document.body.dataset.spriteY);
    if (!Number.isFinite(x) || !Number.isFinite(y) || e.detail<1 || e.clientX<x || e.clientX>=x+44 || e.clientY<y || e.clientY>=y+44) {
      status.textContent = "请直接点覆盖在按钮上的小流萤，不是按钮的其他位置。"; return;
    }
    mark("manual","yes"); status.textContent = "已收到人工点击。";
  } else if (!e.isTrusted && document.body.dataset.phase === "agent-click") {
    mark("applied","yes"); status.textContent = "页面已应用样例。";
  }
});
