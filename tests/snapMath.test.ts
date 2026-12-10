import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  rosRpyDegToRosQuat,
  rosTransformToThreeMatrix,
  threeMatrixToRosWorldQuat,
} from '../src/spec/coords';
import {
  MAGNETIC_ROTATION_THRESHOLD_DEG,
  MAGNETIC_TRANSLATION_ZERO_THRESHOLD_M,
  RIGHT_ANGLE_ORIENTATIONS_ROS,
  geodesicAngleDeg,
  snapDragConnectTransform,
  snapRotation,
  snapTranslation,
} from '../src/studio/snapMath';

describe('snapMath — right-angle orientation catalog & geodesic helpers', () => {
  it('enumerates all 24 unique proper right-angle orientations in ROS Z-up with 4 world-flat states', () => {
    expect(RIGHT_ANGLE_ORIENTATIONS_ROS).toHaveLength(24);
    expect(RIGHT_ANGLE_ORIENTATIONS_ROS.filter((o) => o.isIdentity)).toHaveLength(1);
    expect(RIGHT_ANGLE_ORIENTATIONS_ROS.filter((o) => o.isWorldFlat)).toHaveLength(4);

    // Every pair of orientations must be distinct (at least 90° apart)
    for (let i = 0; i < RIGHT_ANGLE_ORIENTATIONS_ROS.length; i++) {
      for (let j = i + 1; j < RIGHT_ANGLE_ORIENTATIONS_ROS.length; j++) {
        const angle = geodesicAngleDeg(
          RIGHT_ANGLE_ORIENTATIONS_ROS[i]!.quat,
          RIGHT_ANGLE_ORIENTATIONS_ROS[j]!.quat,
        );
        expect(angle).toBeGreaterThan(89.9);
      }
      // Canonical RPY must reconstruct the exact same quaternion
      const o = RIGHT_ANGLE_ORIENTATIONS_ROS[i]!;
      const recon = rosRpyDegToRosQuat(o.rpyDeg);
      expect(geodesicAngleDeg(o.quat, recon)).toBeLessThan(1e-4);
    }
  });
});

