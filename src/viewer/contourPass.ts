import * as THREE from 'three';
import type { ThemePalette } from '../shared/theme';
import type { RigHighlightState, RigRenderStyle } from './lineArt';

/**
 * Three.js render layer reserved for opaque rig fill meshes participating in
 * the screen-space CAD / Muted silhouette & contour G-buffer pass.
 * Non-rig scene objects (floor grid, TF visuals, gizmos, reticles) never enable
 * this layer, so they are never outlined or sampled by the contour pass.
 */
export const RIG_CONTOUR_LAYER = 2;

/**
 * Three.js render layer reserved for hover-ghosted rig fill meshes in CAD / Muted
 * mode. Rendered after opaque rigs at depth ~1.0 (depthWrite=false) so ghosted
 * meshes display a delicate outer silhouette against empty background without
 * ever occluding opaque sub-rigs behind them.
 */
export const RIG_CONTOUR_GHOST_LAYER = 3;

export const CONTOUR_NORMAL_ATTR = 'aContourNormal';

const DEFAULT_SMOOTH_ANGLE_DEG = 65;

/**
 * Encodes a `(rigId, linkName)` pair into a deterministic Part ID in `[1..254]`
 * so distinct mounted rigs and distinct robot links receive distinct IDs while
 * sub-meshes belonging to the same link share one ID (preventing UV/material
 * split seams inside a single part).
 */
export function computeContourPartId(rigId: string, linkName?: string): number {
  const key = `${rigId}::${linkName ?? ''}`;
  // FNV-1a 32-bit hash for clean dispersion across short link names (FL_hip vs FR_hip)
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return 1 + ((hash >>> 0) % 254);
}

/**
 * Encodes `RigHighlightState` into the G-buffer alpha channel:
 *  - `0.00` = empty background
 *  - `0.25` = ghosted (subtle X-ray outer silhouette only)
 *  - `0.50` = dimmed (soft receding contour)
 *  - `0.75` = normal (standard CAD/Muted technical contour)
 *  - `1.00` = highlighted (emphasized contour)
 */
export function encodeContourStateWeight(state: RigHighlightState): number {
  switch (state) {
    case 'ghosted':
      return 0.25;
    case 'dimmed':
      return 0.5;
    case 'highlighted':
      return 1.0;
    case 'normal':
    default:
      return 0.75;
  }
}

/**
 * Computes spatially-welded, area-weighted, crease-split smooth normals and
 * attaches them as the `aContourNormal` attribute on `geometry`.
 *
 * Why this eliminates spiderwebbing on GLB/STL/DAE/QEM-decimated meshes:
 * - Spatial welding merges duplicate vertices along UV seams and flat-shaded
 *   triangle splits (e.g. `go2_compute.glb`, STL imports).
 * - Area-weighted face normals naturally suppress tiny QEM sliver triangles.
 * - Crease splitting (default 60 deg) keeps genuine sharp CAD corners (90 deg
 *   box edges, cylinder caps, brackets) crisp while smoothing curved shells.
 */
