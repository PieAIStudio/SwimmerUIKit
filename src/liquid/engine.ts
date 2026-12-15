import type { BlobBox } from './geometry';
import { LayoutObserver, boxChange, boxReader, featureBox, type BoxChange } from './measure';
import { LiquidPaint, staticFrame, type SurfaceFrame } from './paint';
import {
  normalizeConfig,
  pointFrom,
  samePoint,
  sameBehavior,
  sameOutline,
  visualPoint,
  dynamicTarget,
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
  move: MoveState | null;
  evolve: EvolveState | null;
}

interface Measurement {
  entry: Entry;
  box: BlobBox;
  change: BoxChange;
}

interface EngineOptions {
  getGroup: () => HTMLElement | null;
  getFilterArea: () => number;
  reducedMotion?: boolean;
  onModeChange?: (mode: LiquidGooeyMotionMode) => void;
  onFeaturePaddingChange?: (padding: number) => void;
  follow?: boolean;
  now?: () => number;
  requestFrame?: (callback: FrameRequestCallback) => number;
  cancelFrame?: (handle: number) => void;
}

/**
 * One clock advances content, measures layout, then paints the group's SVG.
 * Optional effects supply deformation frames through the item config.
 */
export class LiquidGooeyEngine {
  private readonly items = new Map<string, Entry>();
  private readonly layout = new LayoutObserver(
    () => {
      this.touch();
      this.wake();
    },
    () => this.frame !== null,
  );

  // A request id can be zero. Keeping it through the callback also coalesces
  // wakeups during paint without a second flag or a second animation loop.
  private frame: number | null = null;
  private lastFrameTime: number | null = null;
  private lastActivity = 0;
  private mode: LiquidGooeyMotionMode;
  private budgetWarningEmitted = false;
  private filterArea = 0;
  private featurePadding = 0;
  private moveOptions: ReturnType<typeof resolveMoveOptions> | null = null;

  constructor(private readonly options: EngineOptions) {
    this.mode = options.reducedMotion ? 'reduced' : 'static';
  }

  register(registration: LiquidGooeyItemRegistration): () => void {
    this.unregister(registration.id);
    const config = normalizeConfig(registration.config);
    const initial = pointFrom(config);
    const entry: Entry = {
      ...registration,
      config,
      target: initial,
      current: initial,
      motion: null,
      lastBox: null,
      paint: new LiquidPaint(
        registration.host,
        registration.blob,
        this.options.follow === true && !config.deformation,
      ),
      move: null,
      evolve: null,
    };
    entry.paint.applyHost(entry.current, entry.config.observe);
    this.items.set(entry.id, entry);
    this.updateFeaturePadding();
    this.layout.observe(entry.host, this.options.getGroup());
    this.touch();
    this.wake();
    return () => {
      if (this.items.get(entry.id) === entry) this.unregister(entry.id);
    };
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
    const animate = contentMoves || this.options.follow || this.isDynamic(entry);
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
    this.wake();
  }

  wake(): void {
    if (!this.items.size || this.frame !== null) return;
    this.frame = this.options.requestFrame
      ? this.options.requestFrame(this.loop)
      : requestAnimationFrame(this.loop);
  }

  dispose(): void {
    for (const entry of this.items.values()) this.detach(entry);
    this.items.clear();
    this.stop();
    this.budgetWarningEmitted = false;
  }

