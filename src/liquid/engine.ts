import { measureRadius, normalizeRadius, offsetTo, type BlobBox } from './geometry';
import { LiquidPaint, staticFrame, type SurfaceFrame } from './paint';
import {
  normalizeConfig,
  pointFrom,
  samePoint,
  sameBehavior,
  sameOutline,
  visualPoint,
  sampleMotion,
  type LiquidGooeyItemConfig,
  type Motion,
  type NormalizedConfig,
  type Point,
} from './itemMotion';
import {
  getLiquidGooeyBudget,
  releaseLiquidGooeyAnimation,
  tryAcquireLiquidGooeyAnimation,
} from './budget';
import {
  advanceMove,
  createMoveState,
  resolveMoveOptions,
  snapMoveState,
  type MoveState,
  type MoveTarget,
} from './move';
import {
  advanceEvolve,
  createEvolveState,
  evolveFilterPadding,
  resolveEvolveOptions,
  resolveMorphShape,
  snapEvolveState,
  type EvolveState,
} from './evolve';
import { easingFunction, resolveTransition } from './spring';

export type LiquidGooeyMotionMode = 'static' | 'animated' | 'reduced';

type MotionEvent = 'acquire' | 'settle' | 'reduce' | 'resume';

// The group owns a budget slot exactly while animated. A single item snapping
// cannot release the group while another item is still moving.
const motionTransitions = {
  static: { acquire: 'animated', settle: 'static', reduce: 'reduced', resume: 'static' },
  animated: { acquire: 'animated', settle: 'static', reduce: 'reduced', resume: 'animated' },
  reduced: { acquire: 'reduced', settle: 'reduced', reduce: 'reduced', resume: 'static' },
} as const satisfies Record<LiquidGooeyMotionMode, Record<MotionEvent, LiquidGooeyMotionMode>>;

export interface LiquidGooeyItemRegistration {
  id: string;
  host: HTMLDivElement;
  blob: SVGPathElement;
  config: LiquidGooeyItemConfig;
}

interface Entry extends LiquidGooeyItemRegistration {
  config: NormalizedConfig;
  target: Point;
  current: Point;
  motion: Motion | null;
  lastBox: BlobBox | null;
  paint: LiquidPaint;
  resizeObserver: ResizeObserver | null;
  move: MoveState | null;
  evolve: EvolveState | null;
}

function sameBox(a: BlobBox | null, b: BlobBox): boolean {
  return Boolean(
    a &&
    Math.abs(a.x - b.x) < 0.01 &&
    Math.abs(a.y - b.y) < 0.01 &&
    Math.abs(a.w - b.w) < 0.01 &&
    Math.abs(a.h - b.h) < 0.01 &&
    a.r.every((value, index) => Math.abs(value - (b.r[index] ?? 0)) < 0.01),
  );
}

/**
 * One per-group clock for component-driven morph motion.
 *
 * It writes the real DOM wrapper and its SVG path in the same tick. This is
 * intentionally smaller than a general measurement engine: this kit supports
 * component-driven Morph shape evolution, observed Bend geometry, and the
 * adopted Move follow surface. Image melt, dissolve, and snapshot observers
 * remain outside this package boundary.
 */
export class LiquidGooeyEngine {
  private readonly getGroup: () => HTMLElement | null;

  private readonly getFilterArea: () => number;

  private readonly onModeChange: ((mode: LiquidGooeyMotionMode) => void) | undefined;

  private readonly onFeaturePaddingChange: ((padding: number) => void) | undefined;

  private readonly nowFn: () => number;

  private readonly requestFrame: (callback: FrameRequestCallback) => number;

  private readonly cancelFrame: (handle: number) => void;

  private readonly follow: boolean;

  private readonly items = new Map<string, Entry>();

  private readonly removeListeners: Array<() => void> = [];

  private mutationObserver: MutationObserver | null = null;

  private awake = false;

  private raf = 0;

  private needsPaint = false;

  private lastActivity = 0;

  private budgetWarningEmitted = false;

  private filterArea = 0;

  private featurePadding = 0;

  private mode: LiquidGooeyMotionMode;

  private lastFrameTime: number | null = null;

  private moveOptions: ReturnType<typeof resolveMoveOptions> | null = null;

  private disposed = false;

