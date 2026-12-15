import { afterEach, describe, expect, it } from 'vitest';

import {
  getLiquidGooeyBudget,
  resetLiquidGooeyBudgetForTests,
  setLiquidGooeyBudget,
} from './budget';
import { LiquidGooeyEngine, type LiquidGooeyItemConfig } from './engine';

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
  function add(id = 'a', config: LiquidGooeyItemConfig = {}) {
    const host = document.createElement('div');
    host.style.cssText =
      'position:absolute;left:10px;top:12px;width:80px;height:40px;filter:contrast(1.1)';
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