export function computeContourNormals(
  geometry: THREE.BufferGeometry,
  smoothAngleDeg = DEFAULT_SMOOTH_ANGLE_DEG,
): THREE.BufferAttribute {
  const posAttr = geometry.getAttribute('position');
  const vertCount = posAttr ? posAttr.count : 0;

  if (!posAttr || vertCount === 0) {
    const empty = new THREE.BufferAttribute(new Float32Array(0), 3);
    geometry.setAttribute(CONTOUR_NORMAL_ATTR, empty);
    return empty;
  }

  // Compute bounding box diagonal for scale-adaptive spatial welding tolerance
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < vertCount; i++) {
    const x = posAttr.getX(i);
    const y = posAttr.getY(i);
    const z = posAttr.getZ(i);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
  const eps = Math.max(1e-5, diag * 1e-4);
  const invEps = 1 / eps;

  // 1. Spatial weld: map every vertex index to a welded cluster id
  const clusterMap = new Map<string, number>();
  const vertCluster = new Int32Array(vertCount);
  let clusterCount = 0;

  for (let i = 0; i < vertCount; i++) {
    const qx = Math.round(posAttr.getX(i) * invEps);
    const qy = Math.round(posAttr.getY(i) * invEps);
    const qz = Math.round(posAttr.getZ(i) * invEps);
    const key = `${qx},${qy},${qz}`;
    let cid = clusterMap.get(key);
    if (cid === undefined) {
      cid = clusterCount++;
      clusterMap.set(key, cid);
    }
    vertCluster[i] = cid;
  }

  // 2. Collect face normals (area-weighted) and per-vertex reference normals
  const indexAttr = geometry.getIndex();
  const triCount = Math.floor((indexAttr ? indexAttr.count : vertCount) / 3);

  const faceNx = new Float32Array(triCount);
  const faceNy = new Float32Array(triCount);
  const faceNz = new Float32Array(triCount);
  const faceArea = new Float32Array(triCount);

  // Per-vertex reference normal (sum of area-weighted faces directly referencing vertex index)
  const refNx = new Float32Array(vertCount);
  const refNy = new Float32Array(vertCount);
  const refNz = new Float32Array(vertCount);

  // CSR adjacency: cluster -> incident triangles
  const clusterTriCounts = new Int32Array(clusterCount);
  const triC0 = new Int32Array(triCount);
  const triC1 = new Int32Array(triCount);
  const triC2 = new Int32Array(triCount);

  for (let t = 0; t < triCount; t++) {
    const base = t * 3;
    const i0 = indexAttr ? indexAttr.getX(base) : base;
    const i1 = indexAttr ? indexAttr.getX(base + 1) : base + 1;
    const i2 = indexAttr ? indexAttr.getX(base + 2) : base + 2;

    const ax = posAttr.getX(i0);
    const ay = posAttr.getY(i0);
    const az = posAttr.getZ(i0);
    const abx = posAttr.getX(i1) - ax;
    const aby = posAttr.getY(i1) - ay;
    const abz = posAttr.getZ(i1) - az;
    const acx = posAttr.getX(i2) - ax;
    const acy = posAttr.getY(i2) - ay;
    const acz = posAttr.getZ(i2) - az;

    // Cross product (magnitude = 2 * triangle area)
    const cx = aby * acz - abz * acy;
    const cy = abz * acx - abx * acz;
    const cz = abx * acy - aby * acx;
    const len = Math.hypot(cx, cy, cz);

    if (len > 1e-12) {
      const invLen = 1 / len;
      faceNx[t] = cx * invLen;
      faceNy[t] = cy * invLen;
      faceNz[t] = cz * invLen;
      faceArea[t] = len;

      refNx[i0] = (refNx[i0] ?? 0) + cx;
      refNy[i0] = (refNy[i0] ?? 0) + cy;
      refNz[i0] = (refNz[i0] ?? 0) + cz;
      refNx[i1] = (refNx[i1] ?? 0) + cx;
      refNy[i1] = (refNy[i1] ?? 0) + cy;
      refNz[i1] = (refNz[i1] ?? 0) + cz;
      refNx[i2] = (refNx[i2] ?? 0) + cx;
      refNy[i2] = (refNy[i2] ?? 0) + cy;
      refNz[i2] = (refNz[i2] ?? 0) + cz;

      const c0 = vertCluster[i0]!;
      const c1 = vertCluster[i1]!;
      const c2 = vertCluster[i2]!;
      triC0[t] = c0;
      triC1[t] = c1;
      triC2[t] = c2;
      clusterTriCounts[c0]!++;
      if (c1 !== c0) clusterTriCounts[c1]!++;
      if (c2 !== c0 && c2 !== c1) clusterTriCounts[c2]!++;
    } else {
      triC0[t] = -1;
      triC1[t] = -1;
      triC2[t] = -1;
    }
  }

  // Build CSR offsets for cluster -> triangle list
  const clusterOffsets = new Int32Array(clusterCount + 1);
  for (let c = 0; c < clusterCount; c++) {
    clusterOffsets[c + 1] = clusterOffsets[c]! + clusterTriCounts[c]!;
  }
  const clusterTris = new Int32Array(clusterOffsets[clusterCount]!);
  const cursor = new Int32Array(clusterOffsets.subarray(0, clusterCount));

  for (let t = 0; t < triCount; t++) {
    const c0 = triC0[t]!;
    if (c0 < 0) continue;
    const c1 = triC1[t]!;
    const c2 = triC2[t]!;
    clusterTris[cursor[c0]!++] = t;
    if (c1 !== c0) clusterTris[cursor[c1]!++] = t;
    if (c2 !== c0 && c2 !== c1) clusterTris[cursor[c2]!++] = t;
  }

  // 3. Accumulate welded smooth normals per vertex within the crease threshold
  const cosSmooth = Math.cos((smoothAngleDeg * Math.PI) / 180);
  const existingNormal = geometry.getAttribute('normal');
  const out = new Float32Array(vertCount * 3);

  for (let i = 0; i < vertCount; i++) {
    let rx = refNx[i]!;
    let ry = refNy[i]!;
    let rz = refNz[i]!;
    const rLen = Math.hypot(rx, ry, rz);

    if (rLen > 1e-12) {
      rx /= rLen;
      ry /= rLen;
      rz /= rLen;

      const cid = vertCluster[i]!;
      const start = clusterOffsets[cid]!;
      const end = clusterOffsets[cid + 1]!;

      let sx = 0;
      let sy = 0;
      let sz = 0;
      for (let k = start; k < end; k++) {
        const t = clusterTris[k]!;
        const fx = faceNx[t]!;
        const fy = faceNy[t]!;
        const fz = faceNz[t]!;
        const dot = rx * fx + ry * fy + rz * fz;
        if (dot >= cosSmooth) {
          const w = faceArea[t]!;
          sx += fx * w;
          sy += fy * w;
          sz += fz * w;
        }
      }

      const sLen = Math.hypot(sx, sy, sz);
      if (sLen > 1e-12) {
        out[i * 3] = sx / sLen;
        out[i * 3 + 1] = sy / sLen;
        out[i * 3 + 2] = sz / sLen;
      } else {
        out[i * 3] = rx;
        out[i * 3 + 1] = ry;
        out[i * 3 + 2] = rz;
      }
    } else if (existingNormal && i < existingNormal.count) {
      out[i * 3] = existingNormal.getX(i);
      out[i * 3 + 1] = existingNormal.getY(i);
      out[i * 3 + 2] = existingNormal.getZ(i);
    } else {
      out[i * 3] = 0;
      out[i * 3 + 1] = 1;
      out[i * 3 + 2] = 0;
    }
  }

  const attr = new THREE.BufferAttribute(out, 3);
  geometry.setAttribute(CONTOUR_NORMAL_ATTR, attr);
  return attr;
}

