import { silhouettePath, type BlobBox, type BlobShape } from './geometry';
import { format } from './motionTokens';
import type { Point } from './itemMotion';
import type { MoveTailFrame } from './move';

export interface SurfaceFrame {
  path: string;
  transform: string;
  fingerprint?: string;
  moving?: boolean;
  contentBlur?: number;
  tail?: MoveTailFrame;
}

export function staticFrame(
  box: BlobBox,
  point: Point,
  shape: BlobShape | undefined,
): SurfaceFrame {
  const x = box.x + point.x + (box.w * (1 - point.scale)) / 2;
  const y = box.y + point.y + (box.h * (1 - point.scaleY)) / 2;
  return {
    path: silhouettePath(0, 0, box.w, box.h, box.r, shape),
    transform: `translate(${format(x)} ${format(y)}) scale(${format(point.scale)} ${format(point.scaleY)})`,
  };
}

type Tail = [SVGCircleElement, SVGCircleElement, SVGCircleElement];

function createTail(blob: SVGPathElement): Tail | null {
  const parent = blob.parentElement;
  if (!parent) return null;
  const make = (name: string) => {
    const circle = blob.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'circle');
    circle.setAttribute('data-liquid-gooey-move-tail', name);
    circle.setAttribute('r', '0');
    parent.insertBefore(circle, blob);
    return circle;
  };
  return [make('lead'), make('mid-a'), make('mid-b')];
}

function paintCircle(circle: SVGCircleElement, x: number, y: number, r: number): void {
  circle.setAttribute('cx', String(x));
  circle.setAttribute('cy', String(y));
  circle.setAttribute('r', String(r));
}

/** One writer per item. Observed transforms and author filters stay caller-owned. */
export class LiquidPaint {
  private readonly circles: Tail | null;
  private blur: { author: string; applied: string } | null = null;
  private lastPaint: string | null = null;
  private lastTail: string | null = null;
  private transform = '';

  constructor(
    private readonly host: HTMLDivElement,
    private readonly blob: SVGPathElement,
    follow: boolean,
  ) {
    this.circles = follow ? createTail(blob) : null;
    host.style.transformOrigin = 'center';
  }

  private get ownsTransform(): boolean {
    return this.transform === this.host.style.transform;
  }

  setAnimating(active: boolean): void {
    this.host.style.willChange = active ? 'transform' : '';
  }

  applyHost(point: Point, observe: boolean): void {
    if (observe) {
      if (this.transform && this.ownsTransform) this.host.style.removeProperty('transform');
      this.transform = '';
      return;
    }
    const transform =
      `translate(${format(point.x)}px, ${format(point.y)}px) ` +
      `scale(${format(point.scale)}, ${format(point.scaleY)})`;
    if (this.transform === transform) return;
    this.transform = transform;
    this.host.style.transform = transform;
  }

  invalidate(): void {
    this.lastPaint = null;
  }

  write(frame: SurfaceFrame): boolean {
    const key = frame.fingerprint ?? `${frame.path}|${frame.transform}`;
    const changed = this.lastPaint !== key;
    if (changed) {
      this.lastPaint = key;
      this.blob.setAttribute('d', frame.path);
      this.blob.setAttribute('transform', frame.transform);
    }
    this.setBlur(frame.contentBlur ?? 0);
    const tailChanged = this.writeTail(frame.tail);
    return changed || tailChanged;
  }

  clearBlur(): void {
    if (!this.blur) return;
    const { style } = this.host;
    if (style.filter === this.blur.applied) style.filter = this.blur.author;
    this.blur = null;
  }

  private setBlur(blur: number): void {
    if (!Number.isFinite(blur) || blur <= 0.3) return this.clearBlur();
    const { style } = this.host;
    const current = style.filter;
    // Only our last write contains an engine blur. A new caller value replaces the whole filter.
    const author = this.blur?.applied === current ? this.blur.author : current;
    const prefix = author && author !== 'none' ? `${author} ` : '';
    const filter = `${prefix}blur(${format(blur)}px)`;
    if (current === filter) return;
    style.filter = filter;
    this.blur = { author, applied: style.filter };
  }

  hideTail(): void {
    if (!this.circles || this.lastTail === null) return;
    for (const circle of this.circles) circle.setAttribute('r', '0');
    this.lastTail = null;
  }

  private writeTail(frame: MoveTailFrame | undefined): boolean {
    if (!frame?.visible) {
      const changed = this.lastTail !== null;
      this.hideTail();
      return changed;
    }
    if (!this.circles || this.lastTail === frame.fingerprint) return false;
    paintCircle(this.circles[0], frame.cx, frame.cy, frame.radius);
    paintCircle(this.circles[1], frame.midACx, frame.midACy, frame.midARadius);
    paintCircle(this.circles[2], frame.midBCx, frame.midBCy, frame.midBRadius);
    this.lastTail = frame.fingerprint;
    return true;
  }

  dispose(): void {
    this.setAnimating(false);
    this.clearBlur();
    if (this.circles) for (const circle of this.circles) circle.remove();
  }
}
