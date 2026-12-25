import { describe, expect, it } from "vitest";
import { makeSpark, sparkCount, sparkPace, stepSparks } from "./effort-sparks";

const fixed = (value: number) => () => value;

describe("effort sparks", () => {
  it("grows denser and livelier with the level", () => {
    expect(sparkCount(0)).toBeLessThan(sparkCount(0.5));
    expect(sparkCount(0.5)).toBeLessThan(sparkCount(1));
    expect(sparkPace(1)).toBeGreaterThan(sparkPace(0));
    expect(sparkCount(7)).toBe(sparkCount(1));
  });

  it("floats upward from inside the capsule and recycles cleanly once faded out", () => {
    const spark = { ...makeSpark(200, 32, fixed(0.5), false), y: 24, life: 0.2 };
    const [moved] = stepSparks([spark], 0.1, 200, 32, 1, 1, fixed(0.5)).slice(0, 1);
    expect(moved.y).toBeLessThan(24);
    expect(moved.life).toBeGreaterThan(0.2);
    const [recycled] = stepSparks([{ ...spark, y: 1, life: 0.99 }], 0.1, 200, 32, 1, 1, fixed(0.5));
    expect(recycled.life).toBe(0);
    expect(recycled.y).toBeGreaterThan(14);
  });

  it("keeps the starfield within the canvas bounds and requested count", () => {
    const low = stepSparks([], 0.016, 200, 32, 0, 1, fixed(0.3));
    expect(low).toHaveLength(sparkCount(0));
    const high = stepSparks(low, 0.016, 200, 32, 1, 1, fixed(0.3));
    expect(high).toHaveLength(sparkCount(1));
    expect(stepSparks(high, 0.016, 200, 32, 0)).toHaveLength(sparkCount(0));
    expect(high.every((spark) => spark.y > 0 && spark.y < 32)).toBe(true);
  });
});