  constructor(options: {
    getGroup: () => HTMLElement | null;
    getFilterArea: () => number;
    reducedMotion?: boolean;
    onModeChange?: (mode: LiquidGooeyMotionMode) => void;
    onFeaturePaddingChange?: (padding: number) => void;
    follow?: boolean;
    now?: () => number;
    requestFrame?: (callback: FrameRequestCallback) => number;
    cancelFrame?: (handle: number) => void;
  }) {
    this.getGroup = options.getGroup;
    this.getFilterArea = options.getFilterArea;
    this.mode = options.reducedMotion ? 'reduced' : 'static';
    this.onModeChange = options.onModeChange;
    this.onFeaturePaddingChange = options.onFeaturePaddingChange;
    this.follow = options.follow ?? false;
    this.nowFn = options.now ?? (() => performance.now());
    this.requestFrame = options.requestFrame ?? ((callback) => requestAnimationFrame(callback));
    this.cancelFrame = options.cancelFrame ?? ((handle) => cancelAnimationFrame(handle));
  }

  register(registration: LiquidGooeyItemRegistration): () => void {
    this.revive();
    this.unregister(registration.id);
    const config = normalizeConfig(registration.config);
    const entry: Entry = {
      ...registration,
      config,
      target: pointFrom(config),
      current: pointFrom(config),
      motion: null,
      lastBox: null,
      paint: new LiquidPaint(
        registration.host,
        registration.blob,
        this.follow && !config.deformation,
      ),
      resizeObserver: null,
      move: null,
      evolve: null,
    };
    entry.paint.applyHost(entry.current, entry.config.observe);
    if (typeof ResizeObserver !== 'undefined') {
      entry.resizeObserver = new ResizeObserver(() => {
        this.touch();
        this.wake();
      });
      entry.resizeObserver.observe(entry.host);
    }
    this.items.set(entry.id, entry);
    this.updateFeaturePadding();
    this.ensureSources();
    this.touch();
    this.wake();
    return () => this.unregister(entry.id);
  }

  update(id: string, configInput: LiquidGooeyItemConfig): void {
    const entry = this.items.get(id);
    if (!entry) return;
    const config = normalizeConfig(configInput);
    const target = pointFrom(config);
    const targetChanged = !samePoint(entry.target, target);
    const behaviorChanged = !sameBehavior(entry.config, config);
    const observeChanged = entry.config.observe !== config.observe;
    const outlineChanged = !sameOutline(entry.config.blob, config.blob);
    if (entry.config.deformation !== config.deformation)
      entry.config.deformation?.reset(entry.host);
    entry.config = config;
    this.updateFeaturePadding();
    if (targetChanged) {
      const now = this.now();
      this.advanceEntry(entry, now);
      entry.target = target;
      this.moveToTarget(entry, now);
      this.touch(now);
    } else if (behaviorChanged) {
      if (observeChanged) this.snapEntry(entry);
      entry.paint.invalidate();
      if (!this.isDynamic(entry)) this.resetDynamicEntry(entry);
      else if (!this.reducedMotion && !this.ensureClaim()) this.snapAndReset(entry);
      this.touch();
    } else if (outlineChanged) {
      this.touch();
    } else return;
    this.wake();
  }

  private moveToTarget(entry: Entry, now: number): void {
    if (this.reducedMotion) return this.snapAndReset(entry);
    const { duration, easing } = resolveTransition(entry.config.transition);
    const contentMoves = duration > 0;
    const animate = contentMoves || this.follow || this.isDynamic(entry);
    if (!animate || !this.ensureClaim()) return this.snapAndReset(entry);
    // Follow can animate the silhouette independently of a jumping host.
    // An observed host is already moved by the caller.
    if (!contentMoves || entry.config.observe) {
      this.snapEntry(entry);
      entry.paint.invalidate();
      return;
    }
    entry.motion = {
      from: entry.current,
      start: now + (entry.config.delay ?? 0),
      duration,
      ease: easingFunction(easing),
    };
    entry.paint.setAnimating(true);
  }

  private snapAndReset(entry: Entry): void {
    this.snapEntry(entry);
    this.resetMoveEntry(entry);
    this.resetDynamicEntry(entry);
  }

  setReducedMotion(reduced: boolean): void {
    if (this.reducedMotion === reduced) return;
    if (reduced) {
      for (const entry of this.items.values()) this.snapAndReset(entry);
    }
    this.changeMotion(reduced ? 'reduce' : 'resume');
    this.touch();
    this.needsPaint = true;
    this.wake();
  }

