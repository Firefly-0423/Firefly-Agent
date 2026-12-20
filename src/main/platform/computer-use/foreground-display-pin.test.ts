import { expect, it } from "vitest";
import { findPinnedForegroundDisplay, parseForegroundDisplayPin } from "./foreground-display-pin";
const main = { id: 101, left: 0, top: 0, width: 2560, height: 1440 };
const second = { id: 202, left: -2560, top: -87, width: 2560, height: 1600 };
const rectangle = ({ id: _id, ...bounds }: typeof main) => bounds;
it.each([main, second])("selects explicitly requested display $id and never substitutes another", target => {
  const pin = parseForegroundDisplayPin(JSON.stringify({id:target.id,primary:target===main,target:rectangle(target)}));
  expect(findPinnedForegroundDisplay(pin,[main,second],main.id,rectangle)).toBe(target);
  expect(findPinnedForegroundDisplay(pin,[main,second],second.id,rectangle)).toBeUndefined();
  expect(findPinnedForegroundDisplay(pin,[main],main.id,rectangle)).toBeUndefined();
  expect(findPinnedForegroundDisplay(pin,[{...main,width:2561},{...second,width:2561}],main.id,rectangle)).toBeUndefined();
});
it("does not grant malformed or duplicate display IDs a fallback",()=>{
  const pin=parseForegroundDisplayPin(JSON.stringify({id:202,primary:false,target:rectangle(second)}));
  expect(findPinnedForegroundDisplay(pin,[main,second,{...second}],main.id,rectangle)).toBeUndefined();
  expect(findPinnedForegroundDisplay(parseForegroundDisplayPin("bad"),[main,second],main.id,rectangle)).toBeUndefined();
});