/**
 * Registers a rig fill mesh for participation in the screen-space contour pass.
 */
export function assignRigContourMetadata(
  mesh: THREE.Mesh,
  rigId: string,
  linkName?: string,
): void {
  mesh.userData.contourPartId = computeContourPartId(rigId, linkName);
  mesh.userData.contourState = 'normal' as RigHighlightState;
  mesh.layers.enable(RIG_CONTOUR_LAYER);
  mesh.layers.disable(RIG_CONTOUR_GHOST_LAYER);
}

/**
 * Updates a rig fill mesh's contour highlight state & layer routing so ghosted
 * meshes render after opaque rigs without occluding them.
 */
export function setRigContourState(mesh: THREE.Mesh, state: RigHighlightState): void {
  mesh.userData.contourState = state;
  if (state === 'ghosted') {
    mesh.layers.disable(RIG_CONTOUR_LAYER);
    mesh.layers.enable(RIG_CONTOUR_GHOST_LAYER);
  } else {
    mesh.layers.enable(RIG_CONTOUR_LAYER);
    mesh.layers.disable(RIG_CONTOUR_GHOST_LAYER);
  }
}

/**
 * Returns true when the given render style uses the screen-space silhouette &
 * contour pass (`cad` and `muted`). `shaded` and `wireframe` skip it completely.
 */
export function isContourStyleActive(renderStyle: RigRenderStyle): boolean {
  return renderStyle === 'cad' || renderStyle === 'muted';
}

export interface ContourPaletteColors {
  outerColor: THREE.Color;
  innerColor: THREE.Color;
  ghostColor: THREE.Color;
  outerOpacity: number;
  innerOpacity: number;
  ghostOpacity: number;
}

function mixHex(hexA: number, hexB: number, t: number): THREE.Color {
  return new THREE.Color(hexA).lerp(new THREE.Color(hexB), t);
}

/**
 * Derives all silhouette & contour ink colors strictly from `ThemePalette`
 * tokens (zero hardcoded hex literals).
 *
 * - Light mode (`CAD` & `Muted`): crisp dark-graphite outer silhouettes and
 *   refined medium-dark interior contours over light canvas/surfaces.
 * - Dark mode `CAD`: cool silver-slate outer silhouette so dark anodized robot
 *   parts pop cleanly off the dark canvas, paired with crisp dark-graphite
 *   interior contours over calm PBR surfaces.
 * - Dark mode `Muted`: clean dark-charcoal interior contours over the lifted
 *   cool light-silver matte clay, with a balanced crisp outer silhouette.
 */
export function resolveContourStyleColors(
  palette: ThemePalette,
  renderStyle: RigRenderStyle,
): ContourPaletteColors {
  const isLight = palette.theme === 'light';
  const isMuted = renderStyle === 'muted';

  if (isLight) {
    return {
      outerColor: mixHex(palette.text1Hex, palette.text2Hex, isMuted ? 0.18 : 0.22),
      innerColor: mixHex(palette.text1Hex, palette.text2Hex, isMuted ? 0.42 : 0.48),
      ghostColor: new THREE.Color(palette.text2Hex),
      outerOpacity: isMuted ? 0.82 : 0.78,
      innerOpacity: isMuted ? 0.62 : 0.56,
      ghostOpacity: 0.18,
    };
  }

  if (isMuted) {
    return {
      outerColor: mixHex(palette.text1Hex, palette.text2Hex, 0.4),
      innerColor: mixHex(palette.bg0Hex, palette.bg2Hex, 0.22),
      ghostColor: new THREE.Color(palette.text2Hex),
      outerOpacity: 0.48,
      innerOpacity: 0.72,
      ghostOpacity: 0.18,
    };
  }

  // Dark mode CAD
  return {
    outerColor: mixHex(palette.text2Hex, palette.text1Hex, 0.24),
    innerColor: mixHex(palette.bg0Hex, palette.bg2Hex, 0.3),
    ghostColor: new THREE.Color(palette.text2Hex),
    outerOpacity: 0.54,
    innerOpacity: 0.64,
    ghostOpacity: 0.18,
  };
}

