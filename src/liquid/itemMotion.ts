import type { LiquidDeformation } from './deformation';
import type { EvolveTarget, MorphTuning } from './evolve';
import type { BlobBox, BlobShape, CornerRadii } from './geometry';
import type { Transition } from './spring';
import { finite } from './motionTokens';

export interface LiquidGooeyItemConfig {
  effect?: 'morph';
  morph?: MorphTuning;
  deformation?: LiquidDeformation;
  /** Follow the child's rendered rect instead of applying the component transform. */
  observe?: boolean;
  x?: number;
  y?: number;
  scale?: number;
  /**
   * Vertical scale, when it differs from `scale`. Squash and stretch is the
   * difference between a control that shrinks and one made of jelly, and it
   * needs the two axes to disagree.
   */
  scaleY?: number;
  transition?: Transition;
  delay?: number;
  radius?: number | CornerRadii;
  /** Pour the silhouette's outline outward instead of leaving it a rectangle. */
  blob?: BlobShape;
}

export type NormalizedConfig = LiquidGooeyItemConfig & Point & { observe: boolean };

export interface Point {
  x: number;
  y: number;
  scale: number;
  scaleY: number;
}

export interface Motion {
  from: Point;
  start: number;
  duration: number;
  ease: (progress: number) => number;
}

export function normalizeConfig(config: LiquidGooeyItemConfig): NormalizedConfig {
  const normalized = {
    ...config,
    observe: config.observe ?? false,
    x: finite(config.x, 0),
    y: finite(config.y, 0),
    scale: Math.max(0.01, finite(config.scale, 1)),
    scaleY: Math.max(0.01, finite(config.scaleY ?? config.scale, 1)),
  };
  if (config.delay !== undefined) normalized.delay = Math.max(0, finite(config.delay, 0));
  return normalized;
}

export function pointFrom(config: NormalizedConfig): Point {
  return { x: config.x, y: config.y, scale: config.scale, scaleY: config.scaleY };
}

export function samePoint(a: Point, b: Point): boolean {
  return a.x === b.x && a.y === b.y && a.scale === b.scale && a.scaleY === b.scaleY;
}

export function sameBehavior(a: NormalizedConfig, b: NormalizedConfig): boolean {
  return (
    a.effect === b.effect &&
    a.observe === b.observe &&
    JSON.stringify(a.morph) === JSON.stringify(b.morph) &&
    a.deformation === b.deformation &&
    JSON.stringify(a.transition) === JSON.stringify(b.transition) &&
    a.delay === b.delay &&
    JSON.stringify(a.radius) === JSON.stringify(b.radius)
  );
}

// A shape-only edit needs a fresh path, never a motion lease.
export function sameOutline(a: BlobShape | undefined, b: BlobShape | undefined): boolean {
  return (
    a === b ||
    (a?.amplitude === b?.amplitude &&
      a?.seed === b?.seed &&
      a?.lobes === b?.lobes &&
      a?.phase === b?.phase)
  );
}

const identity: Point = { x: 0, y: 0, scale: 1, scaleY: 1 };

/** An observed box already includes its child's transforms. */
export function visualPoint(config: NormalizedConfig, current: Point): Point {
  return config.observe ? identity : current;
}

/** At completion, null tells the host to snap exactly to its target. */
export function sampleMotion(motion: Motion, target: Point, now: number): Point | null {
  const progress = Math.max(0, (now - motion.start) / motion.duration);
  if (progress >= 1) return null;
  const eased = motion.ease(progress);
  return {
    x: motion.from.x + (target.x - motion.from.x) * eased,
    y: motion.from.y + (target.y - motion.from.y) * eased,
    scale: motion.from.scale + (target.scale - motion.from.scale) * eased,
    scaleY: motion.from.scaleY + (target.scaleY - motion.from.scaleY) * eased,
  };
}

export function dynamicTarget(box: BlobBox, point: Point): EvolveTarget {
  return {
    cx: box.x + box.w / 2 + point.x,
    cy: box.y + box.h / 2 + point.y,
    scale: point.scale,
    scaleY: point.scaleY,
    w: box.w,
    h: box.h,
    r: box.r[0] ?? 0,
  };
}