describe('snapMath — relative & world-absolute rotation snapping', () => {
  it('magnetically snaps relative 0°, ±90°, ±180° within ±6° and passes through outside ±6°', () => {
    expect(MAGNETIC_ROTATION_THRESHOLD_DEG).toBe(6);

    // Near 0° -> SNAP 0° · front_camera (or PARENT when omitted)
    const nearZero = snapRotation({
      localRpyDeg: [2.5, -3.1, 1.8],
      targetFrameName: 'front_camera',
    });
    expect(nearZero.snapped).toBe(true);
    expect(nearZero.kind).toBe('relative-right-angle');
    expect(nearZero.label).toBe('SNAP 0° · front_camera');
    expect(nearZero.rpyDeg).toEqual([0, 0, 0]);

    // Near +90° yaw -> SNAP 90° · front_camera
    const nearPos90 = snapRotation({
      localRpyDeg: [0, 0, 85.2],
      targetFrameName: 'front_camera',
    });
    expect(nearPos90.snapped).toBe(true);
    expect(nearPos90.label).toBe('SNAP 90° · front_camera');
    expect(nearPos90.rpyDeg).toEqual([0, 0, 90]);

    // Near -90° pitch -> SNAP 90° · PARENT (default target when omitted)
    const nearNeg90 = snapRotation({ localRpyDeg: [0, -94.5, 0] });
    expect(nearNeg90.snapped).toBe(true);
    expect(nearNeg90.label).toBe('SNAP 90° · PARENT');
    expect(nearNeg90.rpyDeg).toEqual([0, -90, 0]);

    // Near +180° / -180° yaw -> SNAP 90° · PARENT preserving sign continuity
    const nearPos180 = snapRotation({ localRpyDeg: [0, 0, 175.5] });
    expect(nearPos180.snapped).toBe(true);
    expect(nearPos180.label).toBe('SNAP 90° · PARENT');
    expect(nearPos180.rpyDeg).toEqual([0, 0, 180]);

    const nearNeg180 = snapRotation({ localRpyDeg: [0, 0, -176.2] });
    expect(nearNeg180.snapped).toBe(true);
    expect(nearNeg180.label).toBe('SNAP 90° · PARENT');
    expect(nearNeg180.rpyDeg).toEqual([0, 0, -180]);

    // Outside ±6° passes through unsnapped
    const outside = snapRotation({ localRpyDeg: [0, 0, 12.4] });
    expect(outside.snapped).toBe(false);
    expect(outside.kind).toBe('none');
    expect(outside.label).toBeNull();
    expect(outside.rpyDeg).toEqual([0, 0, 12.4]);

    const outsideNear90 = snapRotation({ localRpyDeg: [0, 82.5, 0] });
    expect(outsideNear90.snapped).toBe(false);
    expect(outsideNear90.rpyDeg).toEqual([0, 82.5, 0]);

    // Per-axis 90° snap when another axis is intentionally tilted
    const partial = snapRotation({
      localRpyDeg: [0, 30, 87],
      targetFrameName: 'top_rail',
    });
    expect(partial.snapped).toBe(true);
    expect(partial.label).toBe('SNAP 90° · top_rail');
    expect(partial.rpyDeg).toEqual([0, 30, 90]);
  });

  it('snaps to WORLD FLAT and WORLD 90° on tilted parents with exact < 1e-3° quaternion round-trip', () => {
    // Tilted parent link: front_camera pitched +15°
    const pitchedParent = rosRpyDegToRosQuat([0, 15, 0]);

    // Child rotated to local pitch -12° -> world pitch is +3° (within ±6° of world-flat 0°)
    const flatSnap = snapRotation({
      localRpyDeg: [0, -12, 0],
      parentWorldQuatRos: pitchedParent,
      targetFrameName: 'front_camera',
    });
    expect(flatSnap.snapped).toBe(true);
    expect(flatSnap.kind).toBe('world-flat');
    expect(flatSnap.label).toBe('SNAP 0° · WORLD');
    expect(flatSnap.rpyDeg[0]).toBeCloseTo(0, 4);
    expect(flatSnap.rpyDeg[1]).toBeCloseTo(-15, 4);
    expect(flatSnap.rpyDeg[2]).toBeCloseTo(0, 4);

    // Exact round-trip: q_parent * q_local_snapped ≈ world identity
    const qWorldFlat = pitchedParent.clone().multiply(rosRpyDegToRosQuat(flatSnap.rpyDeg));
    expect(geodesicAngleDeg(qWorldFlat, new THREE.Quaternion())).toBeLessThan(1e-3);

    // Combined 3D tilted parent (roll +12°, pitch +18°, yaw +25°) -> level to world yaw +90° (world +Z upright)
    const tiltedParent = rosRpyDegToRosQuat([12, 18, 25]);
    const targetWorldFlatYaw90 = rosRpyDegToRosQuat([0, 0, 90]);
    const perturbedWorld = targetWorldFlatYaw90
      .clone()
      .multiply(rosRpyDegToRosQuat([2.2, -1.8, 1.5]));
    const localInputQuat = tiltedParent.clone().invert().multiply(perturbedWorld);
    const localEuler = new THREE.Euler().setFromQuaternion(localInputQuat, 'ZYX');
    const localInputRpy: [number, number, number] = [
      THREE.MathUtils.radToDeg(localEuler.x),
      THREE.MathUtils.radToDeg(localEuler.y),
      THREE.MathUtils.radToDeg(localEuler.z),
    ];

    const combinedFlat = snapRotation({
      localRpyDeg: localInputRpy,
      parentWorldQuatRos: tiltedParent,
    });
    expect(combinedFlat.snapped).toBe(true);
    expect(combinedFlat.kind).toBe('world-flat');
    expect(combinedFlat.label).toBe('SNAP 0° · WORLD');
    const reconFlatWorld = tiltedParent
      .clone()
      .multiply(rosRpyDegToRosQuat(combinedFlat.rpyDeg));
    expect(geodesicAngleDeg(reconFlatWorld, targetWorldFlatYaw90)).toBeLessThan(1e-3);

    // Non-upright world right-angle (world pitch +90°, local +Z points along world +X) -> SNAP 90° · WORLD
    const targetWorldPitch90 = rosRpyDegToRosQuat([0, 90, 0]);
    const perturbedWorld90 = targetWorldPitch90
      .clone()
      .multiply(rosRpyDegToRosQuat([1.5, -2.5, 0]));
    const localInput90 = tiltedParent.clone().invert().multiply(perturbedWorld90);
    const localEuler90 = new THREE.Euler().setFromQuaternion(localInput90, 'ZYX');
    const world90Snap = snapRotation({
      localRpyDeg: [
        THREE.MathUtils.radToDeg(localEuler90.x),
        THREE.MathUtils.radToDeg(localEuler90.y),
        THREE.MathUtils.radToDeg(localEuler90.z),
      ],
      parentWorldQuatRos: tiltedParent,
    });
    expect(world90Snap.snapped).toBe(true);
    expect(world90Snap.kind).toBe('world-right-angle');
    expect(world90Snap.label).toBe('SNAP 90° · WORLD');
    const reconWorld90 = tiltedParent
      .clone()
      .multiply(rosRpyDegToRosQuat(world90Snap.rpyDeg));
    expect(geodesicAngleDeg(reconWorld90, targetWorldPitch90)).toBeLessThan(1e-3);
  });

  it('tie-breaks cleanly between relative and world snaps based on error and parent alignment', () => {
    // World-aligned parent (90° yaw): equal error -> prefers parent TF label
    const alignedParent = rosRpyDegToRosQuat([0, 0, 90]);
    const alignedRes = snapRotation({
      localRpyDeg: [0, 0, 2.5],
      parentWorldQuatRos: alignedParent,
      targetFrameName: 'base',
    });
    expect(alignedRes.kind).toBe('relative-right-angle');
    expect(alignedRes.label).toBe('SNAP 0° · base');
    expect(alignedRes.rpyDeg).toEqual([0, 0, 0]);

    // Slightly tilted parent (+5° pitch): both relative (0°) and world-flat (-5°) are within ±6°
    const slightTilt = rosRpyDegToRosQuat([0, 5, 0]);
    // At local -1.5°: rel error = 1.5°, world error = 3.5° -> relative wins
    const relWins = snapRotation({
      localRpyDeg: [0, -1.5, 0],
      parentWorldQuatRos: slightTilt,
      targetFrameName: 'front_camera',
    });
    expect(relWins.kind).toBe('relative-right-angle');
    expect(relWins.label).toBe('SNAP 0° · front_camera');
    expect(relWins.rpyDeg).toEqual([0, 0, 0]);

    // At local -3.8°: rel error = 3.8°, world error = 1.2° -> world-flat wins
    const worldWins = snapRotation({
      localRpyDeg: [0, -3.8, 0],
      parentWorldQuatRos: slightTilt,
      targetFrameName: 'front_camera',
    });
    expect(worldWins.kind).toBe('world-flat');
    expect(worldWins.label).toBe('SNAP 0° · WORLD');
    expect(worldWins.rpyDeg[1]).toBeCloseTo(-5, 4);
  });

  it('integrates 5° step and 45° coarse quantization while letting ±6° right-angle magnet win near 0°/90°/180°', () => {
    // 5° step enabled: 85° is within ±6° of 90°, so right-angle magnet wins over 85°
    const magnetWins5 = snapRotation({
      localRpyDeg: [0, 0, 85],
      stepSnapEnabled: true,
      targetFrameName: 'base',
    });
    expect(magnetWins5.snapped).toBe(true);
    expect(magnetWins5.label).toBe('SNAP 90° · base');
    expect(magnetWins5.rpyDeg).toEqual([0, 0, 90]);

    // 5° step enabled outside ±6°: 32.3° quantizes cleanly to 30°
    const step5 = snapRotation({
      localRpyDeg: [0, 32.3, 0],
      stepSnapEnabled: true,
    });
    expect(step5.snapped).toBe(false);
    expect(step5.quantized).toBe(true);
    expect(step5.kind).toBe('step');
    expect(step5.rpyDeg).toEqual([0, 30, 0]);

    // 45° coarse snap enabled: 41° -> 45°, while 85.5° still magnetically locks to 90° with badge
    const coarse45 = snapRotation({
      localRpyDeg: [0, 0, 41],
      coarseSnapEnabled: true,
    });
    expect(coarse45.snapped).toBe(false);
    expect(coarse45.quantized).toBe(true);
    expect(coarse45.rpyDeg).toEqual([0, 0, 45]);

    const coarseNear90 = snapRotation({
      localRpyDeg: [0, 0, 85.5],
      coarseSnapEnabled: true,
      targetFrameName: 'front_camera',
    });
    expect(coarseNear90.snapped).toBe(true);
    expect(coarseNear90.label).toBe('SNAP 90° · front_camera');
    expect(coarseNear90.rpyDeg).toEqual([0, 0, 90]);
  });

  it('completely bypasses rotation magnets and step quantization when Alt (bypassSnap) is true', () => {
    const res = snapRotation({
      localRpyDeg: [2.1, -12.3, 87.4],
      parentWorldQuatRos: rosRpyDegToRosQuat([0, 15, 0]),
      bypassSnap: true,
      stepSnapEnabled: true,
      coarseSnapEnabled: true,
    });
    expect(res.snapped).toBe(false);
    expect(res.quantized).toBe(false);
    expect(res.kind).toBe('none');
    expect(res.label).toBeNull();
    expect(res.rpyDeg).toEqual([2.1, -12.3, 87.4]);
  });
});

