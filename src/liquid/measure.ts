import { measureRadius, normalizeRadius, offsetTo, type BlobBox } from './geometry';
import type { NormalizedConfig } from './itemMotion';

/** Padding can be requested before the first measured frame. */
export function featureBox(host: HTMLElement, last: BlobBox | null): BlobBox {
  return (
    last ?? {
      x: 0,
      y: 0,
      w: Math.max(1, host.offsetWidth),
      h: Math.max(1, host.offsetHeight),
      r: [0, 0, 0, 0],
    }
  );
}

export type BoxChange = 'first' | 'changed' | 'steady';

export function boxChange(last: BlobBox | null, box: BlobBox): BoxChange {
  if (!last) return 'first';
  const steady =
    Math.abs(last.x - box.x) < 0.01 &&
    Math.abs(last.y - box.y) < 0.01 &&
    Math.abs(last.w - box.w) < 0.01 &&
    Math.abs(last.h - box.h) < 0.01 &&
    last.r.every((value, index) => Math.abs(value - (box.r[index] ?? 0)) < 0.01);
  return steady ? 'steady' : 'changed';
}

/** A frame has one group rect. A transformed child already reports its rendered position. */
export function boxReader(group: HTMLElement) {
  let groupRect: DOMRect | undefined;
  return (host: HTMLDivElement, config: NormalizedConfig): BlobBox => {
    const target = (host.firstElementChild as HTMLElement | null) ?? host;
    const rect = config.observe ? target.getBoundingClientRect() : null;
    let x: number, y: number, w: number, h: number;
    if (rect && (rect.width > 0 || rect.height > 0)) {
      groupRect ??= group.getBoundingClientRect();
      x = rect.left - groupRect.left;
      y = rect.top - groupRect.top;
      w = rect.width || target.offsetWidth;
      h = rect.height || target.offsetHeight;
    } else {
      const element = config.observe ? target : host;
      ({ x, y } = offsetTo(element, group));
      w = element.offsetWidth || host.offsetWidth;
      h = element.offsetHeight || host.offsetHeight;
    }
    const r =
      config.radius === undefined ? measureRadius(target, w, h) : normalizeRadius(config.radius);
    return { x, y, w, h, r };
  };
}

const events = ['transitionrun', 'animationstart', 'pointerdown'];

/** Observe all item hosts with one ResizeObserver for the lifetime of the group. */
export class LayoutObserver {
  private readonly hosts = new Set<Node>();
  private resize: ResizeObserver | null = null;
  private mutations: MutationObserver | null = null;
  private group: HTMLElement | null = null;

  constructor(
    private readonly refresh: () => void,
    private readonly hasFrame: () => boolean,
  ) {}

  observe(host: HTMLElement, group: HTMLElement | null): void {
    this.hosts.add(host);
    if (typeof ResizeObserver !== 'undefined') {
      this.resize ??= new ResizeObserver(this.refresh);
      this.resize.observe(host);
    }
    if (this.group || !group || typeof MutationObserver === 'undefined') return;
    this.group = group;
    this.mutations = new MutationObserver((records) => {
      if (records.some(this.isExternal)) this.refresh();
    });
    this.mutations.observe(group, {
      attributes: true,
      attributeFilter: ['class', 'style'],
      childList: true,
      subtree: true,
    });
    for (const event of events) group.addEventListener(event, this.refresh, true);
    window.addEventListener('scroll', this.refresh, { capture: true, passive: true });
  }

  private isExternal = ({ target, attributeName }: MutationRecord): boolean => {
    if (target instanceof Element && target.closest('[data-liquid-gooey-silhouette]')) return false;
    // During motion the next frame already reads every host. At rest, a caller
    // moving the wrapper by style must wake us even when its transform is unchanged.
    return !(attributeName === 'style' && this.hasFrame() && this.hosts.has(target));
  };

  unobserve(host: HTMLElement): void {
    this.hosts.delete(host);
    this.resize?.unobserve(host);
  }

  disconnect(): void {
    this.hosts.clear();
    this.resize?.disconnect();
    this.mutations?.disconnect();
    this.mutations = null;
    if (!this.group) return;
    for (const event of events) this.group.removeEventListener(event, this.refresh, true);
    window.removeEventListener('scroll', this.refresh, true);
    this.group = null;
  }
}
