import { threePosToRos } from './coords';
import { getInMemoryUrdfXml, isInMemoryGlbUri } from './inMemoryRigRegistry';
import { resolveAssetUrl } from './loader';
import type {
  AssetCoordinateSystem,
  CatalogUrdfSource,
  FiducialSpec,
  JointSpec,
  PrimitiveBodySpec,
  PrimitiveShapeSpec,
  RigSpec,
  UrdfManifest,
  Vec3,
} from './types';
import { buildCandidateMeshUrls, cloneUrdfSource, resolveUrdfUrl } from './urdfUrlUtils';
import {
  resolveCatalogEntryUrdfAssets,
  type CatalogEntry,
  type LoadedCatalog,
} from '../studio/catalog';
import {
  computeFiducialPlaqueDimensions,
  DEFAULT_FIDUCIAL_THICKNESS_M,
  getFiducialSpec,
} from '../studio/fiducials';

const DEG2RAD = Math.PI / 180;
const DEFAULT_DENSITY_KG_M3 = 500;
const MIN_SYNTH_MASS_KG = 0.05;
const MAX_SYNTH_MASS_KG = 50;

export type MeshExportFormat = 'stl' | 'glb';

export interface MeshFileRef {
  /** Clean relative archive path written into <mesh filename="...">, e.g. "meshes/trunk.stl" */
  archivePath: string;
  /** Fetchable URL for the mesh asset */
  url: string;
  /** Original filename string from source URDF or GLB asset */
  originalFilename: string;
  /** Lowercase file extension without leading dot ("stl", "dae", "obj", "glb", etc.) */
  format: string;
  /** Recursive mount path owning this mesh ([] for root rig) */
  rigPath: string[];
  /** Coordinate convention of the source mesh */
  coordinateSystem: AssetCoordinateSystem;
  /** Optional GLB URL if this rig also has a compact GLB asset */
  glbUrl?: string;
  /** Coordinate convention of `glbUrl` */
  glbCoordinateSystem?: AssetCoordinateSystem;
  /** Declarative fiducial marker spec for procedural GLB / STL plaque synthesis (no network fetch) */
  fiducialSpec?: FiducialSpec;
}

export interface JoinedUrdfSummary {
  linkCount: number;
  jointCount: number;
  actuatedJointCount: number;
  inertialCount: number;
  collisionCount: number;
  meshCount: number;
  synthesizedRigs: string[];
}

export interface RigUrdfSource {
  urdfXml: string;
  meshes?: Record<string, string>;
  baseUrl?: string;
}

export interface JoinUrdfOptions {
  /** Map from rigPathKey ("" for root, "a", "a/b") or rig name -> RigUrdfSource */
  sources?: ReadonlyMap<string, RigUrdfSource> | Record<string, RigUrdfSource>;
  /** Override output <robot name="..."> (defaults to sanitized spec.name) */
  robotName?: string;
}

export interface JoinedUrdfResult {
  robotName: string;
  urdfXml: string;
  meshes: MeshFileRef[];
  summary: JoinedUrdfSummary;
}

export interface ComposeJoinedUrdfOptions {
  catalog?: LoadedCatalog | null;
  fetchImpl?: typeof fetch;
  robotName?: string;
  onProgress?: (message: string) => void;
}

// ==================== PURE-TS XML PARSER & PRETTY SERIALIZER ====================

