// 推理档位胶囊滑块：纤细 18px 圆角胶囊轨 + 10×14px 竖胶囊白色把手 + 竖短线档位刻度；
// - 最左端（关闭）：中性无填充、无粒子；
// - 中低档：中性灰或流萤三色渐变 + 稀疏轻柔的上浮三色星光；
// - 最高档（max）：流萤三色渐变（#ACFFBE -> #6AF1DA -> #65C9F6）+ 柔和外光晕 + 完整上浮闪烁四角星光。
// 键盘：← → / ↑ ↓ 逐档移动，Home / End 到两端，直接提交。
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { motionReduced } from "../../../../ui/appearance-prefs";
import { stepSparks, type Spark } from "./effort-sparks";
import "./EffortBar.css";

/** Vertical capsule thumb width (10x14px pill) and inner clearance inside the 18px track. */
export const KNOB = 10;
export const PAD = 2;

/** Centre of stop `index` as a fraction of the usable width (the capsule minus one thumb). */
export function stopFraction(index: number, count: number): number {
  return count <= 1 ? 0 : index / (count - 1);
}

/** Nearest allowed stop to a pointer x inside a bar of `width`; disabled stops are skipped. */
export function nearestStop(x: number, width: number, count: number, disabled: readonly boolean[] = []): number {
  const usable = Math.max(1, width - KNOB - PAD * 2);
  const fraction = Math.min(1, Math.max(0, (x - PAD - KNOB / 2) / usable));
  const exact = fraction * (count - 1);
  let best = -1;
  for (let index = 0; index < count; index += 1) {
    if (disabled[index]) continue;
    if (best < 0 || Math.abs(index - exact) < Math.abs(best - exact)) best = index;
  }
  return Math.max(0, best);
}

const stopLeft = (index: number, count: number) =>
  `calc(${PAD}px + ${KNOB / 2}px + (100% - ${KNOB + PAD * 2}px) * ${stopFraction(index, count)})`;

/** Firefly screen-control 3-color stops (#ACFFBE 0%, #6AF1DA 53%, #65C9F6 100%) tuned crisp for star tips on white. */
const FIREFLY_TRICOLOR_STAR: readonly [number, number, number][] = [
  [102, 226, 138], // crisp mint derived from #ACFFBE
  [54, 214, 190],  // crisp aqua derived from #6AF1DA
  [64, 182, 240],  // crisp sky derived from #65C9F6
];

function fireflySparkRgb(t: number): string {
  const clamped = Math.min(1, Math.max(0, t));
  const [a, b, local] = clamped <= 0.53
    ? [FIREFLY_TRICOLOR_STAR[0], FIREFLY_TRICOLOR_STAR[1], clamped / 0.53]
    : [FIREFLY_TRICOLOR_STAR[1], FIREFLY_TRICOLOR_STAR[2], (clamped - 0.53) / 0.47];
  const r = Math.round(a[0] + (b[0] - a[0]) * local);
  const g = Math.round(a[1] + (b[1] - a[1]) * local);
  const bl = Math.round(a[2] + (b[2] - a[2]) * local);
  return `${r}, ${g}, ${bl}`;
}

function drawFourPointStar(context: CanvasRenderingContext2D, cx: number, cy: number, radius: number) {
  const inner = radius * 0.24;
  context.beginPath();
  context.moveTo(cx, cy - radius);
  context.quadraticCurveTo(cx + inner * 0.55, cy - inner * 0.55, cx + radius, cy);
  context.quadraticCurveTo(cx + inner * 0.55, cy + inner * 0.55, cx, cy + radius);
  context.quadraticCurveTo(cx - inner * 0.55, cy + inner * 0.55, cx - radius, cy);
  context.quadraticCurveTo(cx - inner * 0.55, cy - inner * 0.55, cx, cy - radius);
  context.closePath();
}

/** Envelope opacity across a particle's upward lifetime: smooth fade in, steady sparkle, graceful fade out. */
function lifeEnvelope(life: number): number {
  if (life < 0.2) return life / 0.2;
  if (life > 0.68) return Math.max(0, (1 - life) / 0.32);
  return 1;
}

