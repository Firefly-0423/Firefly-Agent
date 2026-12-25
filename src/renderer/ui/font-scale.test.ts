import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { typeScale } from "../../test-utils/type-scale";

const ROOT = path.resolve("src/renderer");
// Artwork rather than text: the weather card's big temperature numbers.
const ALLOWED = new Set(["react/features/chat/components/weather/weather-card.css 60px", "react/features/chat/components/weather/weather-card.css 50px"]);

function stylesheets(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return stylesheets(full);
    return entry.name.endsWith(".css") ? [full] : [];
  });
}

it("defines the seven-step type scale at the default UI font size", () => {
  expect([...typeScale().values()]).toEqual(["12px", "13px", "14px", "16px", "18px", "22px", "26px"]);
});

it("scales every step with the UI font size setting", () => {
  expect([...typeScale(20).values()]).toEqual(["15px", "16.25px", "17.5px", "20px", "22.5px", "27.5px", "32.5px"]);
});

it("never lets a step drop below 12px at the smallest UI font size", () => {
  expect([...typeScale(12).values()]).toEqual(["12px", "12px", "12px", "12px", "13.5px", "16.5px", "19.5px"]);
});

it("builds the font shorthand tokens from the type scale, so they scale too", () => {
  const tokens = fs.readFileSync(path.join(ROOT, "ui/tokens.css"), "utf8");
  // --rb-text-h1/h2/h3/display/hero only serve ui/preview.html, the design sheet, and keep their fixed sizes.
  const fixed = [...tokens.matchAll(/(--rb-text-[a-z0-9-]+):\s*\d00 (\d+px)\//g)].map((match) => match[1]);
  expect(fixed).toEqual(["--rb-text-hero", "--rb-text-h3", "--rb-text-h2", "--rb-text-h1", "--rb-text-display"]);
  expect(tokens).toMatch(/--rb-text-base:\s*400 var\(--ff-fs-body\)/);
});

it("uses only the regular, medium and semibold font weights", () => {
  const stray: string[] = [];
  for (const file of stylesheets(ROOT)) {
    const relative = path.relative(ROOT, file).replaceAll("\\", "/");
    // The weather card's numbers are artwork with their own weights.
    if (relative.endsWith("weather/weather-card.css")) continue;
    // Reply text on a dark ground: light-on-dark reads bolder, so it sits a touch finer on purpose (glow.css).
    const allowed = relative === "ui/glow.css" ? ["360"] : [];
    const css = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of css.matchAll(/font-weight:\s*([a-z0-9]+)|font:\s*([1-9]00|[1-9][05]0)\s/g)) {
      const weight = match[1] ?? match[2]!;
      if (![...allowed, "400", "500", "600", "700", "normal", "inherit"].includes(weight)) stray.push(`${relative}: ${match[0]}`);
    }
  }
  expect(stray).toEqual([]);
});

it("sizes UI text only from the type scale", () => {
  const stray: string[] = [];
  for (const file of stylesheets(ROOT)) {
    const relative = path.relative(ROOT, file).replaceAll("\\", "/");
    const css = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    // A pixel font size, either on its own or as the size in a font shorthand. A var() fallback such as
    // var(--ff-chat-font-size, 14px) is the default of a user setting and does not match.
    for (const match of css.matchAll(/font-size:\s*(\d+(?:\.\d+)?px)|font:\s*(?:(?:italic|normal|bold|[1-9][05]0)\s+)*(\d+(?:\.\d+)?px)/g)) {
      const size = match[1] ?? match[2]!;
      if (!ALLOWED.has(`${relative} ${size}`)) stray.push(`${relative}: ${match[0]}`);
    }
  }
  expect(stray).toEqual([]);
});
