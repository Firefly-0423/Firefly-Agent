// Upward-floating starfield for the effort capsule: delicate 4-point stars and micro pinpricks
// that spawn inside the lit capsule, rise gently above its top edge, twinkle, and fade out.

export interface Spark {
  x: number;
  y: number;
  /** Upward drift speed in px/s. */
  vy: number;
  /** Life progress in [0, 1]; fades in early and fades out as it ascends. */
  life: number;
  /** Lifetime duration in seconds. */
  duration: number;
  /** Peak opacity. */
  alpha: number;
  /** Radius in CSS pixels (stars 2.2..4.2, dots 0.8..1.5). */
  size: number;
  /** Crisp 4-point star when true, pinpoint speck when false. */
  star: boolean;
  /** Twinkle phase in radians. */
  phase: number;
  /** Twinkle angular velocity (rad/s). */
  twinkle: number;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** Refined sparse-to-moderate particle count (~7..14 visible at once, matching the clean Secondary preview). */
export function sparkCount(level: number): number {
  return Math.round(7 + 7 * clamp01(level));
}

/** Upward rise multiplier (px/s base): calm gentle float. */
export function sparkPace(level: number): number {
  return 9 + 7 * clamp01(level);
}

/** Spawns a particle inside the capsule region (bottom ~18px of the canvas) biased slightly toward mid-to-right. */
export function makeSpark(width: number, height: number, random: () => number = Math.random, spread = false): Spark {
  const star = random() < 0.44;
  // Bias x slightly toward the richer mid-to-right portion of the capsule, leaving soft breathing room at edges.
  const u = Math.pow(random(), 0.72);
  const x = Math.max(4, Math.min(Math.max(4, width - 6), (0.08 + u * 0.86) * width));
  // Bottom 18px of the canvas is the bar itself; top (height - 18)px is the rise zone above the top edge.
  const barTop = Math.max(0, height - 18);
  const spawnY = barTop + 3 + random() * 12;
  const life = spread ? random() : 0;
  const duration = 1.35 + random() * 1.15;
  const vy = 0.75 + random() * 0.7;
  const riseDistance = Math.min(height - 3, Math.max(10, barTop + 6));
  const y = spread ? Math.max(2, spawnY - life * riseDistance) : spawnY;
  return {
    x,
    y,
    vy,
    life,
    duration,
    alpha: 0.65 + random() * 0.35,
    size: star ? 2.1 + random() * 2.0 : 0.75 + random() * 0.75,
    star,
    phase: random() * Math.PI * 2,
    twinkle: 3.2 + random() * 3.8,
  };
}

/** Advances particles upward with smooth twinkle & fade, recycling expired ones back inside the capsule. */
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
    const life = spark.life + (seconds * boost) / spark.duration;
    const y = spark.y - spark.vy * pace * seconds;
    if (life >= 1 || y < 1.5) return makeSpark(width, height, random, false);
    return {
      ...spark,
      y,
      life,
      phase: spark.phase + spark.twinkle * seconds,
    };
  });
  const wanted = sparkCount(level);
  while (moved.length < wanted) moved.push(makeSpark(width, height, random, sparks.length === 0));
  return moved.length > wanted ? moved.slice(0, wanted) : moved;
}