/** Draws crisp upward-floating 4-point star glints & micro pinpricks inside the bar and above its top edge. */
function useSparks(canvas: RefObject<HTMLCanvasElement | null>, intensity: number, dragging: boolean) {
  const state = useRef({ intensity, dragging });
  state.current = { intensity, dragging };
  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext?.("2d");
    if (!element || !context) return;
    let sparks: Spark[] = [], frame = 0, last = performance.now(), width = 0, height = 0;
    const resize = () => {
      const box = element.getBoundingClientRect(), ratio = window.devicePixelRatio || 1;
      width = box.width; height = box.height;
      element.width = Math.round(width * ratio); element.height = Math.round(height * ratio);
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
    };
    const draw = () => {
      context.clearRect(0, 0, width, height);
      const strength = state.current.intensity;
      if (strength <= 0.01) return;
      const span = Math.max(1, width);
      const barTop = Math.max(0, height - 18);
      // Lower stops draw slightly gentler alpha so max feels unmistakably richest.
      const alphaScale = 0.68 + 0.32 * strength;
      for (const spark of sparks) {
        const t = spark.x / span;
        const rgb = fireflySparkRgb(t);
        const insideBar = spark.y >= barTop + 1;
        const envelope = lifeEnvelope(spark.life);
        const twinkle = 0.62 + 0.38 * Math.sin(spark.phase);
        const alpha = Math.min(1, spark.alpha * envelope * twinkle * alphaScale);
        if (alpha <= 0.02) continue;

        if (spark.star) {
          const r = spark.size;
          context.fillStyle = insideBar
            ? `rgba(255, 255, 255, ${Math.min(1, alpha * 0.95)})`
            : `rgba(${rgb}, ${Math.min(1, alpha * 0.92)})`;
          drawFourPointStar(context, spark.x, spark.y, r);
          context.fill();
          if (!insideBar && r >= 2.5) {
            context.fillStyle = `rgba(255, 255, 255, ${Math.min(1, alpha * 0.85)})`;
            drawFourPointStar(context, spark.x, spark.y, r * 0.42);
            context.fill();
          }
        } else {
          context.fillStyle = insideBar
            ? `rgba(255, 255, 255, ${Math.min(1, alpha * 0.9)})`
            : `rgba(${rgb}, ${Math.min(1, alpha * 0.88)})`;
          context.beginPath();
          context.arc(spark.x, spark.y, spark.size, 0, Math.PI * 2);
          context.fill();
        }
      }
    };
    resize();
    sparks = stepSparks([], 0, width, height, Math.max(0, state.current.intensity));
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(resize) : undefined;
    observer?.observe(element);
    const tick = (now: number) => {
      const seconds = Math.min(0.05, (now - last) / 1000); last = now;
      const strength = state.current.intensity;
      const boost = state.current.dragging ? 1.35 : 1;
      if (!document.hidden) {
        if (strength > 0.01) {
          sparks = stepSparks(sparks, seconds, width, height, strength, boost);
        }
        draw();
      }
      frame = requestAnimationFrame(tick);
    };
    // Reduced motion shows one still frame; the loop follows the preference when it toggles while open.
    const follow = () => {
      cancelAnimationFrame(frame); frame = 0;
      if (motionReduced()) { draw(); return; }
      last = performance.now(); frame = requestAnimationFrame(tick);
    };
    const preference = typeof MutationObserver === "function" ? new MutationObserver(follow) : undefined;
    preference?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-reduce-motion"] });
    const system = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : undefined;
    system?.addEventListener?.("change", follow);
    follow();
    return () => { cancelAnimationFrame(frame); observer?.disconnect(); preference?.disconnect(); system?.removeEventListener?.("change", follow); };
  }, [canvas]);
}

