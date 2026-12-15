import { afterEach, describe, expect, it } from 'vitest';

import {
  getLiquidGooeyBudget,
  resetLiquidGooeyBudgetForTests,
  setLiquidGooeyBudget,
} from './budget';
import { LiquidGooeyEngine } from './engine';
type LiquidGooeyItemConfig = Parameters<LiquidGooeyEngine['update']>[1];

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  resetLiquidGooeyBudgetForTests();
});

const linear = { duration: 160, ease: 'linear' };

function scene(options: Partial<ConstructorParameters<typeof LiquidGooeyEngine>[0]> = {}) {
  const group = document.createElement('div');
  group.style.cssText = 'position:relative;width:300px;height:100px';
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('data-liquid-gooey-silhouette', '');
  svg.style.position = 'absolute';
  group.append(svg);
  document.body.append(group);
  const engine = new LiquidGooeyEngine({
    getGroup: () => group,
    getFilterArea: () => 30_000,
    ...options,
  });
  cleanups.push(() => {
    engine.dispose();
    group.remove();
  });
  function add(id = 'a', config: LiquidGooeyItemConfig = {}, filter = 'contrast(1.1)') {
    const host = document.createElement('div');
    host.style.cssText = 'position:absolute;left:10px;top:12px;width:80px;height:40px';
    host.style.filter = filter;
    const child = document.createElement('div');
    child.style.cssText = 'width:100%;height:100%';
    host.append(child);
    const blob = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    group.append(host);
    svg.append(blob);
    const remove = engine.register({ id, host, blob, config });
    return { host, child, blob, remove };
  }
  return { engine, group, svg, add };
}

const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));

async function settle(engine: LiquidGooeyEngine) {
  const start = performance.now();
  while (engine.getDebugState().awake && performance.now() - start < 3500) await frame();
  expect(engine.getDebugState().awake).toBe(false);
}

describe('group animation ownership', () => {
  it('returns the only slot after the last item leaves during motion', () => {
    setLiquidGooeyBudget(1);
    const { engine, add } = scene();
    const { remove } = add();
    engine.update('a', { x: 40, transition: linear });
    expect(engine.getDebugState()).toMatchObject({ mode: 'animated', claimed: true });
    remove();
    expect(getLiquidGooeyBudget().activeGroups).toBe(0);
    expect(engine.getDebugState()).toMatchObject({ mode: 'static', claimed: false, awake: false });
  });

  it('keeps the group animated while a sibling snaps to its target', () => {
    const { engine, add } = scene();
    add();
    const sibling = add('b');
    engine.update('a', { x: 40, transition: linear });
    engine.update('b', { x: 18, transition: { duration: 0 } });
    expect(sibling.host.style.transform).toContain('18px');
    expect(getLiquidGooeyBudget().activeGroups).toBe(1);
    expect(engine.getDebugState()).toMatchObject({ mode: 'animated', claimed: true });
  });

  it('starts reduced, resumes, relinquishes the lease on reduction and stays reduced while idle', async () => {
    const { engine, add } = scene({ reducedMotion: true });
    const { host } = add();
    expect(engine.getDebugState().mode).toBe('reduced');
    engine.update('a', { x: 12, transition: linear });
    expect(host.style.transform).toContain('12px');
    expect(getLiquidGooeyBudget().activeGroups).toBe(0);
    engine.setReducedMotion(false);
    expect(engine.getDebugState().mode).toBe('static');
    engine.update('a', { x: 36, transition: linear });
    expect(getLiquidGooeyBudget().activeGroups).toBe(1);
    engine.setReducedMotion(true);
    expect(host.style.transform).toContain('36px');
    expect(getLiquidGooeyBudget().activeGroups).toBe(0);
    await settle(engine);
    expect(engine.getDebugState().mode).toBe('reduced');
  });

  it('reduces a static group and resumes without a lease', () => {
    const { engine, add } = scene();
    add();
    engine.setReducedMotion(true);
    expect(engine.getDebugState()).toMatchObject({ mode: 'reduced', claimed: false });
    engine.setReducedMotion(false);
    expect(engine.getDebugState()).toMatchObject({ mode: 'static', claimed: false });
  });

  it('snaps above the area ceiling, then reacquires and releases on settle', async () => {
    const { engine, add } = scene();
    const { host } = add();
    engine.update('a', { x: 42, transition: linear });
    engine.setFilterArea(500_000);
    expect(host.style.transform).toContain('42px');
    expect(engine.getDebugState()).toMatchObject({ mode: 'static', claimed: false });
    engine.setFilterArea(30_000);
    engine.update('a', { x: 80, transition: linear });
    expect(engine.getDebugState()).toMatchObject({ mode: 'animated', claimed: true });
    await settle(engine);
    expect(host.style.transform).toContain('80px');
    expect(engine.getDebugState()).toMatchObject({ mode: 'static', claimed: false });
  });

  it('disposes once and revives the same instance without a stale animation mode', async () => {
    const { engine, add } = scene();
    add();
    engine.update('a', { x: 32, transition: linear });
    engine.dispose();
    engine.dispose();
    expect(getLiquidGooeyBudget().activeGroups).toBe(0);
    const { blob } = add();
    await frame();
    expect(blob.getAttribute('d')).toBeTruthy();
    expect(engine.getDebugState()).toMatchObject({ mode: 'static', claimed: false });
  });
});