const GBUFFER_VERTEX_SHADER = /* glsl */ `
attribute vec3 aContourNormal;
uniform float uGhosted;
varying vec3 vViewNormal;

void main() {
  vec3 n = length(aContourNormal) > 0.001 ? aContourNormal : normal;
  vViewNormal = normalize(normalMatrix * n);
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  if (uGhosted > 0.5) {
    // Place ghosted rigs right before clear depth (1.0) so they never occlude
    // opaque rigs in the G-buffer while still marking empty-background silhouettes.
    gl_Position.z = 0.99999 * gl_Position.w;
  }
}
`;

const GBUFFER_FRAGMENT_SHADER = /* glsl */ `
uniform float uPartId;
uniform float uStateWeight;
varying vec3 vViewNormal;

vec2 encodeOct(vec3 n) {
  float denom = abs(n.x) + abs(n.y) + abs(n.z);
  vec2 p = n.xy / max(denom, 1e-5);
  if (n.z < 0.0) {
    vec2 s = vec2(p.x >= 0.0 ? 1.0 : -1.0, p.y >= 0.0 ? 1.0 : -1.0);
    p = (1.0 - abs(p.yx)) * s;
  }
  return p * 0.5 + 0.5;
}

void main() {
  vec3 n = normalize(vViewNormal);
  if (!gl_FrontFacing) {
    n = -n;
  }
  vec2 oct = encodeOct(n);
  gl_FragColor = vec4(oct, uPartId, uStateWeight);
}
`;

const CONTOUR_VERTEX_SHADER = /* glsl */ `
varying vec2 vUv;

void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const CONTOUR_FRAGMENT_SHADER = /* glsl */ `
uniform sampler2D tGBuffer;
uniform sampler2D tDepth;
uniform vec2 uResolution;
uniform float uDpr;
uniform float uCameraNear;
uniform float uCameraFar;
uniform float uIsOrtho;
uniform float uOrthoPixelScale;
uniform float uPerspPixelScale;
uniform vec3 uOuterColor;
uniform vec3 uInnerColor;
uniform vec3 uGhostColor;
uniform float uOuterOpacity;
uniform float uInnerOpacity;
uniform float uGhostOpacity;

varying vec2 vUv;

vec3 decodeOct(vec2 e) {
  vec2 f = e * 2.0 - 1.0;
  vec3 n = vec3(f.x, f.y, 1.0 - abs(f.x) - abs(f.y));
  if (n.z < 0.0) {
    vec2 s = vec2(n.x >= 0.0 ? 1.0 : -1.0, n.y >= 0.0 ? 1.0 : -1.0);
    n.xy = (1.0 - abs(n.yx)) * s;
  }
  return normalize(n);
}

float linearizeDepth(float d) {
  if (uIsOrtho > 0.5) {
    return mix(uCameraNear, uCameraFar, d);
  }
  float z = d * 2.0 - 1.0;
  return (2.0 * uCameraNear * uCameraFar) /
    max(1e-5, uCameraFar + uCameraNear - z * (uCameraFar - uCameraNear));
}

float stateOpacityMultiplier(float stateWeight) {
  if (stateWeight > 0.88) return 1.22; // highlighted
  if (stateWeight < 0.62) return 0.45; // dimmed
  return 1.0;                          // normal
}

float normalOrderKey(vec3 n) {
  return n.x * 0.37139 + n.y * 0.71317 + n.z * 0.59445;
}

