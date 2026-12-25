// Sparks for the effort capsule: twinkling 4-point stars and micro stardust drifting along the lit capsule,
// denser and livelier as thinking effort rises. Pure state and stepping here; EffortBar owns the canvas.

export interface Spark {
  x: number;
  y: number;
  speed: number;
  length: number;
  alpha: number;
  size: number;
  /** 4-point star glint when true, pinpoint dot when false. */
  star: boolean;
  /** Twinkle phase in radians. */
  phase: number;
  /** Twinkle angular velocity (rad/s). */
  twinkle: number;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** How many sparks a level shows: sparse glints at the lowest, rich starfield at the highest. */
export function sparkCount(level: number): number {
  return Math.round(6 + 32 * clamp01(level));
}

/** Pixels per second for a spark of speed 1: gentle drift at low effort, brisk shimmer at high effort. */
export function sparkPace(level: number): number {
  return 14 + 62 * clamp01(level);
}

/** A new spark; `spread` places it anywhere along the bar (first frame), otherwise just off the left edge. */
export function makeSpark(width: number, height: number, random: () => number = Math.random, spread = false): Spark {
  const star = random() < 0.36;
  const length = star ? 4 + random() * 8 : 2 + random() * 6;
  return {
    x: spread ? random() * width : -random() * Math.max(18, width * 0.16),
    // Keep strictly inside (0, height); the canvas itself extends slightly above & below the 18px capsule.
    y: height * (0.08 + random() * 0.84),
    speed: 0.4 + random() * 0.9,
    length,
    alpha: 0.45 + random() * 0.55,
    size: star ? 1.8 + random() * 2.1 : 0.75 + random() * 1.15,
    star,
    phase: random() * Math.PI * 2,
    twinkle: 2.2 + random() * 4.2,
  };
}

/** Moves every spark, advances twinkle phase, recycles exits, and adjusts count to the current level. */
export function stepSparks(
  sparks: Spark[],
  seconds: number,
  width: number,
  height: number,
  level: number,
  boost = 1,
  random: () => number = Math.random,
): Spark[] {
  const pace = sparkPace(level) * boost;
  const moved = sparks.map((spark) => {
    const x = spark.x + spark.speed * pace * seconds;
    if (x - spark.length > width) return makeSpark(width, height, random);
    return { ...spark, x, phase: spark.phase + spark.twinkle * seconds * (boost > 1 ? 1.45 : 1) };
  });
  const wanted = sparkCount(level);
  while (moved.length < wanted) moved.push(makeSpark(width, height, random, sparks.length === 0));
  return moved.length > wanted ? moved.slice(0, wanted) : moved;
}