describe('snapMath — coplanar & axis-zero translation snapping', () => {
  it('magnetically snaps X, Y, Z axes independently within ±8 mm and formats crisp labels', () => {
    expect(MAGNETIC_TRANSLATION_ZERO_THRESHOLD_M).toBe(0.008);

    // Single axis Y within ±8mm -> SNAP Y=0 · front_camera
    const singleY = snapTranslation({
      localXyz: [0.145, -0.006, 0.092],
      targetFrameName: 'front_camera',
    });
    expect(singleY.snapped).toBe(true);
    expect(singleY.snappedAxes).toEqual(['y']);
    expect(singleY.xyz).toEqual([0.145, 0, 0.092]);
    expect(singleY.label).toBe('SNAP Y=0 · front_camera');

    // Combined X and Z within ±8mm -> SNAP X=0 Z=0 · base
    const multiXZ = snapTranslation({
      localXyz: [0.0079, 0.044, -0.004],
      targetFrameName: 'base',
    });
    expect(multiXZ.snapped).toBe(true);
    expect(multiXZ.snappedAxes).toEqual(['x', 'z']);
    expect(multiXZ.xyz).toEqual([0, 0.044, 0]);
    expect(multiXZ.label).toBe('SNAP X=0 Z=0 · base');

    // All three axes within ±8mm -> origin lock
    const allThree = snapTranslation({
      localXyz: [-0.002, 0.008, -0.008],
      targetFrameName: 'front_camera',
    });
    expect(allThree.snapped).toBe(true);
    expect(allThree.snappedAxes).toEqual(['x', 'y', 'z']);
    expect(allThree.xyz).toEqual([0, 0, 0]);
    expect(allThree.label).toBe('SNAP X=0 Y=0 Z=0 · front_camera');

    // All outside ±8mm -> unsnapped pass-through
    const none = snapTranslation({ localXyz: [0.009, -0.012, 0.05] });
    expect(none.snapped).toBe(false);
    expect(none.snappedAxes).toEqual([]);
    expect(none.label).toBeNull();
    expect(none.xyz).toEqual([0.009, -0.012, 0.05]);
  });

  it('plays cleanly with 5mm step mode and Alt bypass', () => {
    // 6mm is within ±8mm so axis-zero magnet wins over 5mm quantization; other axes quantize to 5mm
    const withStep = snapTranslation({
      localXyz: [0.006, 0.052, -0.018],
      stepSnapEnabled: true,
      targetFrameName: 'front_camera',
    });
    expect(withStep.snapped).toBe(true);
    expect(withStep.quantized).toBe(true);
    expect(withStep.snappedAxes).toEqual(['x']);
    expect(withStep.xyz).toEqual([0, 0.05, -0.02]);
    expect(withStep.label).toBe('SNAP X=0 · front_camera');

    // Alt bypass disables both ±8mm zero magnet and 5mm step quantization
    const bypassed = snapTranslation({
      localXyz: [0.004, 0.052, -0.007],
      stepSnapEnabled: true,
      bypassSnap: true,
    });
    expect(bypassed.snapped).toBe(false);
    expect(bypassed.quantized).toBe(false);
    expect(bypassed.snappedAxes).toEqual([]);
    expect(bypassed.label).toBeNull();
    expect(bypassed.xyz).toEqual([0.004, 0.052, -0.007]);
  });
});