void main() {
  vec2 texel = 1.0 / max(uResolution, vec2(1.0));
  vec4 centerG = texture2D(tGBuffer, vUv);
  float cState = centerG.a;
  bool cIsFg = cState > 0.08;
  bool cIsOpaque = cState > 0.35;
  bool cIsGhost = cIsFg && !cIsOpaque;

  vec2 offsets[8];
  offsets[0] = vec2( 1.0,  0.0);
  offsets[1] = vec2(-1.0,  0.0);
  offsets[2] = vec2( 0.0,  1.0);
  offsets[3] = vec2( 0.0, -1.0);
  offsets[4] = vec2( 1.0,  1.0);
  offsets[5] = vec2(-1.0,  1.0);
  offsets[6] = vec2( 1.0, -1.0);
  offsets[7] = vec2(-1.0, -1.0);

  // 1. Background pixel: soft outer AA fringe for crisp ~1.25px silhouettes without eating thin parts
  if (!cIsFg) {
    float maxFgEdge = 0.0;
    float maxGhostEdge = 0.0;
    float bestState = 0.75;

    float cardinalFringe = uDpr > 1.5 ? 0.72 : 0.34;
    float diagFringe = uDpr > 1.5 ? 0.36 : 0.16;

    for (int i = 0; i < 8; i++) {
      vec2 nUv = vUv + offsets[i] * texel;
      if (nUv.x < 0.0 || nUv.x > 1.0 || nUv.y < 0.0 || nUv.y > 1.0) continue;
      vec4 nG = texture2D(tGBuffer, nUv);
      float w = i < 4 ? cardinalFringe : diagFringe;
      if (nG.a > 0.35) {
        if (w > maxFgEdge) {
          maxFgEdge = w;
          bestState = nG.a;
        }
      } else if (nG.a > 0.08) {
        maxGhostEdge = max(maxGhostEdge, w * 0.65);
      }
    }

    if (maxFgEdge > 0.005) {
      float alpha = clamp(uOuterOpacity * maxFgEdge * stateOpacityMultiplier(bestState), 0.0, 0.96);
      gl_FragColor = vec4(uOuterColor, alpha);
      #include <colorspace_fragment>
      return;
    }
    if (maxGhostEdge > 0.005) {
      float alpha = clamp(uGhostOpacity * maxGhostEdge, 0.0, 0.45);
      gl_FragColor = vec4(uGhostColor, alpha);
      #include <colorspace_fragment>
      return;
    }
    discard;
  }

  // 2. Ghosted pixel: clean subtle outer silhouette only (zero interior clutter)
  if (cIsGhost) {
    float ghostEdge = 0.0;
    for (int i = 0; i < 8; i++) {
      vec2 nUv = vUv + offsets[i] * texel;
      bool outside = nUv.x < 0.0 || nUv.x > 1.0 || nUv.y < 0.0 || nUv.y > 1.0;
      float nState = outside ? 0.0 : texture2D(tGBuffer, nUv).a;
      if (nState <= 0.08) {
        float w = i < 4 ? 1.0 : 0.45;
        ghostEdge = max(ghostEdge, w);
      }
    }
    if (ghostEdge <= 0.005) discard;
    gl_FragColor = vec4(uGhostColor, clamp(uGhostOpacity * ghostEdge, 0.0, 0.45));
    #include <colorspace_fragment>
    return;
  }

  // 3. Opaque rig pixel: outer silhouette + interior depth occlusion + part seams + smooth-normal creases
  float cDepthRaw = texture2D(tDepth, vUv).r;
  float cZ = linearizeDepth(cDepthRaw);
  vec3 cN = decodeOct(centerG.rg);
  float cId = centerG.b;
  float cKey = normalOrderKey(cN);

  float pxWorld = uIsOrtho > 0.5 ? uOrthoPixelScale : (uPerspPixelScale * cZ);
  float nz = clamp(abs(cN.z), 0.14, 1.0);
  float slopeFactor = sqrt(max(0.0, 1.0 - nz * nz)) / nz;
  float depthThresh = pxWorld * (3.0 + 2.4 * min(slopeFactor, 5.5));

  float outerSil = 0.0;
  float innerDepth = 0.0;
  float partEdge = 0.0;
  float creaseEdge = 0.0;

  // At DPR=2, allow two-sided interior contours (2 physical px = 1.0 CSS px) for smooth AA;
  // at DPR=1, use one-sided tie-breakers so interior contours stay a crisp 1.0 CSS px hairline.
  bool twoSidedInterior = uDpr > 1.5;

  for (int i = 0; i < 8; i++) {
    vec2 nUv = vUv + offsets[i] * texel;
    float w = i < 4 ? 1.0 : 0.48;

    if (nUv.x < 0.0 || nUv.x > 1.0 || nUv.y < 0.0 || nUv.y > 1.0) {
      outerSil = max(outerSil, w);
      continue;
    }

    vec4 nG = texture2D(tGBuffer, nUv);
    float nState = nG.a;

    if (nState <= 0.35) {
      // Adjacent to background or ghosted rig -> outer silhouette
      outerSil = max(outerSil, w);
      continue;
    }

    float nZ = linearizeDepth(texture2D(tDepth, nUv).r);
    float dz = nZ - cZ;

    // Interior self-occlusion contour (foreground side at DPR=1; both sides softened at DPR=2)
    float dzAbs = twoSidedInterior ? abs(dz) : max(0.0, dz);
    float dResp = smoothstep(depthThresh, depthThresh * 2.2, dzAbs);
    if (twoSidedInterior && dz < 0.0) {
      dResp *= 0.55;
    }
    innerDepth = max(innerDepth, dResp * w);

    // Part / link boundary contour
    float nId = nG.b;
    if (abs(cId - nId) > 0.002) {
      bool takePart = twoSidedInterior || (cId < nId);
      if (takePart) {
        partEdge = max(partEdge, 0.85 * w);
      }
    } else if (dResp < 0.25) {
      // Smooth-normal geometric crease (strictly inside same part, non-grazing)
      vec3 nN = decodeOct(nG.rg);
      float minFacing = min(abs(cN.z), abs(nN.z));
      if (minFacing > 0.24) {
        float ndiff = 1.0 - clamp(dot(cN, nN), -1.0, 1.0);
        // ~64 deg (0.56) to ~80 deg (0.82) geometric bend -> crisp CAD corners, zero QEM/tread flecks
        float nResp = smoothstep(0.56, 0.82, ndiff);
        if (nResp > 0.001) {
          bool takeCrease = twoSidedInterior || (cKey < normalOrderKey(nN));
          if (takeCrease) {
            creaseEdge = max(creaseEdge, nResp * 0.74 * w);
          }
        }
      }
    }
  }

  float stateMult = stateOpacityMultiplier(cState);
  float innerStrength = max(innerDepth, max(partEdge, creaseEdge));

  if (outerSil <= 0.005 && innerStrength <= 0.005) {
    discard;
  }

  float outerAlpha = clamp(uOuterOpacity * outerSil * stateMult, 0.0, 0.96);
  float innerAlpha = clamp(uInnerOpacity * innerStrength * stateMult, 0.0, 0.92);

  if (outerAlpha >= innerAlpha) {
    gl_FragColor = vec4(uOuterColor, outerAlpha);
  } else {
    gl_FragColor = vec4(uInnerColor, innerAlpha);
  }
  #include <colorspace_fragment>
}
`;

function canUseContourPass(renderer: THREE.WebGLRenderer | null | undefined): renderer is THREE.WebGLRenderer {
  if (!renderer) return false;
  if (
    typeof renderer.getContext !== 'function' ||
    typeof renderer.setRenderTarget !== 'function' ||
    typeof renderer.getRenderTarget !== 'function' ||
    typeof renderer.getClearColor !== 'function' ||
    typeof renderer.getClearAlpha !== 'function' ||
    typeof renderer.setClearColor !== 'function' ||
    typeof renderer.render !== 'function'
  ) {
    return false;
  }
  try {
    const gl = renderer.getContext();
    if (!gl) return false;
    const isWebGL2 = Boolean(renderer.capabilities?.isWebGL2);
    if (!isWebGL2 && renderer.extensions && typeof renderer.extensions.has === 'function') {
      // Allow both real WebGL1 with WEBGL_depth_texture and mock renderers without capabilities
      if (!renderer.extensions.has('WEBGL_depth_texture') && typeof gl.getExtension === 'function') {
        if (!gl.getExtension('WEBGL_depth_texture')) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

export interface ContourRenderFrameArgs {
  renderer: THREE.WebGLRenderer | null;
  scene: THREE.Scene;
  camera: THREE.Camera;
  renderStyle: RigRenderStyle;
  palette: ThemePalette;
  width: number;
  height: number;
  dpr: number;
}

/**
 * Reusable screen-space Depth + Smooth-Normal + Part-ID Silhouette & Contour Pass
 * for `CAD` and `Muted` render styles.
 *
 * Architecture:
 * 1. Renders ONLY rig fill meshes (via `RIG_CONTOUR_LAYER` + `RIG_CONTOUR_GHOST_LAYER`)
 *    into a reusable full-resolution offscreen `WebGLRenderTarget` (`RGBA8` + 24-bit
 *    `DepthTexture`).
 * 2. Composites a fullscreen overlay quad mounted in the main `scene` at
 *    `renderOrder = 5` (after floor grid & rig fills, BEFORE TF frames, triads,
 *    and TransformControls gizmos), using `discard` on empty pixels so
 *    `transparentBackground: true` canvases preserve exact `alpha = 0`.
 * 3. Completely skipped when `renderStyle` is `'shaded'` or `'wireframe'`.
 */
export class RigContourPass {
  private target: THREE.WebGLRenderTarget | null = null;
  private rtWidth = 0;
  private rtHeight = 0;
  private disposed = false;
  private attachedScene: THREE.Scene | null = null;
  private lastPassActive = false;

  private readonly opaqueGBufferMat: THREE.ShaderMaterial;
  private readonly ghostGBufferMat: THREE.ShaderMaterial;
  private readonly overlayGeo: THREE.BufferGeometry;
  private readonly overlayMat: THREE.ShaderMaterial;
  public readonly overlayMesh: THREE.Mesh;

  private readonly savedClearColor = new THREE.Color();

  constructor(palette: ThemePalette, renderStyle: RigRenderStyle) {
    this.opaqueGBufferMat = this.createGBufferMaterial(false);
    this.ghostGBufferMat = this.createGBufferMaterial(true);

    // Fullscreen clip-space triangle (covers [-1, 1]^2 with 3 vertices, zero seam)
    this.overlayGeo = new THREE.BufferGeometry();
    this.overlayGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3),
    );

    const colors = resolveContourStyleColors(palette, renderStyle);
    this.overlayMat = new THREE.ShaderMaterial({
      vertexShader: CONTOUR_VERTEX_SHADER,
      fragmentShader: CONTOUR_FRAGMENT_SHADER,
      uniforms: {
        tGBuffer: { value: null },
        tDepth: { value: null },
        uResolution: { value: new THREE.Vector2(1, 1) },
        uDpr: { value: 1 },
        uCameraNear: { value: 0.01 },
        uCameraFar: { value: 100 },
        uIsOrtho: { value: 1 },
        uOrthoPixelScale: { value: 0.002 },
        uPerspPixelScale: { value: 0.001 },
        uOuterColor: { value: colors.outerColor.clone() },
        uInnerColor: { value: colors.innerColor.clone() },
        uGhostColor: { value: colors.ghostColor.clone() },
        uOuterOpacity: { value: colors.outerOpacity },
        uInnerOpacity: { value: colors.innerOpacity },
        uGhostOpacity: { value: colors.ghostOpacity },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      dithering: false,
      blending: THREE.NormalBlending,
    });

    this.overlayMesh = new THREE.Mesh(this.overlayGeo, this.overlayMat);
    this.overlayMesh.name = 'studio:contour_overlay';
    this.overlayMesh.frustumCulled = false;
    this.overlayMesh.renderOrder = 5;
    this.overlayMesh.visible = false;
    // Stay strictly on layer 0 so G-buffer passes never render the overlay quad
    this.overlayMesh.layers.set(0);
  }

  private createGBufferMaterial(ghosted: boolean): THREE.ShaderMaterial {
    const mat = new THREE.ShaderMaterial({
      vertexShader: GBUFFER_VERTEX_SHADER,
      fragmentShader: GBUFFER_FRAGMENT_SHADER,
      uniforms: {
        uPartId: { value: 1 / 255 },
        uStateWeight: { value: ghosted ? 0.25 : 0.75 },
        uGhosted: { value: ghosted ? 1.0 : 0.0 },
      },
      side: THREE.DoubleSide,
      transparent: false,
      depthTest: true,
      depthWrite: !ghosted,
      toneMapped: false,
      dithering: false,
      blending: THREE.NoBlending,
    });

    mat.onBeforeRender = (_renderer, _scene, _camera, _geometry, object) => {
      const rawId = Number(object.userData?.contourPartId);
      const partId = Number.isFinite(rawId) && rawId >= 1 && rawId <= 254 ? rawId : 1;
      const state = (object.userData?.contourState as RigHighlightState | undefined) ?? 'normal';
      mat.uniforms.uPartId!.value = partId / 255;
      mat.uniforms.uStateWeight!.value = encodeContourStateWeight(state);
      mat.uniformsNeedUpdate = true;
    };

    return mat;
  }

  public attachToScene(scene: THREE.Scene): void {
    if (this.disposed || this.attachedScene === scene) return;
    if (this.attachedScene) {
      this.attachedScene.remove(this.overlayMesh);
    }
    scene.add(this.overlayMesh);
    this.attachedScene = scene;
  }

  public isLastPassActive(): boolean {
    return this.lastPassActive;
  }

  public getTargetSize(): { width: number; height: number } {
    return { width: this.rtWidth, height: this.rtHeight };
  }

  public getOverlayUniforms(): Record<string, THREE.IUniform<unknown>> {
    return this.overlayMat.uniforms;
  }

  public ensureTargetSize(widthCss: number, heightCss: number, dpr: number): boolean {
    if (this.disposed) return false;
    const clampedDpr = Math.max(1, Math.min(2, dpr || 1));
    const pw = Math.max(1, Math.round(Math.max(1, widthCss) * clampedDpr));
    const ph = Math.max(1, Math.round(Math.max(1, heightCss) * clampedDpr));

    if (this.target && this.rtWidth === pw && this.rtHeight === ph) {
      return true;
    }

    if (this.target) {
      this.target.depthTexture?.dispose();
      this.target.dispose();
      this.target = null;
    }

    try {
      const depthTexture = new THREE.DepthTexture(pw, ph);
      depthTexture.format = THREE.DepthFormat;
      depthTexture.type = THREE.UnsignedIntType;
      depthTexture.minFilter = THREE.NearestFilter;
      depthTexture.magFilter = THREE.NearestFilter;

      const rt = new THREE.WebGLRenderTarget(pw, ph, {
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        format: THREE.RGBAFormat,
        type: THREE.UnsignedByteType,
        depthBuffer: true,
        stencilBuffer: false,
        generateMipmaps: false,
        samples: 0,
      });
      rt.depthTexture = depthTexture;

      this.target = rt;
      this.rtWidth = pw;
      this.rtHeight = ph;
      this.overlayMat.uniforms.tGBuffer!.value = rt.texture;
      this.overlayMat.uniforms.tDepth!.value = depthTexture;
      this.overlayMat.uniforms.uResolution!.value.set(pw, ph);
      this.overlayMat.uniforms.uDpr!.value = clampedDpr;
      return true;
    } catch {
      this.target = null;
      this.rtWidth = 0;
      this.rtHeight = 0;
      return false;
    }
  }

  public updateAppearance(palette: ThemePalette, renderStyle: RigRenderStyle): void {
    const colors = resolveContourStyleColors(palette, renderStyle);
    (this.overlayMat.uniforms.uOuterColor!.value as THREE.Color).copy(colors.outerColor);
    (this.overlayMat.uniforms.uInnerColor!.value as THREE.Color).copy(colors.innerColor);
    (this.overlayMat.uniforms.uGhostColor!.value as THREE.Color).copy(colors.ghostColor);
    this.overlayMat.uniforms.uOuterOpacity!.value = colors.outerOpacity;
    this.overlayMat.uniforms.uInnerOpacity!.value = colors.innerOpacity;
    this.overlayMat.uniforms.uGhostOpacity!.value = colors.ghostOpacity;
  }

  public updateCameraUniforms(camera: THREE.Camera, dpr: number): void {
    const clampedDpr = Math.max(1, Math.min(2, dpr || 1));
    const physH = Math.max(1, this.rtHeight || 1);
    this.overlayMat.uniforms.uDpr!.value = clampedDpr;

    if ((camera as THREE.OrthographicCamera).isOrthographicCamera) {
      const ortho = camera as THREE.OrthographicCamera;
      const frustumH = Math.abs(ortho.top - ortho.bottom) / Math.max(1e-4, ortho.zoom);
      this.overlayMat.uniforms.uCameraNear!.value = ortho.near;
      this.overlayMat.uniforms.uCameraFar!.value = ortho.far;
      this.overlayMat.uniforms.uIsOrtho!.value = 1.0;
      this.overlayMat.uniforms.uOrthoPixelScale!.value = frustumH / physH;
      this.overlayMat.uniforms.uPerspPixelScale!.value = 0.0;
    } else if ((camera as THREE.PerspectiveCamera).isPerspectiveCamera) {
      const persp = camera as THREE.PerspectiveCamera;
      const halfFovRad = ((persp.fov / Math.max(1e-4, persp.zoom)) * Math.PI) / 360;
      this.overlayMat.uniforms.uCameraNear!.value = persp.near;
      this.overlayMat.uniforms.uCameraFar!.value = persp.far;
      this.overlayMat.uniforms.uIsOrtho!.value = 0.0;
      this.overlayMat.uniforms.uOrthoPixelScale!.value = 0.0;
      this.overlayMat.uniforms.uPerspPixelScale!.value = (2.0 * Math.tan(halfFovRad)) / physH;
    }
  }

  /**
   * Renders the full frame:
   * - When `renderStyle` is `'shaded'` or `'wireframe'`, skips the contour pass
   *   completely and performs a single standard `renderer.render(scene, camera)`.
   * - When `renderStyle` is `'cad'` or `'muted'`, populates the offscreen G-buffer
   *   strictly from rig fill meshes, then renders `scene` once with the contour
   *   overlay quad visible at `renderOrder = 5` (between rigs and TF/gizmo overlays).
   */
  public renderFrame(args: ContourRenderFrameArgs): void {
    const { renderer, scene, camera, renderStyle, palette, width, height, dpr } = args;
    this.overlayMesh.visible = false;
    this.lastPassActive = false;

    if (this.disposed || !renderer) return;

    if (!isContourStyleActive(renderStyle) || !canUseContourPass(renderer)) {
      renderer.render(scene, camera);
      return;
    }

    this.attachToScene(scene);

    if (!this.ensureTargetSize(width, height, dpr) || !this.target) {
      renderer.render(scene, camera);
      return;
    }

    this.updateAppearance(palette, renderStyle);
    this.updateCameraUniforms(camera, dpr);

    // Save mutable renderer, scene, and camera state before offscreen G-buffer pass
    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    const prevBackground = scene.background;
    const prevOverrideMaterial = scene.overrideMaterial;
    const prevLayerMask = camera.layers.mask;
    renderer.getClearColor(this.savedClearColor);
    const prevClearAlpha = renderer.getClearAlpha();

    let gBufferReady = false;
    try {
      scene.background = null;
      renderer.setRenderTarget(this.target);
      renderer.setClearColor(0, 0);
      renderer.autoClear = false;
      renderer.clear(true, true, false);

      // 1a. Opaque rig fill meshes -> depth + octahedral smooth normal + partId + highlight state
      camera.layers.set(RIG_CONTOUR_LAYER);
      scene.overrideMaterial = this.opaqueGBufferMat;
      renderer.render(scene, camera);

      // 1b. Ghosted rig fill meshes (if any) -> background-only silhouette without occluding opaque rigs
      camera.layers.set(RIG_CONTOUR_GHOST_LAYER);
      scene.overrideMaterial = this.ghostGBufferMat;
      renderer.render(scene, camera);

      gBufferReady = true;
    } catch {
      gBufferReady = false;
    } finally {
      scene.overrideMaterial = prevOverrideMaterial;
      scene.background = prevBackground;
      camera.layers.mask = prevLayerMask;
      renderer.setClearColor(this.savedClearColor, prevClearAlpha);
      renderer.autoClear = prevAutoClear;
      renderer.setRenderTarget(prevTarget);
    }

    // 2. Main scene render with contour overlay quad composited at renderOrder = 5
    this.overlayMesh.visible = gBufferReady;
    this.lastPassActive = gBufferReady;
    try {
      renderer.render(scene, camera);
    } finally {
      this.overlayMesh.visible = false;
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.lastPassActive = false;
    this.overlayMesh.visible = false;
    if (this.attachedScene) {
      this.attachedScene.remove(this.overlayMesh);
      this.attachedScene = null;
    }
    if (this.target) {
      this.target.depthTexture?.dispose();
      this.target.dispose();
      this.target = null;
    }
    this.rtWidth = 0;
    this.rtHeight = 0;
    this.opaqueGBufferMat.dispose();
    this.ghostGBufferMat.dispose();
    this.overlayGeo.dispose();
    this.overlayMat.dispose();
  }
}
