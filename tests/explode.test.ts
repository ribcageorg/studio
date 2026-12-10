import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  computeExplodeOffset,
  computeRadialExplodeDirection,
  stepExplodeFactor,
} from '../src/viewer/explode';

describe('radial explode math', () => {
  it('pushes mounted sub-rig radially outward away from main center with upward lift bias', () => {
    const mainCenter = new THREE.Vector3(0, 0, 0);
    const mountPos = new THREE.Vector3(0.3, 0.15, 0);

    const dir = computeRadialExplodeDirection(mountPos, mainCenter, 0.28);
    expect(dir.length()).toBeCloseTo(1, 6);
    expect(dir.x).toBeGreaterThan(0);
    expect(dir.y).toBeGreaterThan(0);

    // Compare against zero upward bias to verify lift bias increases +Y component
    const rawDir = computeRadialExplodeDirection(mountPos, mainCenter, 0);
    expect(dir.y).toBeGreaterThan(rawDir.y);
  });

  it('handles degenerate mount position equal to main center cleanly', () => {
    const center = new THREE.Vector3(0.1, -0.2, 0.3);
    const dir = computeRadialExplodeDirection(center.clone(), center);
    expect(Number.isFinite(dir.x)).toBe(true);
    expect(Number.isFinite(dir.y)).toBe(true);
    expect(Number.isFinite(dir.z)).toBe(true);
    expect(dir.length()).toBeCloseTo(1, 6);
    expect(dir.y).toBeGreaterThan(0);
  });

  it('scales explode offset linearly with factor and enforces minimum distance', () => {
    const center = new THREE.Vector3(0, 0, 0);
    const mount = new THREE.Vector3(0.25, 0.15, 0);

    const atZero = computeExplodeOffset(mount, center, 0.4, 0);
    expect(atZero.length()).toBe(0);

    const atHalf = computeExplodeOffset(mount, center, 0.4, 0.5);
    const atFull = computeExplodeOffset(mount, center, 0.4, 1.0);
    expect(atFull.length()).toBeCloseTo(atHalf.length() * 2, 6);
    expect(atFull.length()).toBeGreaterThanOrEqual(0.18);

    // Tiny rig still gets minDistance
    const tinyFull = computeExplodeOffset(mount, center, 0.05, 1.0, { minDistance: 0.2 });
    expect(tinyFull.length()).toBeCloseTo(0.2, 6);
  });

  it('smoothly interpolates explode factor and snaps cleanly to target', () => {
    let f = 0;
    for (let i = 0; i < 60; i++) {
      const next = stepExplodeFactor(f, 1, 1 / 60, 12);
      expect(next).toBeGreaterThanOrEqual(f);
      expect(next).toBeLessThanOrEqual(1);
      f = next;
    }
    expect(f).toBe(1);

    // Reassemble back to 0
    for (let i = 0; i < 60; i++) {
      f = stepExplodeFactor(f, 0, 1 / 60, 12);
    }
    expect(f).toBe(0);
  });
});