export function EffortBar({
  count,
  value,
  disabled = [],
  labels,
  gradientStops,
  sparkleLevels,
  peakStops,
  autoActive = false,
  label,
  fasterLabel,
  smarterLabel,
  onPreview,
  onCommit,
}: {
  count: number;
  /** Selected stop index, or -1 when Auto mode is active outside the manual slider. */
  value: number;
  disabled?: readonly boolean[];
  /** Human-readable name for each stop (used for aria-valuetext). */
  labels?: readonly string[];
  /** Marks stops that light up the Firefly 3-color gradient fill. */
  gradientStops?: readonly boolean[];
  /** Per-stop sparkle intensity in [0, 1] (0 = off, ~0.25-0.55 = sparse lower/mid glints, 1 = full max starfield). */
  sparkleLevels?: readonly number[];
  /** Marks the peak stop(s) that also gain the soft 3-color ambient outer glow. */
  peakStops?: readonly boolean[];
  /** True when the separate Auto button is selected; dragging or clicking any stop exits Auto immediately. */
  autoActive?: boolean;
  label: string;
  /** Left & right endpoint captions under the capsule (e.g. Faster / Smarter). */
  fasterLabel?: string;
  smarterLabel?: string;
  /** While dragging: the stop under the pointer, so the title can follow. */
  onPreview?(index: number | null): void;
  onCommit(index: number): void;
}) {
  const barRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  const [burst, setBurst] = useState({ key: 0 });
  const isDragging = dragging !== null;
  const safeValue = value >= 0 ? value : 0;
  const shown = dragging ?? safeValue;
  const isRestAuto = autoActive && !isDragging;
  const isColored = !isRestAuto && (gradientStops ? Boolean(gradientStops[shown]) : (count > 1 && shown >= count - 2));
  const baseSparkle = isRestAuto
    ? 0
    : sparkleLevels
      ? (sparkleLevels[shown] ?? 0)
      : (count > 1 && shown > 0 ? stopFraction(shown, count) : 0);
  const sparkleIntensity = Math.min(1, baseSparkle > 0 && isDragging ? baseSparkle + 0.15 : baseSparkle);
  const hasSparkles = sparkleIntensity > 0.01;
  const isPeak = !isRestAuto && (peakStops ? Boolean(peakStops[shown]) : (count > 1 && shown === count - 1));
  const offset = `calc(${PAD}px + (100% - ${KNOB + PAD * 2}px) * ${stopFraction(shown, count)})`;
  const lit = `calc(${offset} + ${KNOB}px + ${PAD}px)`;
  const previous = useRef(value);
  useEffect(() => {
    if (previous.current !== value && value >= 0) setBurst((last) => ({ key: last.key + 1 }));
    previous.current = value;
  }, [value]);
  useSparks(canvasRef, sparkleIntensity, isDragging);

  const stopAt = (clientX: number) => {
    const box = barRef.current!.getBoundingClientRect();
    return nearestStop(clientX - box.left, box.width, count, disabled);
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const index = stopAt(event.clientX);
    setDragging(index);
    onPreview?.(index);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (dragging === null) return;
    const index = stopAt(event.clientX);
    if (index !== dragging) { setDragging(index); onPreview?.(index); }
  };
  /** Release commits the stop under the pointer (also exits Auto even when picking stop 0). */
  const finish = (commit: boolean) => {
    if (dragging === null) return;
    const index = dragging;
    setDragging(null);
    onPreview?.(null);
    if (commit && (autoActive || index !== value)) onCommit(index);
  };
  const step = (from: number, direction: 1 | -1) => {
    for (let index = from + direction; index >= 0 && index < count; index += direction) if (!disabled[index]) return index;
    return Math.max(0, from);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const base = value >= 0 ? value : 0;
    const next = event.key === "ArrowRight" || event.key === "ArrowUp" ? step(base, 1)
      : event.key === "ArrowLeft" || event.key === "ArrowDown" ? step(base, -1)
        : event.key === "Home" ? step(-1, 1) : event.key === "End" ? step(count, -1) : null;
    if (next === null) return;
    event.preventDefault();
    if (autoActive || next !== value) onCommit(next);
  };

  const firstEnabled = step(-1, 1);
  const lastEnabled = step(count, -1);
  const leftCaption = fasterLabel ?? labels?.[0];
  const rightCaption = smarterLabel ?? labels?.[count - 1];

  return (
    <div className="ff-effort-scale">
      <div
        ref={barRef}
        className={`ff-effort-bar${isDragging ? " is-dragging" : ""}${isRestAuto ? " is-auto" : ""}${isColored ? " is-colored" : ""}${hasSparkles ? " is-sparkling" : ""}${isPeak ? " is-peak" : ""}`}
        style={{ "--ff-effort-level": stopFraction(shown, count) } as CSSProperties}
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={count - 1}
        aria-valuenow={shown}
        aria-valuetext={isRestAuto ? undefined : labels?.[shown]}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={() => finish(true)}
        onPointerCancel={() => finish(false)}
        onKeyDown={onKeyDown}
      >
        <span className="ff-effort-bar__fill" style={{ width: isRestAuto ? "0px" : lit }} />
        <canvas
          ref={canvasRef}
          className="ff-effort-bar__sparks"
          aria-hidden="true"
          style={{ clipPath: `inset(0 calc(100% - ${lit}) 0 0)` }}
        />
        {Array.from({ length: count }, (_, index) => (
          <span
            key={index}
            className={`ff-effort-bar__dot${!isRestAuto && index < shown ? " is-passed" : ""}${!isRestAuto && index === shown ? " is-current" : ""}${disabled[index] ? " is-disabled" : ""}`}
            style={{ left: stopLeft(index, count) }}
          />
        ))}
        {!isRestAuto && (
          <span className="ff-effort-bar__knob" style={{ left: offset }}>
            {burst.key > 0 && isPeak && <span key={burst.key} className="ff-effort-bar__ripple" aria-hidden="true" />}
          </span>
        )}
      </div>
      {(leftCaption || rightCaption) && (
        <div className="ff-effort-scale__ends" aria-hidden="true">
          <button
            type="button"
            tabIndex={-1}
            disabled={firstEnabled < 0 || Boolean(disabled[firstEnabled])}
            className={`ff-effort-scale__end${!isRestAuto && shown === firstEnabled ? " is-active" : ""}`}
            onClick={() => { if (firstEnabled >= 0 && (autoActive || firstEnabled !== value)) onCommit(firstEnabled); }}
          >
            {leftCaption}
          </button>
          <button
            type="button"
            tabIndex={-1}
            disabled={lastEnabled < 0 || Boolean(disabled[lastEnabled])}
            className={`ff-effort-scale__end${!isRestAuto && shown === lastEnabled ? " is-active" : ""}`}
            onClick={() => { if (lastEnabled >= 0 && (autoActive || lastEnabled !== value)) onCommit(lastEnabled); }}
          >
            {rightCaption}
          </button>
        </div>
      )}
    </div>
  );
}