describe('snapMath — drag-to-connect nearest right-angle & world-flat snapping', () => {
  it('snaps flush drops to zero, snaps offset drops within ±6° to right-angle or world-flat, preserves deliberate tilts, and honors Alt bypass', () => {
    // Host frame pitched +15° (like a tilted front_camera)
    const hostMat = rosTransformToThreeMatrix([0.2, 0, 0.1], [0, 15, 0]);
    const hostWorldQuatRos = threeMatrixToRosWorldQuat(hostMat);

    // 1. Overlapping flush release (within 12mm) -> exact [0,0,0] / [0,0,0] + SNAP · front_camera
    const skewedChildMat = hostMat
      .clone()
      .multiply(rosTransformToThreeMatrix([0.008, 0.004, 0.002], [14, -22, 71]));
    const flushRes = snapDragConnectTransform({
      hostFrameWorldMatrix: hostMat,
      childWorldMatrix: skewedChildMat,
      snapMode: 'flush',
      targetFrameName: 'front_camera',
    });
    expect(flushRes.xyz).toEqual([0, 0, 0]);
    expect(flushRes.rpy_deg).toEqual([0, 0, 0]);
    expect(flushRes.snapped).toBe(true);
    expect(flushRes.kind).toBe('flush');
    expect(flushRes.label).toBe('SNAP · front_camera');

    // 2. Offset release within ±6° of relative 0° -> snaps to [0, 0, 0] + SNAP 0° · front_camera
    const offsetNearZeroChild = hostMat
      .clone()
      .multiply(rosTransformToThreeMatrix([0.08, -0.03, 0.05], [2, -2.5, 1.5]));
    const offsetRelZeroRes = snapDragConnectTransform({
      hostFrameWorldMatrix: hostMat,
      childWorldMatrix: offsetNearZeroChild,
      snapMode: 'offset',
      bypassSnap: false,
      targetFrameName: 'front_camera',
    });
    expect(offsetRelZeroRes.xyz[0]).toBeCloseTo(0.08, 4);
    expect(offsetRelZeroRes.xyz[1]).toBeCloseTo(-0.03, 4);
    expect(offsetRelZeroRes.xyz[2]).toBeCloseTo(0.05, 4);
    expect(offsetRelZeroRes.rpy_deg).toEqual([0, 0, 0]);
    expect(offsetRelZeroRes.snapped).toBe(true);
    expect(offsetRelZeroRes.kind).toBe('relative-right-angle');
    expect(offsetRelZeroRes.label).toBe('SNAP 0° · front_camera');

    // 3. Offset release within ±6° of relative 90° -> snaps to [0, 0, 90] + SNAP 90° · front_camera
    const offsetNear90Child = hostMat
      .clone()
      .multiply(rosTransformToThreeMatrix([0.08, -0.03, 0.05], [1.5, -2, 87]));
    const offsetRel90Res = snapDragConnectTransform({
      hostFrameWorldMatrix: hostMat,
      childWorldMatrix: offsetNear90Child,
      snapMode: 'offset',
      bypassSnap: false,
      targetFrameName: 'front_camera',
    });
    expect(offsetRel90Res.xyz[0]).toBeCloseTo(0.08, 4);
    expect(offsetRel90Res.xyz[1]).toBeCloseTo(-0.03, 4);
    expect(offsetRel90Res.xyz[2]).toBeCloseTo(0.05, 4);
    expect(offsetRel90Res.rpy_deg).toEqual([0, 0, 90]);
    expect(offsetRel90Res.snapped).toBe(true);
    expect(offsetRel90Res.kind).toBe('relative-right-angle');
    expect(offsetRel90Res.label).toBe('SNAP 90° · front_camera');

    // 4. Offset release when dragged rig is within ±6° of world-flat on tilted parent -> snaps to WORLD FLAT
    const worldFlatChild = rosTransformToThreeMatrix([0.28, -0.02, 0.16], [1.2, -2.1, 0.8]);
    const offsetWorldFlat = snapDragConnectTransform({
      hostFrameWorldMatrix: hostMat,
      childWorldMatrix: worldFlatChild,
      snapMode: 'offset',
      bypassSnap: false,
      targetFrameName: 'front_camera',
    });
    expect(offsetWorldFlat.snapped).toBe(true);
    expect(offsetWorldFlat.kind).toBe('world-flat');
    expect(offsetWorldFlat.label).toBe('SNAP 0° · WORLD');
    const reconWorld = hostWorldQuatRos
      .clone()
      .multiply(rosRpyDegToRosQuat(offsetWorldFlat.rpy_deg));
    expect(geodesicAngleDeg(reconWorld, new THREE.Quaternion())).toBeLessThan(1e-3);

    // 5. Offset release with deliberate 45° or 60° tilt (outside ±6°) -> preserves exact tilt untouched, no snap badge
    const levelHostMat = rosTransformToThreeMatrix([0.1, 0, 0.2], [0, 0, 0]);
    for (const tiltDeg of [45, 60]) {
      const tiltedChild = levelHostMat
        .clone()
        .multiply(rosTransformToThreeMatrix([0.08, -0.03, 0.05], [0, tiltDeg, 0]));
      const res = snapDragConnectTransform({
        hostFrameWorldMatrix: levelHostMat,
        childWorldMatrix: tiltedChild,
        snapMode: 'offset',
        bypassSnap: false,
        targetFrameName: 'top_rail',
      });
      expect(res.xyz[0]).toBeCloseTo(0.08, 4);
      expect(res.xyz[1]).toBeCloseTo(-0.03, 4);
      expect(res.xyz[2]).toBeCloseTo(0.05, 4);
      expect(res.snapped).toBe(false);
      expect(res.kind).toBe('none');
      expect(res.label).toBeNull();
      expect(res.rpy_deg[0]).toBeCloseTo(0, 3);
      expect(res.rpy_deg[1]).toBeCloseTo(tiltDeg, 3);
      expect(res.rpy_deg[2]).toBeCloseTo(0, 3);
    }

    // Also on a tilted host frame (+15° pitch), a 45° relative tilt (60° world) stays untouched
    const tiltedOnTiltedHost = hostMat
      .clone()
      .multiply(rosTransformToThreeMatrix([0.08, -0.03, 0.05], [0, 45, 0]));
    const tiltedOnTiltedRes = snapDragConnectTransform({
      hostFrameWorldMatrix: hostMat,
      childWorldMatrix: tiltedOnTiltedHost,
      snapMode: 'offset',
      bypassSnap: false,
      targetFrameName: 'front_camera',
    });
    expect(tiltedOnTiltedRes.snapped).toBe(false);
    expect(tiltedOnTiltedRes.kind).toBe('none');
    expect(tiltedOnTiltedRes.label).toBeNull();
    expect(tiltedOnTiltedRes.rpy_deg[0]).toBeCloseTo(0, 3);
    expect(tiltedOnTiltedRes.rpy_deg[1]).toBeCloseTo(45, 3);
    expect(tiltedOnTiltedRes.rpy_deg[2]).toBeCloseTo(0, 3);

    // 6. Offset release WITH Alt held (bypassSnap: true) even inside ±6° -> preserves exact angles untouched
    const altRes = snapDragConnectTransform({
      hostFrameWorldMatrix: hostMat,
      childWorldMatrix: offsetNear90Child,
      snapMode: 'offset',
      bypassSnap: true,
      targetFrameName: 'front_camera',
    });
    expect(altRes.snapped).toBe(false);
    expect(altRes.kind).toBe('none');
    expect(altRes.label).toBeNull();
    expect(altRes.rpy_deg[0]).toBeCloseTo(1.5, 3);
    expect(altRes.rpy_deg[1]).toBeCloseTo(-2, 3);
    expect(altRes.rpy_deg[2]).toBeCloseTo(87, 3);
  });
});