function clock() {
  let now = 0;
  let next = 0;
  const frames = new Map<number, FrameRequestCallback>();
  return {
    options: {
      now: () => now,
      requestFrame(callback: FrameRequestCallback) {
        frames.set(++next, callback);
        return next;
      },
      cancelFrame: (id: number) => {
        frames.delete(id);
      },
    },
    step(ms: number) {
      now += ms;
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((callback) => callback(now));
    },
  };
}

describe('item updates', () => {
  it('samples a delayed transition and retargets from the current pose without a jump', () => {
    const time = clock();
    const { engine, add } = scene(time.options);
    const { host, blob } = add();
    time.step(16);
    engine.update('a', { x: 80, scale: 1.4, scaleY: 0.8, transition: linear, delay: 40 });
    time.step(40);
    expect(host.style.transform).toContain('translate(0px, 0px)');
    time.step(80);
    expect(host.style.transform).toBe('translate(40px, 0px) scale(1.2, 0.9)');
    expect(blob.getAttribute('transform')).toBe('translate(42 14) scale(1.2 0.9)');
    engine.update('a', { x: 8, transition: linear });
    expect(host.style.transform).toContain('40px');
    time.step(80);
    expect(host.style.transform).toContain('24px');
    time.step(80);
    expect(host.style.transform).toContain('8px');
    expect(host.style.willChange).toBe('');
  });

  it('repaints an outline-only change after sleep and goes back to sleep without a lease', async () => {
    const { engine, add } = scene();
    const { blob } = add('a', { radius: 14, blob: { amplitude: 3, seed: 2 } });
    await settle(engine);
    const first = blob.getAttribute('d');
    expect(first).toContain(' C ');
    engine.update('a', { radius: 14, blob: { amplitude: 3, seed: 5 } });
    await frame();
    expect(blob.getAttribute('d')).not.toBe(first);
    expect(getLiquidGooeyBudget().activeGroups).toBe(0);
    engine.update('a', { radius: 14 });
    await frame();
    expect(blob.getAttribute('d')).toContain(' A ');
    await settle(engine);
    engine.update('a', { radius: 14 });
    expect(engine.getDebugState().awake).toBe(false);
  });

  it('switches transform ownership without applying a component offset twice', async () => {
    const { engine, add } = scene();
    const { host, child, blob } = add('a', { x: 15 });
    child.style.transform = 'translateX(20px)';
    await frame();
    expect(blob.getAttribute('transform')).toContain('translate(25 12)');
    engine.update('a', { x: 15, observe: true });
    await frame();
    expect(host.style.transform).toBe('');
    expect(blob.getAttribute('transform')).toContain('translate(30 12)');
    engine.update('a', { x: 15, observe: false });
    await frame();
    expect(host.style.transform).toContain('15px');
    expect(blob.getAttribute('transform')).toContain('translate(25 12)');
  });
});