export interface XmlElement {
  tag: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  text?: string;
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(
    /&(amp|lt|gt|quot|apos|#x[0-9a-fA-F]+|#[0-9]+);/g,
    (match, entity: string) => {
      switch (entity) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default: {
          if (entity.startsWith('#x') || entity.startsWith('#X')) {
            const code = Number.parseInt(entity.slice(2), 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
          }
          if (entity.startsWith('#')) {
            const code = Number.parseInt(entity.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
          }
          return match;
        }
      }
    },
  );
}

export function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function parseUrdfXml(xmlInput: string): XmlElement {
  const xml = xmlInput.replace(/^\uFEFF/, '');
  const len = xml.length;
  let pos = 0;

  function skipWs(): void {
    while (pos < len && /\s/.test(xml[pos]!)) {
      pos += 1;
    }
  }

  function skipPrologAndComments(): void {
    while (pos < len) {
      skipWs();
      if (xml.startsWith('<!--', pos)) {
        const end = xml.indexOf('-->', pos + 4);
        if (end < 0) {
          throw new Error('Malformed URDF XML: unterminated comment');
        }
        pos = end + 3;
        continue;
      }
      if (xml.startsWith('<?', pos)) {
        const end = xml.indexOf('?>', pos + 2);
        if (end < 0) {
          throw new Error('Malformed URDF XML: unterminated processing instruction');
        }
        pos = end + 2;
        continue;
      }
      if (xml.startsWith('<!DOCTYPE', pos) || xml.startsWith('<!doctype', pos)) {
        let depth = 1;
        pos += 9;
        while (pos < len && depth > 0) {
          if (xml[pos] === '<') depth += 1;
          else if (xml[pos] === '>') depth -= 1;
          pos += 1;
        }
        continue;
      }
      break;
    }
  }

  function readName(): string {
    const start = pos;
    while (pos < len && /[A-Za-z0-9_.:-]/.test(xml[pos]!)) {
      pos += 1;
    }
    const name = xml.slice(start, pos);
    if (!name) {
      throw new Error(`Malformed URDF XML: expected identifier at offset ${pos}`);
    }
    return name;
  }

  function parseElement(): XmlElement {
    if (xml[pos] !== '<') {
      throw new Error(`Malformed URDF XML: expected "<" at offset ${pos}`);
    }
    pos += 1;
    const tag = readName();
    const attrs: Record<string, string> = {};

    while (pos < len) {
      skipWs();
      if (xml.startsWith('/>', pos)) {
        pos += 2;
        return { tag, attrs, children: [] };
      }
      if (xml[pos] === '>') {
        pos += 1;
        break;
      }
      const attrName = readName();
      skipWs();
      if (xml[pos] !== '=') {
        throw new Error(`Malformed URDF XML: expected "=" after attribute "${attrName}"`);
      }
      pos += 1;
      skipWs();
      const quote = xml[pos];
      if (quote !== '"' && quote !== "'") {
        throw new Error(`Malformed URDF XML: expected quote for attribute "${attrName}"`);
      }
      pos += 1;
      const valStart = pos;
      const valEnd = xml.indexOf(quote, valStart);
      if (valEnd < 0) {
        throw new Error(`Malformed URDF XML: unterminated attribute "${attrName}"`);
      }
      attrs[attrName] = decodeXmlEntities(xml.slice(valStart, valEnd));
      pos = valEnd + 1;
    }

    const children: XmlElement[] = [];
    const textChunks: string[] = [];

    while (pos < len) {
      if (xml.startsWith('<!--', pos)) {
        const end = xml.indexOf('-->', pos + 4);
        if (end < 0) throw new Error('Malformed URDF XML: unterminated comment');
        pos = end + 3;
        continue;
      }
      if (xml.startsWith('<![CDATA[', pos)) {
        const end = xml.indexOf(']]>', pos + 9);
        if (end < 0) throw new Error('Malformed URDF XML: unterminated CDATA');
        textChunks.push(xml.slice(pos + 9, end));
        pos = end + 3;
        continue;
      }
      if (xml.startsWith('<?', pos)) {
        const end = xml.indexOf('?>', pos + 2);
        if (end < 0) throw new Error('Malformed URDF XML: unterminated processing instruction');
        pos = end + 2;
        continue;
      }
      if (xml.startsWith('</', pos)) {
        pos += 2;
        const closeTag = readName();
        skipWs();
        if (xml[pos] !== '>') {
          throw new Error(`Malformed URDF XML: expected ">" for closing tag </${closeTag}>`);
        }
        pos += 1;
        if (closeTag !== tag) {
          throw new Error(`Malformed URDF XML: mismatched tag </${closeTag}> for <${tag}>`);
        }
        const joinedText = textChunks.join('').trim();
        return joinedText
          ? { tag, attrs, children, text: joinedText }
          : { tag, attrs, children };
      }
      if (xml[pos] === '<') {
        children.push(parseElement());
        continue;
      }
      const nextTag = xml.indexOf('<', pos);
      const rawText = nextTag < 0 ? xml.slice(pos) : xml.slice(pos, nextTag);
      pos = nextTag < 0 ? len : nextTag;
      if (rawText.trim()) {
        textChunks.push(decodeXmlEntities(rawText));
      }
    }

    throw new Error(`Malformed URDF XML: unclosed tag <${tag}>`);
  }

  skipPrologAndComments();
  if (pos >= len) {
    throw new Error('Malformed URDF XML: empty document');
  }
  const root = parseElement();
  return root;
}

function serializeXmlElement(el: XmlElement, indentLevel: number): string {
  const indent = '  '.repeat(indentLevel);
  const attrStr = Object.entries(el.attrs)
    .map(([k, v]) => ` ${k}="${escapeXml(v)}"`)
    .join('');

  if (el.children.length === 0 && !el.text) {
    return `${indent}<${el.tag}${attrStr}/>`;
  }
  if (el.children.length === 0 && el.text) {
    return `${indent}<${el.tag}${attrStr}>${escapeXml(el.text)}</${el.tag}>`;
  }
  const innerLines: string[] = [];
  if (el.text) {
    innerLines.push(`${'  '.repeat(indentLevel + 1)}${escapeXml(el.text)}`);
  }
  for (const child of el.children) {
    innerLines.push(serializeXmlElement(child, indentLevel + 1));
  }
  return `${indent}<${el.tag}${attrStr}>\n${innerLines.join('\n')}\n${indent}</${el.tag}>`;
}

export function serializeUrdfXml(root: XmlElement): string {
  return `<?xml version="1.0"?>\n${serializeXmlElement(root, 0)}\n`;
}

function cloneXmlElement(el: XmlElement): XmlElement {
  return {
    tag: el.tag,
    attrs: { ...el.attrs },
    children: el.children.map(cloneXmlElement),
    ...(el.text !== undefined ? { text: el.text } : {}),
  };
}

function makeEl(
  tag: string,
  attrs: Record<string, string> = {},
  children: XmlElement[] = [],
  text?: string,
): XmlElement {
  return text !== undefined ? { tag, attrs, children, text } : { tag, attrs, children };
}

// ==================== FORMATTING & IDENTIFIER HELPERS ====================

export function sanitizeUrdfIdentifier(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'rig';
}

function formatNum(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Number(value.toFixed(8));
  if (Math.abs(rounded) < 1e-9) return '0';
  return String(rounded);
}

function formatVec3(vec: Readonly<Vec3>): string {
  return `${formatNum(vec[0])} ${formatNum(vec[1])} ${formatNum(vec[2])}`;
}

export function rpyDegToRad(rpyDeg: Readonly<Vec3>): Vec3 {
  return [rpyDeg[0] * DEG2RAD, rpyDeg[1] * DEG2RAD, rpyDeg[2] * DEG2RAD];
}

function formatRpyRad(rpyDeg: Readonly<Vec3>): string {
  return formatVec3(rpyDegToRad(rpyDeg));
}

function prefixIdentifier(prefix: string, name: string): string {
  return prefix ? `${prefix}__${name}` : name;
}

function extractFilenameExtension(filename: string): string {
  const withoutQuery = filename.split(/[?#]/)[0] ?? filename;
  const base = withoutQuery.split(/[/\\]/).pop() ?? withoutQuery;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

function extractCleanBasename(filename: string, fallbackExt?: string): string {
  const withoutQuery = filename.split(/[?#]/)[0] ?? filename;
  const rawSeg = withoutQuery.split(/[/\\]/).pop() ?? 'mesh.stl';
  let rawBase = rawSeg;
  try {
    rawBase = decodeURIComponent(rawSeg);
  } catch {
    rawBase = rawSeg;
  }
  const cleanFallbackExt = fallbackExt
    ? fallbackExt.replace(/[^A-Za-z0-9]+/g, '').toLowerCase()
    : '';
  const dot = rawBase.lastIndexOf('.');
  if (dot <= 0) {
    const stem = rawBase
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '');
    const safeStem = stem || 'mesh';
    return cleanFallbackExt ? `${safeStem}.${cleanFallbackExt}` : safeStem;
  }
  const stem = rawBase
    .slice(0, dot)
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const ext = rawBase
    .slice(dot + 1)
    .replace(/[^A-Za-z0-9]+/g, '')
    .toLowerCase();
  return `${stem || 'mesh'}.${ext || cleanFallbackExt || 'stl'}`;
}

function resolveMeshUrlFromMap(
  rawFilename: string,
  meshes?: Record<string, string>,
  baseUrl?: string,
): string {
  if (meshes) {
    if (meshes[rawFilename]) {
      return meshes[rawFilename]!;
    }
    const stripped = rawFilename.replace(/^\.\//, '');
    if (meshes[stripped]) {
      return meshes[stripped]!;
    }
    // Strip package://<pkg>/ (or package:/// and package://../) prefix if present
    const pkgMatch = /^package:\/\/[^/]*\/(.+)$/i.exec(rawFilename);
    if (pkgMatch?.[1]) {
      const sub = pkgMatch[1];
      if (meshes[sub]) return meshes[sub]!;
      for (const [k, v] of Object.entries(meshes)) {
        if (k.endsWith(`/${sub}`) || k === sub) {
          return v;
        }
      }
    }
    const targetBase = rawFilename.split('/').pop();
    if (targetBase) {
      if (meshes[targetBase]) return meshes[targetBase]!;
      for (const [k, v] of Object.entries(meshes)) {
        if (k.split('/').pop() === targetBase) {
          return v;
        }
      }
    }
  }

  if (baseUrl && !/^package:\/\//i.test(rawFilename)) {
    return resolveAssetUrl(rawFilename, baseUrl);
  }
  return rawFilename;
}

// ==================== PRIMITIVE & FALLBACK URDF SYNTHESIS ====================

interface InertiaTensor {
  mass: number;
  com: Vec3;
  ixx: number;
  ixy: number;
  ixz: number;
  iyy: number;
  iyz: number;
  izz: number;
}

function computeShapeMassAndInertia(
  shape: PrimitiveShapeSpec,
  explicitMass?: number | null,
): { mass: number; ixx: number; iyy: number; izz: number } {
  let volume = 0.001;
  if (shape.kind === 'box') {
    volume = Math.max(1e-6, shape.size[0] * shape.size[1] * shape.size[2]);
  } else if (shape.kind === 'cylinder') {
    volume = Math.max(1e-6, Math.PI * shape.radius * shape.radius * shape.height);
  } else if (shape.kind === 'sphere') {
    volume = Math.max(1e-6, (4 / 3) * Math.PI * shape.radius ** 3);
  } else if (shape.kind === 'capsule') {
    volume = Math.max(
      1e-6,
      Math.PI * shape.radius * shape.radius * shape.height +
        (4 / 3) * Math.PI * shape.radius ** 3,
    );
  }

  const mass =
    typeof explicitMass === 'number' && Number.isFinite(explicitMass) && explicitMass > 0
      ? explicitMass
      : Math.min(MAX_SYNTH_MASS_KG, Math.max(MIN_SYNTH_MASS_KG, volume * DEFAULT_DENSITY_KG_M3));

  let ixx: number;
  let iyy: number;
  let izz: number;
  if (shape.kind === 'box') {
    const [sx, sy, sz] = shape.size;
    ixx = (mass / 12) * (sy * sy + sz * sz);
    iyy = (mass / 12) * (sx * sx + sz * sz);
    izz = (mass / 12) * (sx * sx + sy * sy);
  } else if (shape.kind === 'cylinder') {
    const { radius: r, height: h } = shape;
    ixx = (mass / 12) * (3 * r * r + h * h);
    iyy = ixx;
    izz = 0.5 * mass * r * r;
  } else if (shape.kind === 'sphere') {
    const { radius: r } = shape;
    ixx = 0.4 * mass * r * r;
    iyy = ixx;
    izz = ixx;
  } else {
    // Capsule: solid cylinder of length h + two hemispheres of radius r
    const { radius: r, height: h } = shape;
    const totalLen = h + 2 * r;
    ixx = (mass / 12) * (3 * r * r + totalLen * totalLen);
    iyy = ixx;
    izz = 0.5 * mass * r * r;
  }

  const minI = 1e-6;
  return {
    mass,
    ixx: Math.max(minI, ixx),
    iyy: Math.max(minI, iyy),
    izz: Math.max(minI, izz),
  };
}

function combineLinkBodiesInertia(bodies: PrimitiveBodySpec[]): InertiaTensor {
  const parts = bodies.map((body) => {
    const pos: Vec3 = body.xyz ?? body.shape.xyz ?? [0, 0, 0];
    const stats = computeShapeMassAndInertia(body.shape, body.mass);
    return { pos, ...stats };
  });

  let totalMass = 0;
  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (const p of parts) {
    totalMass += p.mass;
    cx += p.mass * p.pos[0];
    cy += p.mass * p.pos[1];
    cz += p.mass * p.pos[2];
  }

  if (totalMass <= 0) {
    return {
      mass: MIN_SYNTH_MASS_KG,
      com: [0, 0, 0],
      ixx: 1e-4,
      ixy: 0,
      ixz: 0,
      iyy: 1e-4,
      iyz: 0,
      izz: 1e-4,
    };
  }

  const com: Vec3 = [cx / totalMass, cy / totalMass, cz / totalMass];
  let ixx = 0;
  let ixy = 0;
  let ixz = 0;
  let iyy = 0;
  let iyz = 0;
  let izz = 0;

  for (const p of parts) {
    const dx = p.pos[0] - com[0];
    const dy = p.pos[1] - com[1];
    const dz = p.pos[2] - com[2];
    ixx += p.ixx + p.mass * (dy * dy + dz * dz);
    iyy += p.iyy + p.mass * (dx * dx + dz * dz);
    izz += p.izz + p.mass * (dx * dx + dy * dy);
    ixy -= p.mass * dx * dy;
    ixz -= p.mass * dx * dz;
    iyz -= p.mass * dy * dz;
  }

  return { mass: totalMass, com, ixx, ixy, ixz, iyy, iyz, izz };
}

function makeInertialElement(tensor: InertiaTensor): XmlElement {
  return makeEl('inertial', {}, [
    makeEl('origin', { xyz: formatVec3(tensor.com), rpy: '0 0 0' }),
    makeEl('mass', { value: formatNum(tensor.mass) }),
    makeEl('inertia', {
      ixx: formatNum(tensor.ixx),
      ixy: formatNum(tensor.ixy),
      ixz: formatNum(tensor.ixz),
      iyy: formatNum(tensor.iyy),
      iyz: formatNum(tensor.iyz),
      izz: formatNum(tensor.izz),
    }),
  ]);
}

function makePrimitiveGeometryElement(shape: PrimitiveShapeSpec): XmlElement {
  if (shape.kind === 'box') {
    return makeEl('geometry', {}, [makeEl('box', { size: formatVec3(shape.size) })]);
  }
  if (shape.kind === 'cylinder') {
    return makeEl('geometry', {}, [
      makeEl('cylinder', {
        radius: formatNum(shape.radius),
        length: formatNum(shape.height),
      }),
    ]);
  }
  if (shape.kind === 'sphere') {
    return makeEl('geometry', {}, [makeEl('sphere', { radius: formatNum(shape.radius) })]);
  }
  // Capsule -> URDF-compatible cylinder of equivalent bounding span
  return makeEl('geometry', {}, [
    makeEl('cylinder', {
      radius: formatNum(shape.radius),
      length: formatNum(shape.height + 2 * shape.radius),
    }),
  ]);
}

function synthesizePrimitiveUrdf(spec: RigSpec): XmlElement {
  if (spec.base.kind !== 'primitives') {
    throw new Error('synthesizePrimitiveUrdf called for non-primitive spec');
  }
  const { bodies, links: baseLinks = [], joints = [] } = spec.base;

  const linkOrder: string[] = [];
  const seenLinks = new Set<string>();
  const addLink = (name: string): void => {
    if (name && !seenLinks.has(name)) {
      seenLinks.add(name);
      linkOrder.push(name);
    }
  };

  addLink(spec.root_link);
  for (const l of baseLinks) addLink(l);
  for (const b of bodies) addLink(b.link);
  for (const j of joints) {
    addLink(j.parent);
    addLink(j.child);
  }

  // Group bodies by link
  const bodiesByLink = new Map<string, PrimitiveBodySpec[]>();
  for (const body of bodies) {
    const arr = bodiesByLink.get(body.link) ?? [];
    arr.push(body);
    bodiesByLink.set(body.link, arr);
  }

  const children: XmlElement[] = [];

  for (const linkName of linkOrder) {
    const linkBodies = bodiesByLink.get(linkName) ?? [];
    const linkChildren: XmlElement[] = [];

    if (linkBodies.length > 0) {
      linkChildren.push(makeInertialElement(combineLinkBodiesInertia(linkBodies)));
    }

    linkBodies.forEach((body, idx) => {
      const xyz: Vec3 = body.xyz ?? body.shape.xyz ?? [0, 0, 0];
      const rpyDeg: Vec3 = body.rpy_deg ?? body.shape.rpy_deg ?? [0, 0, 0];
      const originAttrs = { xyz: formatVec3(xyz), rpy: formatRpyRad(rpyDeg) };
      const rgba = body.rgba ?? body.shape.rgba;

      if (body.visual !== false) {
        const visChildren: XmlElement[] = [
          makeEl('origin', originAttrs),
          makePrimitiveGeometryElement(body.shape),
        ];
        if (rgba) {
          const matName = sanitizeUrdfIdentifier(body.name ?? `${linkName}_mat_${idx}`);
          visChildren.push(
            makeEl('material', { name: matName }, [
              makeEl('color', {
                rgba: `${formatNum(rgba[0])} ${formatNum(rgba[1])} ${formatNum(rgba[2])} ${formatNum(rgba[3])}`,
              }),
            ]),
          );
        }
        const visAttrs: Record<string, string> = body.name ? { name: body.name } : {};
        linkChildren.push(makeEl('visual', visAttrs, visChildren));
      }

      if (body.collision !== false) {
        const colAttrs: Record<string, string> = body.name ? { name: `${body.name}_col` } : {};
        linkChildren.push(
          makeEl('collision', colAttrs, [
            makeEl('origin', originAttrs),
            makePrimitiveGeometryElement(body.shape),
          ]),
        );
      }
    });

    children.push(makeEl('link', { name: linkName }, linkChildren));
  }

  for (const joint of joints) {
    children.push(synthesizeJointElement(joint));
  }

  // Ensure any link referenced by frames or mounts that wasn't already declared is attached as a stub
  ensureStubHostLinks(spec, seenLinks, children);

  return makeEl('robot', { name: sanitizeUrdfIdentifier(spec.name) }, children);
}

function synthesizeJointElement(joint: JointSpec): XmlElement {
  const jChildren: XmlElement[] = [
    makeEl('parent', { link: joint.parent }),
    makeEl('child', { link: joint.child }),
    makeEl('origin', { xyz: formatVec3(joint.xyz), rpy: formatRpyRad(joint.rpy_deg) }),
  ];

  if (joint.joint_type !== 'fixed') {
    const axis = joint.axis ?? [0, 0, 1];
    jChildren.push(makeEl('axis', { xyz: formatVec3(axis) }));
  }

  if (joint.joint_type === 'revolute' || joint.joint_type === 'prismatic') {
    const lower = joint.lower ?? (joint.joint_type === 'prismatic' ? -0.5 : -Math.PI);
    const upper = joint.upper ?? (joint.joint_type === 'prismatic' ? 0.5 : Math.PI);
    const effort = joint.effort ?? 10;
    const velocity = joint.velocity ?? 5;
    jChildren.push(
      makeEl('limit', {
        lower: formatNum(lower),
        upper: formatNum(upper),
        effort: formatNum(effort),
        velocity: formatNum(velocity),
      }),
    );
  }

  return makeEl('joint', { name: joint.name, type: joint.joint_type }, jChildren);
}

function computeFallbackBoxAndCenterRos(spec: RigSpec): { size: Vec3; center: Vec3 } {
  if (spec.assets?.bounds) {
    const { min, max } = spec.assets.bounds;
    const rawSize: Vec3 = [
      Math.max(0.02, Math.abs(max[0] - min[0])),
      Math.max(0.02, Math.abs(max[1] - min[1])),
      Math.max(0.02, Math.abs(max[2] - min[2])),
    ];
    const rawCenter: Vec3 = spec.assets.center ?? [
      (min[0] + max[0]) * 0.5,
      (min[1] + max[1]) * 0.5,
      (min[2] + max[2]) * 0.5,
    ];
    if (spec.assets.coordinate_system === 'ros_z_up') {
      return { size: rawSize, center: rawCenter };
    }
    // gltf_y_up -> ROS Z-up: (x, y, z)_gltf -> (x, -z, y)_ros; dims: (sx, sz, sy)
    return {
      size: [rawSize[0], rawSize[2], rawSize[1]],
      center: threePosToRos(rawCenter),
    };
  }
  if (spec.bounds) {
    return {
      size: [
        Math.max(0.02, spec.bounds.length),
        Math.max(0.02, spec.bounds.width),
        Math.max(0.02, spec.bounds.height),
      ],
      center: spec.bounds.xyz,
    };
  }
  return { size: [0.2, 0.2, 0.2], center: [0, 0, 0] };
}

function ensureStubHostLinks(
  spec: RigSpec,
  definedLinks: Set<string>,
  children: XmlElement[],
): void {
  const frameNames = new Set(spec.frames.map((f) => f.name));
  const neededParents = new Set<string>();
  for (const frame of spec.frames) {
    neededParents.add(frame.parent);
  }
  for (const mount of spec.mounts) {
    neededParents.add(mount.parent);
  }

  for (const parentName of neededParents) {
    if (!parentName || definedLinks.has(parentName) || frameNames.has(parentName)) {
      continue;
    }
    definedLinks.add(parentName);
    children.push(makeEl('link', { name: parentName }));
    children.push(
      makeEl(
        'joint',
        { name: `${sanitizeUrdfIdentifier(parentName)}_stub_joint`, type: 'fixed' },
        [
          makeEl('parent', { link: spec.root_link }),
          makeEl('child', { link: parentName }),
          makeEl('origin', { xyz: '0 0 0', rpy: '0 0 0' }),
        ],
      ),
    );
  }
}

function buildProceduralFiducialUri(fid: FiducialSpec): string {
  const thickness = fid.thickness_m ?? DEFAULT_FIDUCIAL_THICKNESS_M;
  const qz = fid.quiet_zone_cells ?? 1;
  return `fiducial://${sanitizeUrdfIdentifier(fid.family)}_${Math.trunc(fid.tag_id)}_${formatNum(fid.size_m)}_${formatNum(thickness)}_${qz}.glb`;
}

function synthesizeFiducialUrdf(spec: RigSpec): XmlElement {
  const fid = getFiducialSpec(spec);
  if (!fid) {
    throw new Error('synthesizeFiducialUrdf called on non-fiducial spec');
  }
  const thicknessM = fid.thickness_m ?? DEFAULT_FIDUCIAL_THICKNESS_M;
  const dims = computeFiducialPlaqueDimensions({ ...fid, thickness_m: thicknessM });
  const totalSizeM = dims.totalSizeM;
  const massKg = Math.max(0.005, totalSizeM * totalSizeM * thicknessM * 1200);
  const ixx = (massKg * (totalSizeM * totalSizeM + thicknessM * thicknessM)) / 12;
  const izz = (massKg * (totalSizeM * totalSizeM + totalSizeM * totalSizeM)) / 12;
  const centerZ = -0.5 * thicknessM;
  const fidUri = buildProceduralFiducialUri(fid);

  const linkChildren: XmlElement[] = [
    makeInertialElement({
      mass: massKg,
      com: [0, 0, centerZ],
      ixx,
      iyy: ixx,
      izz,
      ixy: 0,
      ixz: 0,
      iyz: 0,
    }),
    makeEl('visual', { name: `${sanitizeUrdfIdentifier(spec.name)}_visual` }, [
      makeEl('origin', { xyz: '0 0 0', rpy: '0 0 0' }),
      makeEl('geometry', {}, [makeEl('mesh', { filename: fidUri })]),
    ]),
    makeEl('collision', { name: `${sanitizeUrdfIdentifier(spec.name)}_collision` }, [
      makeEl('origin', { xyz: formatVec3([0, 0, centerZ]), rpy: '0 0 0' }),
      makeEl('geometry', {}, [
        makeEl('box', { size: formatVec3([totalSizeM, totalSizeM, thicknessM]) }),
      ]),
    ]),
  ];

  const definedLinks = new Set<string>([spec.root_link]);
  const children: XmlElement[] = [makeEl('link', { name: spec.root_link }, linkChildren)];
  ensureStubHostLinks(spec, definedLinks, children);

  return makeEl('robot', { name: sanitizeUrdfIdentifier(spec.name) }, children);
}

function synthesizeGlbFallbackUrdf(spec: RigSpec): XmlElement {
  const { size, center } = computeFallbackBoxAndCenterRos(spec);
  const boxShape: PrimitiveShapeSpec = { kind: 'box', size };
  const stats = computeShapeMassAndInertia(boxShape);
  const inertial = makeInertialElement({
    mass: stats.mass,
    com: center,
    ixx: stats.ixx,
    ixy: 0,
    ixz: 0,
    iyy: stats.iyy,
    iyz: 0,
    izz: stats.izz,
  });

  const rootLinkChildren: XmlElement[] = [inertial];

  if (spec.assets?.glb) {
    rootLinkChildren.push(
      makeEl('visual', {}, [
        makeEl('origin', { xyz: '0 0 0', rpy: '0 0 0' }),
        makeEl('geometry', {}, [makeEl('mesh', { filename: spec.assets.glb })]),
      ]),
    );
    rootLinkChildren.push(
      makeEl('collision', {}, [
        makeEl('origin', { xyz: '0 0 0', rpy: '0 0 0' }),
        makeEl('geometry', {}, [makeEl('mesh', { filename: spec.assets.glb })]),
      ]),
    );
  } else {
    rootLinkChildren.push(
      makeEl('visual', {}, [
        makeEl('origin', { xyz: formatVec3(center), rpy: '0 0 0' }),
        makePrimitiveGeometryElement(boxShape),
      ]),
    );
    rootLinkChildren.push(
      makeEl('collision', {}, [
        makeEl('origin', { xyz: formatVec3(center), rpy: '0 0 0' }),
        makePrimitiveGeometryElement(boxShape),
      ]),
    );
  }

  const children: XmlElement[] = [makeEl('link', { name: spec.root_link }, rootLinkChildren)];
  const definedLinks = new Set<string>([spec.root_link]);
  ensureStubHostLinks(spec, definedLinks, children);

  return makeEl('robot', { name: sanitizeUrdfIdentifier(spec.name) }, children);
}

// ==================== RECURSIVE URDF MERGING ENGINE ====================

interface MergeContext {
  sourcesByKey: Map<string, RigUrdfSource>;
  usedMountPrefixes: Set<string>;
  usedLinkNames: Set<string>;
  usedJointNames: Set<string>;
  usedArchivePaths: Set<string>;
  /** Deduplicate meshes by (rigPathKey + resolvedUrl) or (resolvedUrl + coordinateSystem) */
  meshDedup: Map<string, MeshFileRef>;
  meshes: MeshFileRef[];
  outputChildren: XmlElement[];
  synthesizedRigs: string[];
}

function lookupSource(
  spec: RigSpec,
  rigPath: string[],
  sourcesByKey: Map<string, RigUrdfSource>,
): RigUrdfSource | undefined {
  const pathKey = rigPath.join('/');
  if (sourcesByKey.has(pathKey)) {
    return sourcesByKey.get(pathKey);
  }
  if (spec.base.kind === 'catalog' && sourcesByKey.has(spec.base.robot)) {
    return sourcesByKey.get(spec.base.robot);
  }
  if (spec.base.kind === 'preset' && spec.base.catalog_id && sourcesByKey.has(spec.base.catalog_id)) {
    return sourcesByKey.get(spec.base.catalog_id);
  }
  if (sourcesByKey.has(spec.name)) {
    return sourcesByKey.get(spec.name);
  }
  return undefined;
}

function allocateUniqueName(candidate: string, used: Set<string>): string {
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  let suffix = 2;
  while (used.has(`${candidate}_${suffix}`)) {
    suffix += 1;
  }
  const unique = `${candidate}_${suffix}`;
  used.add(unique);
  return unique;
}

function allocateMountPrefix(parentPrefix: string, mountName: string, used: Set<string>): string {
  const cleanSeg = sanitizeUrdfIdentifier(mountName);
  const base = parentPrefix ? `${parentPrefix}__${cleanSeg}` : cleanSeg;
  return allocateUniqueName(base, used);
}

function allocateArchivePath(
  prefix: string,
  rawFilename: string,
  used: Set<string>,
  fallbackExt?: string,
): string {
  const base = extractCleanBasename(rawFilename, fallbackExt);
  const prefixed = prefix ? `${prefix}__${base}` : base;
  const candidate = `meshes/${prefixed}`;
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  const dot = prefixed.lastIndexOf('.');
  const stem = dot > 0 ? prefixed.slice(0, dot) : prefixed;
  const ext = dot > 0 ? prefixed.slice(dot) : '';
  let idx = 2;
  while (used.has(`meshes/${stem}_${idx}${ext}`)) {
    idx += 1;
  }
  const unique = `meshes/${stem}_${idx}${ext}`;
  used.add(unique);
  return unique;
}

function findUrdfRootLink(robotEl: XmlElement, preferredRoot: string): string {
  const allLinks: string[] = [];
  const childLinks = new Set<string>();

  for (const child of robotEl.children) {
    if (child.tag === 'link' && child.attrs.name) {
      allLinks.push(child.attrs.name);
    } else if (child.tag === 'joint') {
      const childEl = child.children.find((c) => c.tag === 'child');
      if (childEl?.attrs.link) {
        childLinks.add(childEl.attrs.link);
      }
    }
  }

  if (allLinks.includes(preferredRoot)) {
    return preferredRoot;
  }
  const topRoot = allLinks.find((l) => !childLinks.has(l));
  return topRoot ?? allLinks[0] ?? preferredRoot;
}

function rewriteMeshElementsInTree(
  el: XmlElement,
  rigSpec: RigSpec,
  rigPath: string[],
  prefix: string,
  source: RigUrdfSource | undefined,
  isSynthesizedGlb: boolean,
  ctx: MergeContext,
): void {
  if (el.tag === 'mesh' && el.attrs.filename) {
    const rawFilename = el.attrs.filename;
    const fiducialSpec =
      rawFilename.startsWith('fiducial://') ? getFiducialSpec(rigSpec) : null;
    if (fiducialSpec) {
      const dedupKey = `fiducial::${rawFilename}`;
      let ref = ctx.meshDedup.get(dedupKey);
      if (!ref) {
        const readableName = `${sanitizeUrdfIdentifier(fiducialSpec.family)}_${Math.trunc(fiducialSpec.tag_id)}.glb`;
        const archivePath = allocateArchivePath(prefix, readableName, ctx.usedArchivePaths, 'glb');
        ref = {
          archivePath,
          url: rawFilename,
          originalFilename: rawFilename,
          format: 'glb',
          rigPath: [...rigPath],
          coordinateSystem: 'gltf_y_up',
          fiducialSpec,
        };
        ctx.meshDedup.set(dedupKey, ref);
        ctx.meshes.push(ref);
      }
      el.attrs.filename = ref.archivePath;
      return;
    }

    const resolvedUrl = isSynthesizedGlb
      ? rawFilename
      : resolveMeshUrlFromMap(rawFilename, source?.meshes, source?.baseUrl);
    const coordSystem: AssetCoordinateSystem = isSynthesizedGlb
      ? (rigSpec.assets?.coordinate_system ?? 'gltf_y_up')
      : 'ros_z_up';
    const format = extractFilenameExtension(resolvedUrl) || extractFilenameExtension(rawFilename) || 'stl';
    const dedupKey = `${prefix}::${resolvedUrl}::${coordSystem}`;

    let ref = ctx.meshDedup.get(dedupKey);
    if (!ref) {
      const archivePath = allocateArchivePath(prefix, rawFilename, ctx.usedArchivePaths, format);
      ref = {
        archivePath,
        url: resolvedUrl,
        originalFilename: rawFilename,
        format,
        rigPath: [...rigPath],
        coordinateSystem: coordSystem,
        ...(rigSpec.assets?.glb && !isInMemoryGlbUri(rigSpec.assets.glb)
          ? {
              glbUrl: rigSpec.assets.glb,
              glbCoordinateSystem: rigSpec.assets.coordinate_system ?? 'gltf_y_up',
            }
          : {}),
      };
      ctx.meshDedup.set(dedupKey, ref);
      ctx.meshes.push(ref);
    }
    el.attrs.filename = ref.archivePath;
    return;
  }

  for (const child of el.children) {
    rewriteMeshElementsInTree(child, rigSpec, rigPath, prefix, source, isSynthesizedGlb, ctx);
  }
}

function prefixElementNamesInSubtree(
  el: XmlElement,
  prefix: string,
  localLinkNames: ReadonlySet<string>,
  localJointNames: ReadonlySet<string>,
  localMaterialNames: ReadonlySet<string>,
): void {
  if (!prefix) return;

  if (el.tag === 'material' && el.attrs.name) {
    if (localMaterialNames.has(el.attrs.name)) {
      el.attrs.name = prefixIdentifier(prefix, el.attrs.name);
    }
  } else if (el.tag === 'gazebo' && el.attrs.reference) {
    if (localLinkNames.has(el.attrs.reference) || localJointNames.has(el.attrs.reference)) {
      el.attrs.reference = prefixIdentifier(prefix, el.attrs.reference);
    }
  } else if (el.tag === 'transmission') {
    for (const child of el.children) {
      if (child.tag === 'joint' && child.attrs.name && localJointNames.has(child.attrs.name)) {
        child.attrs.name = prefixIdentifier(prefix, child.attrs.name);
      } else if (child.tag === 'actuator' && child.attrs.name) {
        child.attrs.name = prefixIdentifier(prefix, child.attrs.name);
      }
    }
    if (el.attrs.name) {
      el.attrs.name = prefixIdentifier(prefix, el.attrs.name);
    }
  }

  for (const child of el.children) {
    prefixElementNamesInSubtree(child, prefix, localLinkNames, localJointNames, localMaterialNames);
  }
}

function mergeRigRecursive(
  spec: RigSpec,
  rigPath: string[],
  prefix: string,
  ctx: MergeContext,
): { rootLinkName: string } {
  const source = lookupSource(spec, rigPath, ctx.sourcesByKey);
  let robotEl: XmlElement;
  let isSynthesizedGlb = false;

  if (source) {
    const parsed = parseUrdfXml(source.urdfXml);
    if (parsed.tag !== 'robot') {
      throw new Error(`Expected <robot> root element in URDF for rig "${spec.name}", got <${parsed.tag}>`);
    }
    robotEl = cloneXmlElement(parsed);
  } else if (spec.base.kind === 'fiducial') {
    robotEl = synthesizeFiducialUrdf(spec);
    isSynthesizedGlb = true;
    ctx.synthesizedRigs.push(rigPath.length > 0 ? rigPath.join('/') : spec.name);
  } else if (spec.base.kind === 'primitives') {
    robotEl = synthesizePrimitiveUrdf(spec);
    ctx.synthesizedRigs.push(rigPath.length > 0 ? rigPath.join('/') : spec.name);
  } else {
    robotEl = synthesizeGlbFallbackUrdf(spec);
    isSynthesizedGlb = Boolean(spec.assets?.glb);
    ctx.synthesizedRigs.push(rigPath.length > 0 ? rigPath.join('/') : spec.name);
  }

  // Collect local names for accurate prefixing
  const localLinkNames = new Set<string>();
  const localJointNames = new Set<string>();
  const localMaterialNames = new Set<string>();

  const collectMaterials = (node: XmlElement): void => {
    if (node.tag === 'material' && node.attrs.name) {
      localMaterialNames.add(node.attrs.name);
    }
    for (const ch of node.children) collectMaterials(ch);
  };

  for (const child of robotEl.children) {
    if (child.tag === 'link' && child.attrs.name) {
      localLinkNames.add(child.attrs.name);
    } else if (child.tag === 'joint' && child.attrs.name) {
      localJointNames.add(child.attrs.name);
    }
    collectMaterials(child);
  }

  const rawRootLink = findUrdfRootLink(robotEl, spec.root_link);
  const rigDefinedLinks = new Set<string>();

  // Rewrite & append all top-level elements from this rig's <robot>
  for (const child of robotEl.children) {
    const el = cloneXmlElement(child);

    if (el.tag === 'link' && el.attrs.name) {
      const nextName = prefixIdentifier(prefix, el.attrs.name);
      el.attrs.name = nextName;
      ctx.usedLinkNames.add(nextName);
      rigDefinedLinks.add(nextName);
      prefixElementNamesInSubtree(el, prefix, localLinkNames, localJointNames, localMaterialNames);
      rewriteMeshElementsInTree(el, spec, rigPath, prefix, source, isSynthesizedGlb, ctx);
      ctx.outputChildren.push(el);
    } else if (el.tag === 'joint' && el.attrs.name) {
      const nextJointName = allocateUniqueName(
        prefixIdentifier(prefix, el.attrs.name),
        ctx.usedJointNames,
      );
      el.attrs.name = nextJointName;
      for (const jChild of el.children) {
        if (jChild.tag === 'parent' && jChild.attrs.link) {
          jChild.attrs.link = prefixIdentifier(prefix, jChild.attrs.link);
        } else if (jChild.tag === 'child' && jChild.attrs.link) {
          jChild.attrs.link = prefixIdentifier(prefix, jChild.attrs.link);
        } else if (jChild.tag === 'mimic' && jChild.attrs.joint) {
          jChild.attrs.joint = prefixIdentifier(prefix, jChild.attrs.joint);
        }
      }
      ctx.outputChildren.push(el);
    } else if (el.tag === 'material' && el.attrs.name) {
      el.attrs.name = prefixIdentifier(prefix, el.attrs.name);
      ctx.outputChildren.push(el);
    } else {
      prefixElementNamesInSubtree(el, prefix, localLinkNames, localJointNames, localMaterialNames);
      rewriteMeshElementsInTree(el, spec, rigPath, prefix, source, isSynthesizedGlb, ctx);
      ctx.outputChildren.push(el);
    }
  }

  const resolvedRootLink = prefixIdentifier(prefix, rawRootLink);
  if (!rigDefinedLinks.has(resolvedRootLink)) {
    rigDefinedLinks.add(resolvedRootLink);
    ctx.usedLinkNames.add(resolvedRootLink);
    ctx.outputChildren.push(makeEl('link', { name: resolvedRootLink }));
  }

  // Track all valid host link targets (URDF links + all custom TF frames on this rig)
  const frameLinkMap = new Map<string, string>();
  for (const frame of spec.frames) {
    const prefixedFrame = prefixIdentifier(prefix, frame.name);
    frameLinkMap.set(frame.name, prefixedFrame);
  }

  const resolveHostParentLink = (rawParent: string): string => {
    const prefixed = prefixIdentifier(prefix, rawParent);
    if (rigDefinedLinks.has(prefixed)) return prefixed;
    const fromFrame = frameLinkMap.get(rawParent);
    if (fromFrame) return fromFrame;
    if (rigDefinedLinks.has(rawParent)) return rawParent;
    return resolvedRootLink;
  };

  // Emit custom TF frames (<link> + fixed <joint>)
  for (const frame of spec.frames) {
    const frameLinkName = prefixIdentifier(prefix, frame.name);
    if (rigDefinedLinks.has(frameLinkName)) {
      continue;
    }
    const parentLinkName = resolveHostParentLink(frame.parent);
    rigDefinedLinks.add(frameLinkName);
    ctx.usedLinkNames.add(frameLinkName);

    const frameJointName = allocateUniqueName(
      prefixIdentifier(prefix, `${sanitizeUrdfIdentifier(frame.name)}_joint`),
      ctx.usedJointNames,
    );

    ctx.outputChildren.push(makeEl('link', { name: frameLinkName }));
    ctx.outputChildren.push(
      makeEl('joint', { name: frameJointName, type: 'fixed' }, [
        makeEl('parent', { link: parentLinkName }),
        makeEl('child', { link: frameLinkName }),
        makeEl('origin', { xyz: formatVec3(frame.xyz), rpy: formatRpyRad(frame.rpy_deg) }),
      ]),
    );
  }

  // Recursively merge mounted child rigs and emit fixed mount joints
  for (const mount of spec.mounts) {
    const childRigPath = [...rigPath, mount.name];
    const childPrefix = allocateMountPrefix(prefix, mount.name, ctx.usedMountPrefixes);
    const { rootLinkName: childRootLink } = mergeRigRecursive(
      mount.rig,
      childRigPath,
      childPrefix,
      ctx,
    );

    const parentLinkName = resolveHostParentLink(mount.parent);
    const mountJointName = allocateUniqueName(
      `${childPrefix}__mount_joint`,
      ctx.usedJointNames,
    );

    ctx.outputChildren.push(
      makeEl('joint', { name: mountJointName, type: 'fixed' }, [
        makeEl('parent', { link: parentLinkName }),
        makeEl('child', { link: childRootLink }),
        makeEl('origin', { xyz: formatVec3(mount.xyz), rpy: formatRpyRad(mount.rpy_deg) }),
      ]),
    );
  }

  return { rootLinkName: resolvedRootLink };
}

function computeSummaryFromRobot(
  robotEl: XmlElement,
  meshes: MeshFileRef[],
  synthesizedRigs: string[],
): JoinedUrdfSummary {
  let linkCount = 0;
  let jointCount = 0;
  let actuatedJointCount = 0;
  let inertialCount = 0;
  let collisionCount = 0;

  for (const child of robotEl.children) {
    if (child.tag === 'link') {
      linkCount += 1;
      for (const linkChild of child.children) {
        if (linkChild.tag === 'inertial') inertialCount += 1;
        else if (linkChild.tag === 'collision') collisionCount += 1;
      }
    } else if (child.tag === 'joint') {
      jointCount += 1;
      const jType = (child.attrs.type ?? 'fixed').toLowerCase();
      if (jType !== 'fixed') {
        actuatedJointCount += 1;
      }
    }
  }

  return {
    linkCount,
    jointCount,
    actuatedJointCount,
    inertialCount,
    collisionCount,
    meshCount: meshes.length,
    synthesizedRigs: [...synthesizedRigs],
  };
}

/**
 * Pure synchronous client-side physics-grade URDF merger.
 * Merges root + recursive mounts, custom TF frames, mesh references, and synthesizes
 * valid URDF with inertial tensors for primitive or offline/GLB-only rigs.
 */
export function joinRigSpecUrdf(spec: RigSpec, options?: JoinUrdfOptions): JoinedUrdfResult {
  const sourcesByKey = new Map<string, RigUrdfSource>();
  if (options?.sources instanceof Map) {
    for (const [k, v] of options.sources.entries()) {
      sourcesByKey.set(k, v);
    }
  } else if (options?.sources) {
    for (const [k, v] of Object.entries(options.sources)) {
      sourcesByKey.set(k, v);
    }
  }

  const robotName = sanitizeUrdfIdentifier(options?.robotName ?? spec.name);
  const ctx: MergeContext = {
    sourcesByKey,
    usedMountPrefixes: new Set<string>(),
    usedLinkNames: new Set<string>(),
    usedJointNames: new Set<string>(),
    usedArchivePaths: new Set<string>(),
    meshDedup: new Map<string, MeshFileRef>(),
    meshes: [],
    outputChildren: [],
    synthesizedRigs: [],
  };

  mergeRigRecursive(spec, [], '', ctx);

  const robotEl = makeEl('robot', { name: robotName }, ctx.outputChildren);
  const summary = computeSummaryFromRobot(robotEl, ctx.meshes, ctx.synthesizedRigs);
  const urdfXml = serializeUrdfXml(robotEl);

  return {
    robotName,
    urdfXml,
    meshes: ctx.meshes,
    summary,
  };
}

/**
 * Produces a format-adjusted copy of a `JoinedUrdfResult` for live preview and export:
 * - `'stl'`: keeps original `.stl`/`.dae`/`.obj` meshes untouched and rewrites `.glb`-only
 *   `<mesh filename="...">` entries to `.stl` (ready for client-side GLB->STL conversion).
 * - `'glb'`: keeps `.glb` meshes as `.glb` and preserves original non-GLB meshes as-is.
 */
export function applyMeshExportFormat(
  result: JoinedUrdfResult,
  format: MeshExportFormat,
): JoinedUrdfResult {
  if (format === 'glb') {
    return {
      robotName: result.robotName,
      urdfXml: result.urdfXml,
      meshes: result.meshes.map((m) => ({
        ...m,
        rigPath: [...m.rigPath],
        ...(m.fiducialSpec ? { fiducialSpec: { ...m.fiducialSpec } } : {}),
      })),
      summary: {
        ...result.summary,
        synthesizedRigs: [...result.summary.synthesizedRigs],
      },
    };
  }

  // format === 'stl': rewrite GLB-only meshes to `.stl`
  const pathRewrite = new Map<string, string>();
  const usedPaths = new Set<string>(
    result.meshes
      .filter((m) => m.format !== 'glb')
      .map((m) => m.archivePath),
  );

  const nextMeshes: MeshFileRef[] = result.meshes.map((mesh) => {
    if (mesh.format !== 'glb') {
      return {
        ...mesh,
        rigPath: [...mesh.rigPath],
        ...(mesh.fiducialSpec ? { fiducialSpec: { ...mesh.fiducialSpec } } : {}),
      };
    }
    const baseTarget = mesh.archivePath.replace(/\.glb$/i, '.stl');
    let nextPath = baseTarget.endsWith('.stl') ? baseTarget : `${baseTarget}.stl`;
    if (usedPaths.has(nextPath)) {
      const stem = nextPath.slice(0, -4);
      let idx = 2;
      while (usedPaths.has(`${stem}_${idx}.stl`)) {
        idx += 1;
      }
      nextPath = `${stem}_${idx}.stl`;
    }
    usedPaths.add(nextPath);
    pathRewrite.set(mesh.archivePath, nextPath);
    return {
      ...mesh,
      archivePath: nextPath,
      rigPath: [...mesh.rigPath],
      ...(mesh.fiducialSpec ? { fiducialSpec: { ...mesh.fiducialSpec } } : {}),
    };
  });

  if (pathRewrite.size === 0) {
    return {
      robotName: result.robotName,
      urdfXml: result.urdfXml,
      meshes: nextMeshes,
      summary: {
        ...result.summary,
        synthesizedRigs: [...result.summary.synthesizedRigs],
      },
    };
  }

  const root = parseUrdfXml(result.urdfXml);
  const rewriteNode = (node: XmlElement): void => {
    if (node.tag === 'mesh' && node.attrs.filename) {
      const mapped = pathRewrite.get(node.attrs.filename);
      if (mapped) {
        node.attrs.filename = mapped;
      }
    }
    for (const ch of node.children) rewriteNode(ch);
  };
  rewriteNode(root);

  return {
    robotName: result.robotName,
    urdfXml: serializeUrdfXml(root),
    meshes: nextMeshes,
    summary: {
      ...result.summary,
      meshCount: nextMeshes.length,
      synthesizedRigs: [...result.summary.synthesizedRigs],
    },
  };
}

// ==================== ASYNC LOADER & COMPOSER ====================

function findMatchingCatalogEntry(
  rigSpec: RigSpec,
  catalog: LoadedCatalog | null | undefined,
): CatalogEntry | undefined {
  if (!catalog || catalog.entries.length === 0) return undefined;

  const candidates: string[] = [];
  if (rigSpec.base.kind === 'catalog') {
    candidates.push(rigSpec.base.robot);
  } else if (rigSpec.base.kind === 'preset' && rigSpec.base.catalog_id) {
    candidates.push(rigSpec.base.catalog_id);
  }
  candidates.push(rigSpec.name);

  for (const id of candidates) {
    const exact = catalog.entries.find(
      (e) => e.id === id || e.python_attr === id || e.id === `robot_${id}`,
    );
    if (exact && (exact.urdf || exact.urdf_manifest || exact.urdf_meshes || exact.urdf_source)) {
      return exact;
    }
  }

  if (rigSpec.assets?.source_hash) {
    const byHash = catalog.entries.find(
      (e) =>
        e.source_hash === rigSpec.assets?.source_hash &&
        (e.urdf || e.urdf_manifest || e.urdf_meshes || e.urdf_source),
    );
    if (byHash) return byHash;
  }

  for (const id of candidates) {
    const prefixed = catalog.entries.find(
      (e) => e.id.startsWith(`${id}_`) && (e.urdf || e.urdf_manifest || e.urdf_meshes || e.urdf_source),
    );
    if (prefixed) {
      return prefixed;
    }
  }

  return undefined;
}

function isValidUrdfManifest(raw: unknown): raw is UrdfManifest {
  if (typeof raw !== 'object' || raw === null) return false;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.urdf !== 'string' || !rec.urdf.trim()) return false;
  if (typeof rec.meshes !== 'object' || rec.meshes === null || Array.isArray(rec.meshes)) {
    return false;
  }
  return Object.values(rec.meshes).every((v) => typeof v === 'string');
}

function collectUrdfMeshFilenames(el: XmlElement, out: Set<string>): void {
  if (el.tag === 'mesh') {
    const filename = el.attrs.filename?.trim();
    if (filename) out.add(filename);
  }
  for (const child of el.children) {
    collectUrdfMeshFilenames(child, out);
  }
}

/**
 * Resolves source URDF XML and mesh maps across a RigSpec tree (root + all recursive mounts)
 * from `spec.assets`, catalog metadata, and optional lazy `urdf_manifest` endpoints, falling
 * back gracefully to synthesis whenever a source URDF is absent or fails to fetch.
 */
export async function composeJoinedUrdfForSpec(
  spec: RigSpec,
  options?: ComposeJoinedUrdfOptions,
): Promise<JoinedUrdfResult> {
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  const catalog = options?.catalog ?? null;

  const sources = new Map<string, RigUrdfSource>();
  const urdfTextCache = new Map<string, Promise<string | null>>();
  const manifestCache = new Map<string, Promise<UrdfManifest | null>>();

  const fetchUrdfXml = (url: string): Promise<string | null> => {
    const existing = urdfTextCache.get(url);
    if (existing) return existing;
    const cachedXml = getInMemoryUrdfXml(url);
    if (cachedXml !== undefined) {
      const cachedPromise = Promise.resolve().then(() => {
        try {
          const parsed = parseUrdfXml(cachedXml);
          return parsed.tag === 'robot' ? cachedXml : null;
        } catch {
          return null;
        }
      });
      urdfTextCache.set(url, cachedPromise);
      return cachedPromise;
    }
    const p = (async (): Promise<string | null> => {
      if (!fetchFn) return null;
      try {
        const res = await fetchFn(url, {
          headers: { Accept: 'application/xml, text/xml, text/plain, */*' },
        });
        if (!res.ok) return null;
        const text = await res.text();
        const parsed = parseUrdfXml(text);
        return parsed.tag === 'robot' ? text : null;
      } catch {
        return null;
      }
    })();
    urdfTextCache.set(url, p);
    return p;
  };

  const fetchManifest = (url: string): Promise<UrdfManifest | null> => {
    const existing = manifestCache.get(url);
    if (existing) return existing;
    const p = (async (): Promise<UrdfManifest | null> => {
      if (!fetchFn) return null;
      try {
        const res = await fetchFn(url, { headers: { Accept: 'application/json' } });
        if (!res.ok) return null;
        const data: unknown = await res.json();
        if (!isValidUrdfManifest(data)) return null;
        const resolvedBase = res.url || url;
        const resolvedMeshes: Record<string, string> = {};
        for (const [k, v] of Object.entries(data.meshes)) {
          resolvedMeshes[k] = resolveAssetUrl(v, resolvedBase);
        }
        return {
          urdf: resolveAssetUrl(data.urdf, resolvedBase),
          meshes: resolvedMeshes,
        };
      } catch {
        return null;
      }
    })();
    manifestCache.set(url, p);
    return p;
  };

  // Walk entire rig tree and gather all rigs needing resolution
  const rigNodes: Array<{ rig: RigSpec; pathKey: string }> = [];
  const collectRigs = (rig: RigSpec, pathSegments: string[]): void => {
    rigNodes.push({ rig, pathKey: pathSegments.join('/') });
    for (const mount of rig.mounts) {
      collectRigs(mount.rig, [...pathSegments, mount.name]);
    }
  };
  collectRigs(spec, []);

  await Promise.all(
    rigNodes.map(async ({ rig, pathKey }) => {
      if (rig.base.kind === 'fiducial') {
        return;
      }
      let urdfSource: CatalogUrdfSource | undefined =
        rig.urdf_source ?? rig.assets?.urdf_source ?? undefined;
      let urdfUrl = rig.assets?.urdf;
      let meshes: Record<string, string> | undefined = rig.assets?.urdf_meshes
        ? { ...rig.assets.urdf_meshes }
        : undefined;
      let manifestUrl = rig.assets?.urdf_manifest;

      if (!urdfUrl || !meshes || !urdfSource) {
        const catEntry = findMatchingCatalogEntry(rig, catalog);
        if (catEntry) {
          const resolvedEntry = resolveCatalogEntryUrdfAssets(catEntry, catalog?.baseUrl);
          if (!urdfUrl && resolvedEntry.urdf) urdfUrl = resolvedEntry.urdf;
          if (!meshes && resolvedEntry.urdf_meshes) meshes = { ...resolvedEntry.urdf_meshes };
          if (!manifestUrl && resolvedEntry.urdf_manifest) manifestUrl = resolvedEntry.urdf_manifest;
          if (!urdfSource && resolvedEntry.urdf_source) {
            urdfSource = cloneUrdfSource(resolvedEntry.urdf_source);
          }
        }
      }

      if (!urdfUrl && urdfSource?.urdf_url) {
        urdfUrl = resolveUrdfUrl(urdfSource.urdf_url, catalog?.baseUrl);
      }

      if ((!urdfUrl || !meshes) && manifestUrl) {
        options?.onProgress?.(`Fetching URDF manifest for ${rig.name}…`);
        const manifest = await fetchManifest(manifestUrl);
        if (manifest) {
          if (!urdfUrl) urdfUrl = manifest.urdf;
          if (!meshes) meshes = manifest.meshes;
        }
      }

      if (!urdfUrl) {
        return;
      }

      options?.onProgress?.(`Fetching URDF for ${rig.name}…`);
      let xml = await fetchUrdfXml(urdfUrl);

      // Fallback for imported/serialized RigSpecs carrying catalog-relative asset paths (e.g. `urdf/go2_webrtc.urdf`)
      if (!xml && catalog) {
        const catEntry = findMatchingCatalogEntry(rig, catalog);
        if (catEntry) {
          const resolvedEntry = resolveCatalogEntryUrdfAssets(catEntry, catalog.baseUrl);
          const candidateEntryUrdf = resolvedEntry.urdf ?? resolvedEntry.urdf_source?.urdf_url;
          if (candidateEntryUrdf && candidateEntryUrdf !== urdfUrl) {
            const catXml = await fetchUrdfXml(candidateEntryUrdf);
            if (catXml) {
              xml = catXml;
              urdfUrl = candidateEntryUrdf;
              if (!urdfSource && resolvedEntry.urdf_source) {
                urdfSource = cloneUrdfSource(resolvedEntry.urdf_source);
              }
              if (resolvedEntry.urdf_meshes) {
                meshes = { ...resolvedEntry.urdf_meshes };
              } else if (meshes && catalog.baseUrl) {
                const rebasedMeshes: Record<string, string> = {};
                for (const [k, v] of Object.entries(meshes)) {
                  rebasedMeshes[k] = resolveAssetUrl(v, catalog.baseUrl);
                }
                meshes = rebasedMeshes;
              }
            }
          } else if (!resolvedEntry.urdf && resolvedEntry.urdf_manifest) {
            const manifest = await fetchManifest(resolvedEntry.urdf_manifest);
            if (manifest) {
              const manXml = await fetchUrdfXml(manifest.urdf);
              if (manXml) {
                xml = manXml;
                urdfUrl = manifest.urdf;
                meshes = manifest.meshes;
              }
            }
          }
        }
        if (!xml && catalog.baseUrl) {
          const rebasedUrdf = resolveUrdfUrl(urdfUrl, catalog.baseUrl);
          if (rebasedUrdf !== urdfUrl) {
            const rebasedXml = await fetchUrdfXml(rebasedUrdf);
            if (rebasedXml) {
              xml = rebasedXml;
              urdfUrl = rebasedUrdf;
              if (meshes) {
                const rebasedMeshes: Record<string, string> = {};
                for (const [k, v] of Object.entries(meshes)) {
                  rebasedMeshes[k] = resolveAssetUrl(v, catalog.baseUrl);
                }
                meshes = rebasedMeshes;
              }
            }
          }
        }
      }

      if (xml) {
        if (urdfSource) {
          try {
            const parsedRoot = parseUrdfXml(xml);
            const rawFilenames = new Set<string>();
            collectUrdfMeshFilenames(parsedRoot, rawFilenames);
            if (rawFilenames.size > 0) {
              let augmentedMeshes = meshes;
              for (const rawFilename of rawFilenames) {
                if (
                  augmentedMeshes &&
                  resolveMeshUrlFromMap(rawFilename, augmentedMeshes) !== rawFilename
                ) {
                  continue;
                }
                const candidates = buildCandidateMeshUrls(rawFilename, urdfSource);
                if (candidates.length > 0) {
                  if (!augmentedMeshes) {
                    augmentedMeshes = {};
                  }
                  augmentedMeshes[rawFilename] = candidates[0]!;
                }
              }
              meshes = augmentedMeshes;
            }
          } catch {
            // Non-fatal: joinRigSpecUrdf handles fallback if XML parsing fails
          }
        }
        sources.set(pathKey, {
          urdfXml: xml,
          meshes,
          baseUrl: urdfUrl,
        });
      }
    }),
  );

  return joinRigSpecUrdf(spec, {
    sources,
    robotName: options?.robotName,
  });
}
