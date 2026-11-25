import test from 'node:test';
import assert from 'node:assert/strict';

import { interpolateCamera, classifyGesture, isDoubleTap } from '../public/views/v2-graph.js';

const close = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

test('interpolateCamera hits both ends exactly', () => {
  const from = { tx: 40, ty: -20, scale: 0.5 };
  const to = { tx: -300, ty: 120, scale: 1.6 };
  assert.deepEqual(interpolateCamera(from, to, 0), from);
  assert.deepEqual(interpolateCamera(from, to, 1), to);
  const end = interpolateCamera(from, to, 1 - 1e-12);
  assert.ok(close(end.tx, to.tx, 1e-6) && close(end.ty, to.ty, 1e-6) && close(end.scale, to.scale, 1e-9));
});

test('interpolateCamera keeps a zoom anchor fixed on screen throughout', () => {
  // Zoom 2x around screen point (200, 150), the same maths as zoomAround().
  const from = { tx: 30, ty: 10, scale: 0.8 };
  const px = 200;
  const py = 150;
  const to = { scale: 1.6, tx: px - (px - from.tx) * 2, ty: py - (py - from.ty) * 2 };
  const worldX = (px - from.tx) / from.scale;
  const worldY = (py - from.ty) / from.scale;
  for (const t of [0.1, 0.25, 0.5, 0.75, 0.9]) {
    const c = interpolateCamera(from, to, t);
    assert.ok(close(worldX * c.scale + c.tx, px, 1e-6), `x anchor drifted at t=${t}`);
    assert.ok(close(worldY * c.scale + c.ty, py, 1e-6), `y anchor drifted at t=${t}`);
    assert.ok(c.scale > from.scale && c.scale < to.scale);
  }
});

test('interpolateCamera pans linearly when scale does not change', () => {
  const from = { tx: 0, ty: 0, scale: 1 };
  const to = { tx: 100, ty: -50, scale: 1 };
  assert.deepEqual(interpolateCamera(from, to, 0.5), { tx: 50, ty: -25, scale: 1 });
});

test('classifyGesture tells taps, two-finger taps and everything else apart', () => {
  const base = { startTime: 1000, maxPointers: 1, moved: false, cancelled: false };
  assert.equal(classifyGesture(base, 1150), 'tap');
  assert.equal(classifyGesture({ ...base, maxPointers: 2 }, 1200), 'two-finger-tap');
  assert.equal(classifyGesture({ ...base, moved: true }, 1100), null, 'a pan is not a tap');
  assert.equal(classifyGesture({ ...base, cancelled: true }, 1100), null, 'a cancelled press is not a tap');
  assert.equal(classifyGesture(base, 1000 + 2000), null, 'a long hold is not a tap');
  assert.equal(classifyGesture({ ...base, maxPointers: 3 }, 1100), null);
  assert.equal(classifyGesture(null, 1100), null);
});

test('isDoubleTap needs the same target, close in time and place', () => {
  const first = { key: 'canvas', x: 100, y: 100, time: 1000 };
  assert.equal(isDoubleTap(first, { key: 'canvas', x: 110, y: 104, downTime: 1150 }), true);
  assert.equal(isDoubleTap(first, { key: 'node:a', x: 100, y: 100, downTime: 1100 }), false);
  assert.equal(isDoubleTap(first, { key: 'canvas', x: 200, y: 100, downTime: 1100 }), false);
  assert.equal(isDoubleTap(first, { key: 'canvas', x: 100, y: 100, downTime: 1600 }), false);
  assert.equal(isDoubleTap(null, { key: 'canvas', x: 100, y: 100, downTime: 1100 }), false);
});
