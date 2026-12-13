import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

// Compiled files live one folder deeper (dist/main/main/...) than their sources, so a relative import that
// leaves src/ resolves in tests but points outside the app after the build.
it("computer-use modules never import files from outside src/", () => {
  const offenders = readdirSync(__dirname)
    .filter(name => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .flatMap(name => {
      const source = readFileSync(path.join(__dirname, name), "utf8");
      return [...source.matchAll(/from\s+["'](\.\.\/[^"']+)["']/g)]
        .map(match => match[1])
        .filter(specifier => !path.resolve(__dirname, specifier).startsWith(path.resolve(__dirname, "../../..")))
        .map(specifier => `${name}: ${specifier}`);
    });
  expect(offenders).toEqual([]);
});