describe('liquid paint ownership', () => {
  const morph = { shape: true, contentBlur: 6 };

  function startBlur() {
    const time = clock();
    const { engine, add } = scene(time.options);
    const { host, remove } = add('a', { morph });
    time.step(16);
    engine.update('a', { morph, x: 150, transition: linear });
    for (let i = 0; i < 4; i++) time.step(16);
    expect(host.style.filter).toMatch(/^contrast\(1\.1\) blur\(/);
    return { host, engine, time, remove };
  }

  it('composes cross-blur with the author filter and restores it on reduced motion', () => {
    const { engine, host } = startBlur();
    engine.setReducedMotion(true);
    expect(host.style.filter).toBe('contrast(1.1)');
    expect(host.style.willChange).toBe('');
  });

  it('keeps the latest caller filter when a sleeping Morph wrapper moves by CSS', async () => {
    const { engine, add } = scene();
    const { host, blob } = add('a', { morph }, 'grayscale(1)');
    await settle(engine);
    expect(blob.getAttribute('transform')).toContain('translate(50 32)');
    host.style.filter = 'grayscale(0)';
    await Promise.resolve();
    await settle(engine);
    expect(host.style.filter).toBe('grayscale(0)');
    host.style.left = '160px';
    await Promise.resolve();
    await frame();
    expect(host.style.filter).toMatch(/^grayscale\(0\) blur\([\d.]+px\)$/);
    await settle(engine);
    expect(host.style.filter).toBe('grayscale(0)');
    expect(blob.getAttribute('transform')).toContain('translate(200 32)');
  });

  it('composes one engine blur over an author replacement on successive frames', () => {
    const { host, engine, time } = startBlur();
    host.style.filter = 'grayscale(0)';
    for (let i = 0; i < 6; i++) {
      time.step(16);
      expect(host.style.filter).toMatch(/^grayscale\(0\) blur\([\d.]+px\)$/);
    }
    engine.setReducedMotion(true);
    expect(host.style.filter).toBe('grayscale(0)');
  });

  it.each(['reduce', 'detach', 'dispose'])(
    'does not undo a caller filter replacement just before %s',
    (action) => {
      const { host, engine, remove } = startBlur();
      host.style.filter = 'blur(2px)';
      if (action === 'reduce') engine.setReducedMotion(true);
      else if (action === 'detach') remove();
      else engine.dispose();
      expect(host.style.filter).toBe('blur(2px)');
    },
  );

  it('hides a moving tail under reduced motion and removes its circles on detach', () => {
    const time = clock();
    const { engine, add, svg } = scene({ ...time.options, follow: true });
    const { remove } = add();
    time.step(16);
    engine.update('a', { x: 160, transition: { duration: 0 } });
    for (let i = 0; i < 4; i++) time.step(16);
    const circles = [...svg.querySelectorAll('circle')];
    expect(circles).toHaveLength(3);
    expect(circles.some((circle) => Number(circle.getAttribute('r')) > 0)).toBe(true);
    engine.setReducedMotion(true);
    expect(circles.every((circle) => circle.getAttribute('r') === '0')).toBe(true);
    remove();
    expect(svg.querySelectorAll('circle')).toHaveLength(0);
  });
});

describe('measurement and registration lifetime', () => {
  it('ignores a stale cleanup after another host registers the same id', async () => {
    const { engine, add } = scene();
    const previous = add();
    const current = add();
    previous.remove();
    engine.update('a', { x: 44, transition: { duration: 0 } });
    await frame();
    expect(current.host.style.transform).toContain('44px');
    expect(current.blob.getAttribute('transform')).toContain('translate(54 12)');
    expect(engine.getDebugState().itemCount).toBe(1);
    current.remove();
    expect(engine.getDebugState().itemCount).toBe(0);
  });

  it('tracks a wrapper moved by CSS after the animation has gone to sleep', async () => {
    const { engine, add } = scene({ reducedMotion: true });
    const { host, blob } = add('a', { x: 24 });
    await settle(engine);
    expect(blob.getAttribute('transform')).toContain('translate(34 12)');
    host.style.left = '66px';
    await Promise.resolve();
    await frame();
    expect(blob.getAttribute('transform')).toContain('translate(90 12)');
    expect(getLiquidGooeyBudget().activeGroups).toBe(0);
    await settle(engine);
  });

  it('wakes for an observed child after sleep and tracks its rendered border box', async () => {
    const { engine, add } = scene();
    const { child, blob } = add('a', { observe: true });
    await settle(engine);
    child.style.transform = 'translate(30px, 7px)';
    await Promise.resolve();
    await frame();
    expect(blob.getAttribute('transform')).toContain('translate(40 19)');
    await settle(engine);
    expect(getLiquidGooeyBudget().activeGroups).toBe(0);
  });
});
