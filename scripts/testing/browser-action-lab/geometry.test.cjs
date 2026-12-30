const { test } = require("node:test");
const assert = require("node:assert/strict");
const { anchor } = require("./geometry.cjs");
const calc = (x,y,w,h) => anchor({x,y,width:w,height:h},{width:700,height:400},{x:10,y:20},{x:200,y:300},{width:150,height:46},{x:5,y:5});
test("uses the visible target center in native content DIPs",()=>assert.deepEqual(calc(50,40,40,20),{x:275,y:365,width:150,height:46}));
test("partially clipped target uses its visible part",()=>assert.deepEqual(calc(-60,30,80,20),{x:215,y:355,width:150,height:46}));
test("never invents a position when hidden, offscreen, invalid or unable to fit",()=>[[900,30,1,5],[1,1,0,3],[0,0,1,1],[690,380,10,20],[NaN,0,30,30]].forEach(p=>assert.equal(calc(...p),null)));