  setFilterArea(areaInput: number): void {
    const area = Number.isFinite(areaInput) ? Math.max(0, areaInput) : Infinity;
    if (Math.abs(area - this.filterArea) < 0.5) return;
    this.filterArea = area;
    if (this.claimed && area > getLiquidGooeyBudget().maxFilterArea) {
      for (const entry of this.items.values()) this.snapAndReset(entry);
      this.changeMotion('settle');
    }
    this.needsPaint = true;
    this.wake();
  }

  wake(): void {
    if (this.disposed || this.items.size === 0) return;
    this.needsPaint = true;
    if (this.awake) return;
    this.awake = true;
    this.raf = this.requestFrame(this.loop);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.raf) this.cancelFrame(this.raf);
    this.mutationObserver?.disconnect();
    this.removeListeners.forEach((remove) => remove());
    for (const entry of this.items.values()) this.detach(entry);
    this.items.clear();
    this.changeMotion('settle');
    this.awake = false;
    this.lastFrameTime = null;
  }

  /** Test/debug evidence without exposing the internals of an item. */
  getDebugState(): {
    awake: boolean;
    mode: LiquidGooeyMotionMode;
    itemCount: number;
    claimed: boolean;
    filterArea: number;
    featurePadding: number;
  } {
    return {
      awake: this.awake,
      mode: this.mode,
      itemCount: this.items.size,
      claimed: this.claimed,
      filterArea: this.filterArea,
      featurePadding: this.featurePadding,
    };
  }

  private now(): number {
    return this.nowFn();
  }

  private touch(now = this.now()): void {
    this.lastActivity = now;
  }

  private get reducedMotion(): boolean {
    return this.mode === 'reduced';
  }

  private get claimed(): boolean {
    return this.mode === 'animated';
  }

  private changeMotion(event: MotionEvent): void {
    const next = motionTransitions[this.mode][event];
    if (this.mode === next) return;
    if (this.claimed) releaseLiquidGooeyAnimation();
    this.mode = next;
    this.onModeChange?.(next);
  }

  private ensureClaim(): boolean {
    if (this.mode !== 'static') return this.claimed;
    const areaFromHost = this.getFilterArea();
    if (Number.isFinite(areaFromHost)) this.filterArea = Math.max(0, areaFromHost);
    if (!tryAcquireLiquidGooeyAnimation(this.filterArea)) {
      this.warnBudgetFallback();
      return false;
    }
    this.moveOptions = resolveMoveOptions(this.getGroup());
    this.changeMotion('acquire');
    return true;
  }

  /**
   * Say, once, that this group stopped animating.
   *
   * Deliberately not gated on a development flag. `import.meta.env.DEV`
   * is resolved when *this package* is built, not when the app using it is,
   * so a dev-only guard here is baked to `false` in the published artifact
   * and the warning never reaches anyone. That is what happened: the kit
   * shipped a diagnostic for silent degradation that was itself silent.
   *
   * A group that quietly stops animating is a product defect the consumer
   * needs to see, in whatever build they are running. Once per engine.
   */
  private warnBudgetFallback(): void {
    if (this.budgetWarningEmitted) return;
    this.budgetWarningEmitted = true;
    const budget = getLiquidGooeyBudget();
    const reason =
      budget.activeGroups >= budget.maxAnimatedGroups
        ? 'the active-group limit is reached'
        : 'the filter-area limit is exceeded';
    console.warn(
      `LiquidGroup: the liquid animation budget is insufficient (${reason}); ` +
        'degrading to static rendering for this group.',
    );
  }

  private revive(): void {
    if (!this.disposed) return;
    this.disposed = false;
    this.mutationObserver = null;
    this.removeListeners.length = 0;
    this.lastFrameTime = null;
    this.budgetWarningEmitted = false;
  }

  private isDeformed(entry: Entry): boolean {
    return entry.config.deformation !== undefined;
  }

  private isShape(entry: Entry): boolean {
    return (
      !this.isDeformed(entry) &&
      entry.config.morph !== undefined &&
      resolveMorphShape(this.getGroup(), entry.config.morph)
    );
  }

  private isDynamic(entry: Entry): boolean {
    return this.isDeformed(entry) || this.isShape(entry);
  }

  private featureBox(entry: Entry): BlobBox {
    return (
      entry.lastBox ?? {
        x: 0,
        y: 0,
        w: Math.max(1, entry.host.offsetWidth),
        h: Math.max(1, entry.host.offsetHeight),
        r: [0, 0, 0, 0],
      }
    );
  }

  /**
   * Feature slack is the largest real expansion any item can request. The
   * group filter covers one shared raster, so max (not sum) is the physical
   * union while still making both content blur and Bend visible to the budget.
   */
  private updateFeaturePadding(): void {
    let next = 0;
    for (const entry of this.items.values()) {
      const box = this.featureBox(entry);
      if (this.isDeformed(entry)) {
        next = Math.max(next, entry.config.deformation!.padding(this.getGroup(), box));
      } else if (this.isShape(entry)) {
        next = Math.max(next, evolveFilterPadding(this.getGroup(), entry.config.morph));
      }
    }
    if (Math.abs(next - this.featurePadding) < 0.5) return;
    this.featurePadding = next;
    this.onFeaturePaddingChange?.(next);
  }

  private resetDynamicEntry(entry: Entry): void {
    entry.evolve = null;
    entry.paint.clearBlur();
    entry.config.deformation?.reset(entry.host);
    entry.paint.invalidate();
  }

  private snapEntry(entry: Entry): void {
    entry.current = entry.target;
    entry.motion = null;
    entry.paint.setAnimating(false);
    entry.paint.applyHost(entry.current, entry.config.observe);
  }

  private resetMoveEntry(entry: Entry): void {
    entry.move = null;
    entry.paint.invalidate();
    entry.paint.hideTail();
  }

  private advanceEntry(entry: Entry, now: number): boolean {
    if (!entry.motion) return false;
    const current = entry.config.observe ? null : sampleMotion(entry.motion, entry.target, now);
    if (!current) {
      this.snapEntry(entry);
      return false;
    }
    entry.current = current;
    entry.paint.applyHost(entry.current, entry.config.observe);
    return true;
  }

  private readBox(entry: Entry, group: HTMLElement): BlobBox {
    const target = (entry.host.firstElementChild as HTMLElement | null) ?? entry.host;
    let offset = offsetTo(entry.host, group);
    let width = entry.host.offsetWidth;
    let height = entry.host.offsetHeight;
    if (entry.config.observe) {
      const targetRect = target.getBoundingClientRect();
      const groupRect = group.getBoundingClientRect();
      if (targetRect.width > 0 || targetRect.height > 0) {
        offset = { x: targetRect.left - groupRect.left, y: targetRect.top - groupRect.top };
        width = targetRect.width || target.offsetWidth;
        height = targetRect.height || target.offsetHeight;
      } else {
        offset = offsetTo(target, group);
        width = target.offsetWidth || entry.host.offsetWidth;
        height = target.offsetHeight || entry.host.offsetHeight;
      }
    }
    const radii =
      entry.config.radius === undefined
        ? measureRadius(target, width, height)
        : normalizeRadius(entry.config.radius);
    return { x: offset.x, y: offset.y, w: width, h: height, r: radii };
  }

  private dynamicTarget(
    entry: Entry,
    box: BlobBox,
  ): MoveTarget & { w: number; h: number; r: number } {
    const point = visualPoint(entry.config, entry.current);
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

  private dynamicFrame(entry: Entry, box: BlobBox, dt: number, first: boolean): SurfaceFrame {
    const target = this.dynamicTarget(entry, box);
    const snap = this.reducedMotion || (!this.claimed && !first);
    const group = this.getGroup();
    if (entry.config.deformation) {
      return entry.config.deformation.paint({ group, host: entry.host, target, box, dt, snap });
    }
    entry.evolve ??= createEvolveState(target);
    if (snap) snapEvolveState(entry.evolve, target);
    const options = resolveEvolveOptions(group, entry.config.morph);
    return advanceEvolve(
      entry.evolve,
      target,
      snap ? 0 : dt,
      this.now(),
      options,
      entry.config.blob,
    );
  }

  private followFrame(entry: Entry, box: BlobBox, dt: number): SurfaceFrame {
    const target = this.dynamicTarget(entry, box);
    entry.move ??= createMoveState(target);
    if (this.reducedMotion) snapMoveState(entry.move, target);
    this.moveOptions ??= resolveMoveOptions(this.getGroup());
    return advanceMove(entry.move, target, box, this.reducedMotion ? 0 : dt, this.moveOptions);
  }

  private surfaceFrame(
    entry: Entry,
    box: BlobBox,
    dt: number,
    first: boolean,
    changed: boolean,
  ): SurfaceFrame {
    const dynamic = this.isDynamic(entry);
    // A web layout change may start movement independently of a React update.
    if (
      !first &&
      changed &&
      this.mode === 'static' &&
      (dynamic || this.follow) &&
      !this.ensureClaim()
    ) {
      if (dynamic) {
        this.resetDynamicEntry(entry);
        this.snapEntry(entry);
      } else this.resetMoveEntry(entry);
    }
    if (dynamic) return this.dynamicFrame(entry, box, dt, first);
    if (this.follow) return this.followFrame(entry, box, dt);
    return staticFrame(box, visualPoint(entry.config, entry.current), entry.config.blob);
  }

  private loop = (now: number): void => {
    this.raf = 0;
    if (this.disposed || this.items.size === 0) {
      this.awake = false;
      return;
    }

    const dt =
      this.lastFrameTime === null ? 1 / 60 : Math.max(0, (now - this.lastFrameTime) / 1000);
    this.lastFrameTime = now;

    let moving = false;
    for (const entry of this.items.values()) {
      if (this.advanceEntry(entry, now)) moving = true;
    }

    const group = this.getGroup();
    let geometryChanged = false;
    if (group) {
      const boxes = new Map<string, BlobBox>();
      const firstBoxIds = new Set<string>();
      const changedBoxIds = new Set<string>();
      for (const entry of this.items.values()) boxes.set(entry.id, this.readBox(entry, group));
      for (const entry of this.items.values()) {
        const box = boxes.get(entry.id);
        if (!box) continue;
        const isFirstBox = entry.lastBox === null;
        const boxChanged = !sameBox(entry.lastBox, box);
        if (isFirstBox) firstBoxIds.add(entry.id);
        if (boxChanged) changedBoxIds.add(entry.id);
        if (boxChanged) {
          entry.lastBox = box;
          entry.paint.invalidate();
          geometryChanged = true;
        }
      }
      this.updateFeaturePadding();
      for (const entry of this.items.values()) {
        const box = boxes.get(entry.id);
        if (!box) continue;
        const isFirstBox = firstBoxIds.has(entry.id);
        const boxChanged = changedBoxIds.has(entry.id);
        const frame = this.surfaceFrame(entry, box, dt, isFirstBox, boxChanged);
        if (entry.paint.write(frame)) geometryChanged = true;
        if (this.claimed && frame.moving) moving = true;
      }
    }

    this.needsPaint = false;
    if (moving || geometryChanged) this.touch(now);
    const stillWithinSettleWindow = now - this.lastActivity < 500;
    if (moving || this.needsPaint || stillWithinSettleWindow) {
      this.raf = this.requestFrame(this.loop);
      return;
    }

    this.awake = false;
    this.changeMotion('settle');
    this.lastFrameTime = null;
  };

  private ensureSources(): void {
    if (this.mutationObserver) return;
    const group = this.getGroup();
    if (!group || typeof MutationObserver === 'undefined') return;
    this.mutationObserver = new MutationObserver((mutations) => {
      let externalChange = false;
      for (const mutation of mutations) {
        const target = mutation.target;
        if (target instanceof Element && target.closest('[data-liquid-gooey-silhouette]')) {
          continue;
        }
        if (mutation.type === 'attributes' && mutation.attributeName === 'style') {
          const entry = [...this.items.values()].find((item) => item.host === target);
          if (entry?.paint.ownsTransform) continue;
        }
        externalChange = true;
        break;
      }
      if (externalChange) {
        this.touch();
        this.wake();
      }
    });
    this.mutationObserver.observe(group, {
      attributes: true,
      attributeFilter: ['class', 'style'],
      childList: true,
      subtree: true,
    });

    const wake = (): void => {
      this.touch();
      this.wake();
    };
    for (const event of ['transitionrun', 'animationstart', 'pointerdown']) {
      group.addEventListener(event, wake, true);
      this.removeListeners.push(() => group.removeEventListener(event, wake, true));
    }
    window.addEventListener('scroll', wake, { capture: true, passive: true });
    this.removeListeners.push(() => window.removeEventListener('scroll', wake, true));
  }

  private detach(entry: Entry): void {
    entry.resizeObserver?.disconnect();
    entry.paint.dispose();
    entry.config.deformation?.reset(entry.host);
  }

  private unregister(id: string): void {
    const entry = this.items.get(id);
    if (!entry) return;
    this.detach(entry);
    this.items.delete(id);
    this.updateFeaturePadding();
    if (this.items.size === 0) {
      if (this.raf) this.cancelFrame(this.raf);
      this.raf = 0;
      this.awake = false;
      this.changeMotion('settle');
      this.lastFrameTime = null;
      this.featurePadding = 0;
      this.onFeaturePaddingChange?.(0);
    }
  }
}