  private stop(): void {
    this.layout.disconnect();
    if (this.frame !== null) {
      if (this.options.cancelFrame) this.options.cancelFrame(this.frame);
      else cancelAnimationFrame(this.frame);
    }
    this.frame = null;
    this.lastFrameTime = null;
    this.changeMotion('settle');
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
      awake: this.frame !== null,
      mode: this.mode,
      itemCount: this.items.size,
      claimed: this.claimed,
      filterArea: this.filterArea,
      featurePadding: this.featurePadding,
    };
  }

  private now(): number {
    return this.options.now?.() ?? performance.now();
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
    this.options.onModeChange?.(next);
  }

  private ensureClaim(): boolean {
    if (this.mode !== 'static') return this.claimed;
    const areaFromHost = this.options.getFilterArea();
    if (Number.isFinite(areaFromHost)) this.filterArea = Math.max(0, areaFromHost);
    if (!tryAcquireLiquidGooeyAnimation(this.filterArea)) {
      this.warnBudgetFallback();
      return false;
    }
    this.moveOptions = resolveMoveOptions(this.options.getGroup());
    this.changeMotion('acquire');
    return true;
  }

  // Warn once in every build. A dev-only guard is folded away when this
  // package is built and would silently hide degradation in consuming apps.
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

  private isDynamic(entry: Entry): boolean {
    return (
      entry.config.deformation !== undefined ||
      (entry.config.morph !== undefined &&
        resolveMorphShape(this.options.getGroup(), entry.config.morph))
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
      if (entry.config.deformation) {
        next = Math.max(
          next,
          entry.config.deformation.padding(
            this.options.getGroup(),
            featureBox(entry.host, entry.lastBox),
          ),
        );
      } else if (this.isDynamic(entry)) {
        next = Math.max(next, evolveFilterPadding(this.options.getGroup(), entry.config.morph));
      }
    }
    if (Math.abs(next - this.featurePadding) < 0.5) return;
    this.featurePadding = next;
    this.options.onFeaturePaddingChange?.(next);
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

  private dynamicFrame(entry: Entry, box: BlobBox, dt: number, first: boolean): SurfaceFrame {
    const target = dynamicTarget(box, visualPoint(entry.config, entry.current));
    const snap = this.reducedMotion || (!this.claimed && !first);
    const group = this.options.getGroup();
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
    const target = dynamicTarget(box, visualPoint(entry.config, entry.current));
    entry.move ??= createMoveState(target);
    if (this.reducedMotion) snapMoveState(entry.move, target);
    this.moveOptions ??= resolveMoveOptions(this.options.getGroup());
    return advanceMove(entry.move, target, box, this.reducedMotion ? 0 : dt, this.moveOptions);
  }

  private surfaceFrame({ entry, box, change }: Measurement, dt: number): SurfaceFrame {
    const dynamic = this.isDynamic(entry);
    // A web layout change may start movement independently of a React update.
    if (
      change === 'changed' &&
      this.mode === 'static' &&
      (dynamic || this.options.follow) &&
      !this.ensureClaim()
    ) {
      if (dynamic) {
        this.resetDynamicEntry(entry);
        this.snapEntry(entry);
      } else this.resetMoveEntry(entry);
    }
    if (dynamic) return this.dynamicFrame(entry, box, dt, change === 'first');
    if (this.options.follow) return this.followFrame(entry, box, dt);
    return staticFrame(box, visualPoint(entry.config, entry.current), entry.config.blob);
  }

  private renderGroup(group: HTMLElement, dt: number): boolean {
    // Finish all layout reads before the first SVG write. Each box carries
    // one change classification, with no parallel id sets to reconcile.
    const read = boxReader(group);
    const measurements: Measurement[] = [];
    for (const entry of this.items.values()) {
      const box = read(entry.host, entry.config);
      const change = boxChange(entry.lastBox, box);
      if (change !== 'steady') {
        entry.lastBox = box;
        entry.paint.invalidate();
      }
      measurements.push({ entry, box, change });
    }
    this.updateFeaturePadding();
    let active = false;
    for (const measurement of measurements) {
      const { entry, change } = measurement;
      const frame = this.surfaceFrame(measurement, dt);
      if (entry.paint.write(frame) || change !== 'steady' || (this.claimed && frame.moving))
        active = true;
    }
    return active;
  }

  private loop = (now: number): void => {
    if (!this.items.size) return;
    const dt =
      this.lastFrameTime === null ? 1 / 60 : Math.max(0, (now - this.lastFrameTime) / 1000);
    this.lastFrameTime = now;
    let moving = false;
    for (const entry of this.items.values()) {
      if (this.advanceEntry(entry, now)) moving = true;
    }
    const group = this.options.getGroup();
    const painted = group && this.renderGroup(group, dt);
    if (moving || painted) this.touch(now);
    this.frame = null;
    if (now - this.lastActivity < 500) {
      this.wake();
      return;
    }
    this.lastFrameTime = null;
    this.changeMotion('settle');
  };

  private detach(entry: Entry): void {
    this.layout.unobserve(entry.host);
    entry.paint.dispose();
    entry.config.deformation?.reset(entry.host);
  }

  private unregister(id: string): void {
    const entry = this.items.get(id);
    if (!entry) return;
    this.detach(entry);
    this.items.delete(id);
    this.updateFeaturePadding();
    if (!this.items.size) this.stop();
  }
}
