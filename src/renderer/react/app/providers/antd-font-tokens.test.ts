import { expect, it } from "vitest";
import { antdFontTokens } from "./AppProviders";

it.each([
  { uiFontSize: 16, expected: { fontSize: 13, fontSizeSM: 12, fontSizeLG: 14 } },
  { uiFontSize: 20, expected: { fontSize: 16, fontSizeSM: 15, fontSizeLG: 18 } },
  { uiFontSize: 12, expected: { fontSize: 12, fontSizeSM: 12, fontSizeLG: 12 } },
])("antd controls follow the UI font size $uiFontSize like the type scale", ({ uiFontSize, expected }) => {
  expect(antdFontTokens(uiFontSize)).toEqual(expected);
});
