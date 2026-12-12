import { isEphemeralInMemoryGlbUri } from './inMemoryRigRegistry';
import { cloneUrdfSource, resolveUrdfUrl } from './urdfUrlUtils';
import type {
  AssetCoordinateSystem,
  BuiltinMountSpec,
  CatalogUrdfSource,
  ContractPort,
  DriverSpec,
  FiducialSpec,
  JointSpec,
  JointType,
  MountHintSpec,
  PrimitiveBodySpec,
  PrimitiveShapeSpec,
  Rgba,
  RigAssets,
  RigBase,
  RigBoundsSpec,
  RigContract,
  RigFrame,
  RigMount,
  RigSpec,
  Vec3,
} from './types';

export class RigSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RigSpecError';
  }
}

const VALID_JOINT_TYPES = new Set<JointType>(['fixed', 'revolute', 'continuous', 'prismatic']);
const VALID_COORD_SYSTEMS = new Set<AssetCoordinateSystem>(['gltf_y_up', 'ros_z_up']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseFiniteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RigSpecError(`${path} must be a finite number`);
  }
  return value;
}

function parsePositiveNumber(value: unknown, path: string): number {
  const n = parseFiniteNumber(value, path);
  if (n <= 0) {
    throw new RigSpecError(`${path} must be > 0`);
  }
  return n;
}

function parseBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    throw new RigSpecError(`${path} must be a boolean`);
  }
  return value;
}

function parseVec3(value: unknown, path: string, fallback?: Vec3): Vec3 {
  if (value === undefined && fallback) {
    return [fallback[0], fallback[1], fallback[2]];
  }
  if (!Array.isArray(value) || value.length !== 3) {
    throw new RigSpecError(`${path} must be a 3-element numeric tuple`);
  }
  return [
    parseFiniteNumber(value[0], `${path}[0]`),
    parseFiniteNumber(value[1], `${path}[1]`),
    parseFiniteNumber(value[2], `${path}[2]`),
  ];
}

function parseRgba(value: unknown, path: string): Rgba {
  if (!Array.isArray(value) || value.length !== 4) {
    throw new RigSpecError(`${path} must be a 4-element RGBA tuple`);
  }
  const result: number[] = [];
  for (let i = 0; i < 4; i++) {
    const channel = parseFiniteNumber(value[i], `${path}[${i}]`);
    if (channel < 0 || channel > 1) {
      throw new RigSpecError(`${path}[${i}] must be within [0, 1]`);
    }
    result.push(channel);
  }
  return result as Rgba;
}

function parseNonEmptyString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RigSpecError(`${path} must be a non-empty string`);
  }
  return value;
}

function parseStringArray(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) {
    throw new RigSpecError(`${path} must be an array of strings`);
  }
  return value.map((item, i) => parseNonEmptyString(item, `${path}[${i}]`));
}

function parseStringRecord(value: unknown, path: string): Record<string, string> {
  if (!isRecord(value)) {
    throw new RigSpecError(`${path} must be a string map`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string') {
      throw new RigSpecError(`${path}.${k} must be a string`);
    }
    out[k] = v;
  }
  return out;
}

function parseJointSpec(raw: unknown, path: string): JointSpec {
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be an object`);
  }
  const jointTypeRaw = parseNonEmptyString(raw.joint_type, `${path}.joint_type`);
  if (!VALID_JOINT_TYPES.has(jointTypeRaw as JointType)) {
    throw new RigSpecError(`${path}.joint_type "${jointTypeRaw}" is not valid`);
  }
  const joint: JointSpec = {
    name: parseNonEmptyString(raw.name, `${path}.name`),
    joint_type: jointTypeRaw as JointType,
    parent: parseNonEmptyString(raw.parent, `${path}.parent`),
    child: parseNonEmptyString(raw.child, `${path}.child`),
    xyz: parseVec3(raw.xyz, `${path}.xyz`, [0, 0, 0]),
    rpy_deg: parseVec3(raw.rpy_deg, `${path}.rpy_deg`, [0, 0, 0]),
  };
  if (raw.axis !== undefined) {
    joint.axis = parseVec3(raw.axis, `${path}.axis`);
  }
  if (raw.lower !== undefined) {
    joint.lower = raw.lower === null ? null : parseFiniteNumber(raw.lower, `${path}.lower`);
  }
  if (raw.upper !== undefined) {
    joint.upper = raw.upper === null ? null : parseFiniteNumber(raw.upper, `${path}.upper`);
  }
  if (raw.effort !== undefined) {
    joint.effort = raw.effort === null ? null : parseFiniteNumber(raw.effort, `${path}.effort`);
  }
  if (raw.velocity !== undefined) {
    joint.velocity =
      raw.velocity === null ? null : parseFiniteNumber(raw.velocity, `${path}.velocity`);
  }
  return joint;
}

function parsePrimitiveShape(
  raw: unknown,
  path: string,
  includeMeta: boolean,
): PrimitiveShapeSpec {
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be an object`);
  }
  const kind = parseNonEmptyString(raw.kind, `${path}.kind`);
  const meta: {
    xyz?: Vec3;
    rpy_deg?: Vec3;
    rgba?: Rgba;
    name?: string;
    shape_kind?: string;
  } = {};

  if (includeMeta) {
    if (raw.xyz !== undefined) {
      meta.xyz = parseVec3(raw.xyz, `${path}.xyz`);
    }
    if (raw.rpy_deg !== undefined) {
      meta.rpy_deg = parseVec3(raw.rpy_deg, `${path}.rpy_deg`);
    }
    if (raw.rgba !== undefined) {
      meta.rgba = parseRgba(raw.rgba, `${path}.rgba`);
    }
    if (typeof raw.name === 'string' && raw.name.length > 0) {
      meta.name = raw.name;
    }
    if (typeof raw.shape_kind === 'string' && raw.shape_kind.length > 0) {
      meta.shape_kind = raw.shape_kind;
    }
  }

  switch (kind) {
    case 'box': {
      const size = parseVec3(raw.size, `${path}.size`);
      if (size[0] <= 0 || size[1] <= 0 || size[2] <= 0) {
        throw new RigSpecError(`${path}.size dimensions must all be > 0`);
      }
      const architectural =
        includeMeta && raw.architectural !== undefined
          ? parseBoolean(raw.architectural, `${path}.architectural`)
          : undefined;
      return {
        ...meta,
        kind: 'box',
        size,
        ...(architectural !== undefined ? { architectural } : {}),
      };
    }
    case 'cylinder': {
      const radius = parsePositiveNumber(raw.radius, `${path}.radius`);
      const height = parsePositiveNumber(
        raw.height ?? raw.length,
        raw.height !== undefined ? `${path}.height` : `${path}.length`,
      );
      return { ...meta, kind: 'cylinder', radius, height };
    }
    case 'sphere': {
      const radius = parsePositiveNumber(raw.radius, `${path}.radius`);
      return { ...meta, kind: 'sphere', radius };
    }
    case 'capsule': {
      const radius = parsePositiveNumber(raw.radius, `${path}.radius`);
      const height = parsePositiveNumber(
        raw.height ?? raw.length,
        raw.height !== undefined ? `${path}.height` : `${path}.length`,
      );
      return { ...meta, kind: 'capsule', radius, height };
    }
    default:
      throw new RigSpecError(`${path}.kind "${kind}" is not supported`);
  }
}

function parsePrimitiveBody(
  raw: unknown,
  path: string,
  defaultLink: string,
): PrimitiveBodySpec {
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be an object`);
  }

  const isCanonical = raw.shape !== undefined;
  const link = isCanonical
    ? parseNonEmptyString(raw.link, `${path}.link`)
    : typeof raw.link === 'string' && raw.link.trim().length > 0
      ? raw.link
      : defaultLink;

  const shape = isCanonical
    ? parsePrimitiveShape(raw.shape, `${path}.shape`, true)
    : parsePrimitiveShape(raw, path, false);

  const body: PrimitiveBodySpec = {
    link,
    shape,
  };

  if (raw.xyz !== undefined) {
    body.xyz = parseVec3(raw.xyz, `${path}.xyz`);
  }
  if (raw.rpy_deg !== undefined) {
    body.rpy_deg = parseVec3(raw.rpy_deg, `${path}.rpy_deg`);
  }
  if (typeof raw.name === 'string' && raw.name.length > 0) {
    body.name = raw.name;
  }
  if (raw.rgba !== undefined) {
    body.rgba = raw.rgba === null ? null : parseRgba(raw.rgba, `${path}.rgba`);
  }
  if (raw.collision !== undefined) {
    body.collision = parseBoolean(raw.collision, `${path}.collision`);
  }
  if (raw.visual !== undefined) {
    body.visual = parseBoolean(raw.visual, `${path}.visual`);
  }
  if (raw.mass !== undefined) {
    body.mass = raw.mass === null ? null : parseFiniteNumber(raw.mass, `${path}.mass`);
  }
  if (raw.friction !== undefined) {
    body.friction = raw.friction === null ? null : parseVec3(raw.friction, `${path}.friction`);
  }

  return body;
}

function parseBase(raw: unknown, path: string, rootLink: string): RigBase {
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be an object`);
  }
  const kind = parseNonEmptyString(raw.kind, `${path}.kind`);
  switch (kind) {
    case 'preset': {
      const ref = parseNonEmptyString(
        raw.ref ?? raw.preset ?? raw.name ?? raw.id,
        `${path}.ref`,
      );
      let kwargs: Record<string, unknown> | undefined;
      if (raw.kwargs !== undefined) {
        if (!isRecord(raw.kwargs)) {
          throw new RigSpecError(`${path}.kwargs must be an object`);
        }
        kwargs = { ...raw.kwargs };
      }
      const catalog_id =
        raw.catalog_id !== undefined
          ? parseNonEmptyString(raw.catalog_id, `${path}.catalog_id`)
          : undefined;
      const urdf_ref =
        raw.urdf_ref !== undefined
          ? parseNonEmptyString(raw.urdf_ref, `${path}.urdf_ref`)
          : undefined;
      return {
        kind: 'preset',
        ref,
        ...(kwargs !== undefined ? { kwargs } : {}),
        ...(catalog_id !== undefined ? { catalog_id } : {}),
        ...(urdf_ref !== undefined ? { urdf_ref } : {}),
      };
    }
    case 'catalog': {
      const robot = parseNonEmptyString(
        raw.robot ?? raw.id ?? raw.catalog_id ?? raw.name,
        `${path}.robot`,
      );
      return { kind: 'catalog', robot };
    }
    case 'urdf': {
      const urdfPath = parseNonEmptyString(raw.path, `${path}.path`);
      const package_dirs =
        raw.package_dirs !== undefined
          ? parseStringRecord(raw.package_dirs, `${path}.package_dirs`)
          : undefined;
      const mjcf_path =
        raw.mjcf_path !== undefined
          ? parseNonEmptyString(raw.mjcf_path, `${path}.mjcf_path`)
          : undefined;
      return {
        kind: 'urdf',
        path: urdfPath,
        ...(package_dirs !== undefined ? { package_dirs } : {}),
        ...(mjcf_path !== undefined ? { mjcf_path } : {}),
      };
    }
    case 'mjcf': {
      const mjcfPath = parseNonEmptyString(raw.path, `${path}.path`);
      return { kind: 'mjcf', path: mjcfPath };
    }
    case 'fiducial': {
      const allowedKeys = new Set([
        'kind',
        'family',
        'tag_id',
        'size_m',
        'thickness_m',
        'quiet_zone_cells',
      ]);
      for (const k of Object.keys(raw)) {
        if (!allowedKeys.has(k)) {
          throw new RigSpecError(`${path}: unexpected key "${k}" on fiducial base`);
        }
      }
      const family = parseNonEmptyString(raw.family, `${path}.family`);
      const tagId = parseFiniteNumber(raw.tag_id, `${path}.tag_id`);
      if (!Number.isInteger(tagId) || tagId < 0) {
        throw new RigSpecError(`${path}.tag_id must be a non-negative integer`);
      }
      const sizeM = parsePositiveNumber(raw.size_m, `${path}.size_m`);
      const thicknessM =
        raw.thickness_m !== undefined
          ? parsePositiveNumber(raw.thickness_m, `${path}.thickness_m`)
          : undefined;
      let quietZoneCells: number | undefined;
      if (raw.quiet_zone_cells !== undefined) {
        const qz = parseFiniteNumber(raw.quiet_zone_cells, `${path}.quiet_zone_cells`);
        if (!Number.isInteger(qz) || qz < 0) {
          throw new RigSpecError(`${path}.quiet_zone_cells must be a non-negative integer`);
        }
        quietZoneCells = qz;
      }
      return {
        kind: 'fiducial',
        family,
        tag_id: tagId,
        size_m: sizeM,
        ...(thicknessM !== undefined ? { thickness_m: thicknessM } : {}),
        ...(quietZoneCells !== undefined ? { quiet_zone_cells: quietZoneCells } : {}),
      };
    }
    case 'primitives': {
      if (!Array.isArray(raw.bodies)) {
        throw new RigSpecError(`${path}.bodies must be an array`);
      }
      const bodies = raw.bodies.map((b, i) =>
        parsePrimitiveBody(b, `${path}.bodies[${i}]`, rootLink),
      );
      const links =
        raw.links !== undefined ? parseStringArray(raw.links, `${path}.links`) : undefined;
      let joints: JointSpec[] | undefined;
      if (raw.joints !== undefined) {
        if (!Array.isArray(raw.joints)) {
          throw new RigSpecError(`${path}.joints must be an array`);
        }
        joints = raw.joints.map((j, i) => parseJointSpec(j, `${path}.joints[${i}]`));
      }
      const mjcf_path =
        raw.mjcf_path !== undefined
          ? parseNonEmptyString(raw.mjcf_path, `${path}.mjcf_path`)
          : undefined;
      return {
        kind: 'primitives',
        bodies,
        ...(links !== undefined ? { links } : {}),
        ...(joints !== undefined ? { joints } : {}),
        ...(mjcf_path !== undefined ? { mjcf_path } : {}),
      };
    }
    default:
      throw new RigSpecError(`${path}.kind "${kind}" is not a valid base kind`);
  }
}

function parseFrames(raw: unknown, path: string): RigFrame[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new RigSpecError(`${path} must be an array`);
  }
  return raw.map((item, i) => {
    const p = `${path}[${i}]`;
    if (!isRecord(item)) {
      throw new RigSpecError(`${p} must be an object`);
    }
    return {
      name: parseNonEmptyString(item.name, `${p}.name`),
      parent: parseNonEmptyString(item.parent, `${p}.parent`),
      xyz: parseVec3(item.xyz, `${p}.xyz`, [0, 0, 0]),
      rpy_deg: parseVec3(item.rpy_deg, `${p}.rpy_deg`, [0, 0, 0]),
    };
  });
}

function parseContractPorts(raw: unknown, path: string): ContractPort[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new RigSpecError(`${path} must be an array`);
  }
  return raw.map((item, i) => {
    const p = `${path}[${i}]`;
    if (!isRecord(item)) {
      throw new RigSpecError(`${p} must be an object`);
    }
    const optional =
      item.optional !== undefined ? parseBoolean(item.optional, `${p}.optional`) : undefined;
    return {
      port: parseNonEmptyString(item.port, `${p}.port`),
      type: parseNonEmptyString(item.type, `${p}.type`),
      ...(optional !== undefined ? { optional } : {}),
    };
  });
}

function parseContract(raw: unknown, path: string): RigContract | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be an object or null`);
  }
  const ref =
    raw.ref !== undefined ? parseNonEmptyString(raw.ref, `${path}.ref`) : undefined;
  return {
    name: parseNonEmptyString(raw.name, `${path}.name`),
    ...(ref !== undefined ? { ref } : {}),
    inputs: parseContractPorts(raw.inputs, `${path}.inputs`),
    outputs: parseContractPorts(raw.outputs, `${path}.outputs`),
  };
}

function parseDriverSpec(raw: unknown, path: string): DriverSpec {
  if (typeof raw === 'string') {
    return parseNonEmptyString(raw, path);
  }
  if (isRecord(raw)) {
    const target = parseNonEmptyString(raw.target, `${path}.target`);
    let kwargs: Record<string, unknown> = {};
    if (raw.kwargs !== undefined) {
      if (!isRecord(raw.kwargs)) {
        throw new RigSpecError(`${path}.kwargs must be an object`);
      }
      kwargs = { ...raw.kwargs };
    }
    return { target, kwargs };
  }
  throw new RigSpecError(`${path} must be a non-empty string or { target, kwargs } object`);
}

function parseDrivers(raw: unknown, path: string): Record<string, DriverSpec> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be an object`);
  }
  const result: Record<string, DriverSpec> = {};
  for (const [key, val] of Object.entries(raw)) {
    result[key] = parseDriverSpec(val, `${path}.${key}`);
  }
  return result;
}

function parseRigBounds(raw: unknown, path: string): RigBoundsSpec | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be an object or null`);
  }
  return {
    length: parsePositiveNumber(raw.length, `${path}.length`),
    width: parsePositiveNumber(raw.width, `${path}.width`),
    height: parsePositiveNumber(raw.height, `${path}.height`),
    xyz: parseVec3(raw.xyz, `${path}.xyz`),
    rpy_deg: parseVec3(raw.rpy_deg, `${path}.rpy_deg`),
  };
}

const resolvedAssetToOriginalPath = new Map<string, string>();

/**
 * Records an original relative/portable path for a resolved runtime asset URL
 * so `prepareRigSpecForExport` can restore the portable path on `.rig.json` export.
 */
export function registerResolvedAssetOriginalPath(resolved: string, original: string): void {
  if (resolved && original && resolved !== original) {
    resolvedAssetToOriginalPath.set(resolved, original);
  }
}

function restorePortableUrdfSource(source: CatalogUrdfSource): CatalogUrdfSource {
  const cloned = cloneUrdfSource(source);
  const originalUrdfUrl = resolvedAssetToOriginalPath.get(cloned.urdf_url);
  if (originalUrdfUrl) {
    cloned.urdf_url = originalUrdfUrl;
  }
  return cloned;
}

function parseAssets(raw: unknown, path: string, baseUrl?: string): RigAssets | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be an object or null`);
  }
  const assets: RigAssets = {};
  if (raw.glb !== undefined && raw.glb !== null) {
    const glb = parseNonEmptyString(raw.glb, `${path}.glb`);
    const resolved = resolveAssetUrl(glb, baseUrl);
    assets.glb = resolved;
    if (resolved !== glb) {
      resolvedAssetToOriginalPath.set(resolved, glb);
    }
  }
  if (raw.coordinate_system !== undefined) {
    const coord = parseNonEmptyString(raw.coordinate_system, `${path}.coordinate_system`);
    if (!VALID_COORD_SYSTEMS.has(coord as AssetCoordinateSystem)) {
      throw new RigSpecError(
        `${path}.coordinate_system "${coord}" must be "gltf_y_up" or "ros_z_up"`,
      );
    }
    assets.coordinate_system = coord as AssetCoordinateSystem;
  }
  if (raw.source_hash !== undefined) {
    assets.source_hash = parseNonEmptyString(raw.source_hash, `${path}.source_hash`);
  }
  if (raw.link_nodes !== undefined) {
    assets.link_nodes = parseStringArray(raw.link_nodes, `${path}.link_nodes`);
  }
  if (raw.center !== undefined) {
    assets.center = parseVec3(raw.center, `${path}.center`);
  }
  if (raw.bounds !== undefined) {
    if (!isRecord(raw.bounds)) {
      throw new RigSpecError(`${path}.bounds must be an object`);
    }
    assets.bounds = {
      min: parseVec3(raw.bounds.min, `${path}.bounds.min`),
      max: parseVec3(raw.bounds.max, `${path}.bounds.max`),
    };
  }
  if (raw.urdf !== undefined) {
    const urdf = parseNonEmptyString(raw.urdf, `${path}.urdf`);
    const resolved = resolveAssetUrl(urdf, baseUrl);
    assets.urdf = resolved;
    if (resolved !== urdf) {
      resolvedAssetToOriginalPath.set(resolved, urdf);
    }
  }
  if (raw.urdf_meshes !== undefined) {
    const rawMeshes = parseStringRecord(raw.urdf_meshes, `${path}.urdf_meshes`);
    const resolvedMeshes: Record<string, string> = {};
    for (const [meshKey, meshVal] of Object.entries(rawMeshes)) {
      const resolved = resolveAssetUrl(meshVal, baseUrl);
      resolvedMeshes[meshKey] = resolved;
      if (resolved !== meshVal) {
        resolvedAssetToOriginalPath.set(resolved, meshVal);
      }
    }
    assets.urdf_meshes = resolvedMeshes;
  }
  if (raw.urdf_manifest !== undefined) {
    const manifest = parseNonEmptyString(raw.urdf_manifest, `${path}.urdf_manifest`);
    const resolved = resolveAssetUrl(manifest, baseUrl);
    assets.urdf_manifest = resolved;
    if (resolved !== manifest) {
      resolvedAssetToOriginalPath.set(resolved, manifest);
    }
  }
  if (raw.urdf_source !== undefined) {
    const src = parseUrdfSource(raw.urdf_source, `${path}.urdf_source`, baseUrl);
    if (src) {
      assets.urdf_source = src;
    }
  }
  return assets;
}

function parseUrdfSource(
  raw: unknown,
  path: string,
  baseUrl?: string,
): CatalogUrdfSource | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be an object`);
  }
  const rawUrdfUrl = parseNonEmptyString(raw.urdf_url, `${path}.urdf_url`);
  const resolvedUrdfUrl = resolveUrdfUrl(rawUrdfUrl, baseUrl);
  if (resolvedUrdfUrl !== rawUrdfUrl) {
    resolvedAssetToOriginalPath.set(resolvedUrdfUrl, rawUrdfUrl);
  }

  let extra_raw_bases: Record<string, string> | undefined;
  if (raw.extra_raw_bases !== undefined && raw.extra_raw_bases !== null) {
    const parsedExtra = parseStringRecord(raw.extra_raw_bases, `${path}.extra_raw_bases`);
    const cleanedExtra: Record<string, string> = {};
    for (const [pkgName, rawUrl] of Object.entries(parsedExtra)) {
      if (!pkgName.trim()) {
        throw new RigSpecError(`${path}.extra_raw_bases keys must be non-empty strings`);
      }
      cleanedExtra[pkgName] = parseNonEmptyString(rawUrl, `${path}.extra_raw_bases.${pkgName}`);
    }
    if (Object.keys(cleanedExtra).length > 0) {
      extra_raw_bases = cleanedExtra;
    }
  }

  return {
    host: parseNonEmptyString(raw.host, `${path}.host`),
    repo: parseNonEmptyString(raw.repo, `${path}.repo`),
    commit: parseNonEmptyString(raw.commit, `${path}.commit`),
    package_dir: typeof raw.package_dir === 'string' ? raw.package_dir : '',
    urdf_path: parseNonEmptyString(raw.urdf_path, `${path}.urdf_path`),
    raw_base_url: parseNonEmptyString(raw.raw_base_url, `${path}.raw_base_url`),
    urdf_url: resolvedUrdfUrl,
    ...(extra_raw_bases ? { extra_raw_bases } : {}),
  };
}

export function resolveAssetUrl(assetPath: string, baseUrl?: string): string {
  if (!baseUrl) return assetPath;
  if (/^(https?:|data:|blob:|urdf-mem:|in-memory:|\/)/i.test(assetPath)) {
    return assetPath;
  }
  try {
    const base = /^https?:/i.test(baseUrl)
      ? new URL(baseUrl)
      : new URL(baseUrl, typeof window !== 'undefined' ? window.location.href : 'http://localhost/');
    return new URL(assetPath, base).toString();
  } catch {
    return assetPath;
  }
}

function parseBuiltinMounts(raw: unknown, path: string): BuiltinMountSpec[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new RigSpecError(`${path} must be an array`);
  }
  return raw.map((item, i) => {
    const ip = `${path}[${i}]`;
    if (!isRecord(item)) {
      throw new RigSpecError(`${ip} must be an object`);
    }
    const name = parseNonEmptyString(item.name, `${ip}.name`);
    const parent = parseNonEmptyString(item.parent, `${ip}.parent`);
    const xyz = parseVec3(item.xyz, `${ip}.xyz`);
    const rpy_deg = parseVec3(item.rpy_deg, `${ip}.rpy_deg`);
    const child_name = parseNonEmptyString(item.child_name, `${ip}.child_name`);
    const child_ref =
      item.child_ref !== undefined && item.child_ref !== null
        ? parseNonEmptyString(item.child_ref, `${ip}.child_ref`)
        : undefined;
    let child_kwargs: Record<string, unknown> | undefined;
    if (item.child_kwargs !== undefined && item.child_kwargs !== null) {
      if (!isRecord(item.child_kwargs)) {
        throw new RigSpecError(`${ip}.child_kwargs must be an object`);
      }
      child_kwargs = structuredClone(item.child_kwargs);
    }
    return {
      name,
      parent,
      xyz,
      rpy_deg,
      child_name,
      ...(child_ref ? { child_ref } : {}),
      ...(child_kwargs ? { child_kwargs } : {}),
    };
  });
}

function parseMountHints(raw: unknown, path: string): MountHintSpec[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new RigSpecError(`${path} must be an array`);
  }
  return raw.map((item, i) => {
    const ip = `${path}[${i}]`;
    if (!isRecord(item)) {
      throw new RigSpecError(`${ip} must be an object`);
    }
    const parent = parseNonEmptyString(item.parent, `${ip}.parent`);
    const xyz = parseVec3(item.xyz, `${ip}.xyz`);
    const rpy_deg = parseVec3(item.rpy_deg, `${ip}.rpy_deg`);
    const mount_name =
      item.mount_name !== undefined && item.mount_name !== null
        ? parseNonEmptyString(item.mount_name, `${ip}.mount_name`)
        : undefined;
    const root_only =
      item.root_only !== undefined ? parseBoolean(item.root_only, `${ip}.root_only`) : undefined;
    return {
      parent,
      xyz,
      rpy_deg,
      ...(mount_name ? { mount_name } : {}),
      ...(root_only !== undefined ? { root_only } : {}),
    };
  });
}

function parseLegacyFiducialSpec(raw: unknown, path: string): FiducialSpec | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be an object or null`);
  }
  const family = parseNonEmptyString(raw.family, `${path}.family`);
  const tagId = parseFiniteNumber(raw.tag_id, `${path}.tag_id`);
  if (!Number.isInteger(tagId) || tagId < 0) {
    throw new RigSpecError(`${path}.tag_id must be a non-negative integer`);
  }
  const sizeM = parsePositiveNumber(raw.size_m, `${path}.size_m`);
  const thicknessM =
    raw.thickness_m !== undefined
      ? parsePositiveNumber(raw.thickness_m, `${path}.thickness_m`)
      : undefined;
  let quietZoneCells: number | undefined;
  if (raw.quiet_zone_cells !== undefined) {
    const qz = parseFiniteNumber(raw.quiet_zone_cells, `${path}.quiet_zone_cells`);
    if (!Number.isInteger(qz) || qz < 0) {
      throw new RigSpecError(`${path}.quiet_zone_cells must be a non-negative integer`);
    }
    quietZoneCells = qz;
  }
  return {
    family,
    tag_id: tagId,
    size_m: sizeM,
    ...(thicknessM !== undefined ? { thickness_m: thicknessM } : {}),
    ...(quietZoneCells !== undefined ? { quiet_zone_cells: quietZoneCells } : {}),
  };
}

export function validateRigSpec(raw: unknown, path = 'rig', baseUrl?: string): RigSpec {
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be a JSON object`);
  }
  if (raw.schema_version !== 'rig.spec.v1') {
    throw new RigSpecError(
      `${path}.schema_version must be "rig.spec.v1", got ${JSON.stringify(raw.schema_version)}`,
    );
  }

  const name = parseNonEmptyString(raw.name, `${path}.name`);
  const root_link = parseNonEmptyString(raw.root_link, `${path}.root_link`);
  const base = parseBase(raw.base, `${path}.base`, root_link);
  const frames = parseFrames(raw.frames, `${path}.frames`);

  let mounts: RigMount[] = [];
  if (raw.mounts !== undefined) {
    if (!Array.isArray(raw.mounts)) {
      throw new RigSpecError(`${path}.mounts must be an array`);
    }
    mounts = raw.mounts.map((m, i) => {
      const mp = `${path}.mounts[${i}]`;
      if (!isRecord(m)) {
        throw new RigSpecError(`${mp} must be an object`);
      }
      return {
        name: parseNonEmptyString(m.name, `${mp}.name`),
        parent: parseNonEmptyString(m.parent, `${mp}.parent`),
        xyz: parseVec3(m.xyz, `${mp}.xyz`, [0, 0, 0]),
        rpy_deg: parseVec3(m.rpy_deg, `${mp}.rpy_deg`, [0, 0, 0]),
        rig: validateRigSpec(m.rig, `${mp}.rig`, baseUrl),
      };
    });
  }

  const contract = parseContract(raw.contract, `${path}.contract`);
  const drivers = parseDrivers(raw.drivers, `${path}.drivers`);
  const links =
    raw.links !== undefined ? parseStringArray(raw.links, `${path}.links`) : undefined;

  let pose: Record<string, number> | undefined;
  if (raw.pose !== undefined) {
    if (!isRecord(raw.pose)) {
      throw new RigSpecError(`${path}.pose must be a map of joint names to numbers`);
    }
    pose = {};
    for (const [k, v] of Object.entries(raw.pose)) {
      pose[k] = parseFiniteNumber(v, `${path}.pose.${k}`);
    }
  }

  const bounds = parseRigBounds(raw.bounds, `${path}.bounds`);
  const parsedAssets = parseAssets(raw.assets, `${path}.assets`, baseUrl);
  const legacyFiducial = parseLegacyFiducialSpec(raw.fiducial, `${path}.fiducial`);
  if (base.kind === 'fiducial' && parsedAssets !== undefined) {
    throw new RigSpecError(
      `${path}.assets: fiducial rigs must stay strictly declarative and must not include baked viewer assets`,
    );
  }
  const normalizedBase: RigBase =
    base.kind === 'fiducial'
      ? base
      : legacyFiducial
        ? {
            kind: 'fiducial',
            family: legacyFiducial.family,
            tag_id: legacyFiducial.tag_id,
            size_m: legacyFiducial.size_m,
            ...(legacyFiducial.thickness_m !== undefined
              ? { thickness_m: legacyFiducial.thickness_m }
              : {}),
            ...(legacyFiducial.quiet_zone_cells !== undefined
              ? { quiet_zone_cells: legacyFiducial.quiet_zone_cells }
              : {}),
          }
        : base;
  const assets = normalizedBase.kind === 'fiducial' ? undefined : parsedAssets;
  const python_attr =
    raw.python_attr !== undefined && raw.python_attr !== null
      ? parseNonEmptyString(raw.python_attr, `${path}.python_attr`)
      : undefined;
  const urdf_source = parseUrdfSource(raw.urdf_source, `${path}.urdf_source`, baseUrl);
  const category =
    raw.category !== undefined && raw.category !== null
      ? parseNonEmptyString(raw.category, `${path}.category`)
      : normalizedBase.kind === 'fiducial'
        ? 'fiducial'
        : undefined;
  const default_name =
    raw.default_name !== undefined && raw.default_name !== null
      ? parseNonEmptyString(raw.default_name, `${path}.default_name`)
      : undefined;
  const accepts_name =
    raw.accepts_name !== undefined
      ? parseBoolean(raw.accepts_name, `${path}.accepts_name`)
      : undefined;
  const builtin_mounts = parseBuiltinMounts(raw.builtin_mounts, `${path}.builtin_mounts`);
  const default_mount_name =
    raw.default_mount_name !== undefined && raw.default_mount_name !== null
      ? parseNonEmptyString(raw.default_mount_name, `${path}.default_mount_name`)
      : undefined;
  const mount_hints = parseMountHints(raw.mount_hints, `${path}.mount_hints`);
  const python_preset =
    raw.python_preset !== undefined && raw.python_preset !== null
      ? parseNonEmptyString(raw.python_preset, `${path}.python_preset`)
      : undefined;
  const python_import =
    raw.python_import !== undefined && raw.python_import !== null
      ? parseNonEmptyString(raw.python_import, `${path}.python_import`)
      : undefined;

  return {
    schema_version: 'rig.spec.v1',
    name,
    root_link,
    base: normalizedBase,
    frames,
    mounts,
    ...(contract ? { contract } : {}),
    ...(drivers ? { drivers } : {}),
    ...(links ? { links } : {}),
    ...(pose ? { pose } : {}),
    ...(bounds ? { bounds } : {}),
    ...(assets ? { assets } : {}),
    ...(python_attr ? { python_attr } : {}),
    ...(urdf_source ? { urdf_source } : {}),
    ...(category ? { category } : {}),
    ...(default_name ? { default_name } : {}),
    ...(accepts_name !== undefined ? { accepts_name } : {}),
    ...(builtin_mounts && builtin_mounts.length > 0 ? { builtin_mounts } : {}),
    ...(default_mount_name ? { default_mount_name } : {}),
    ...(mount_hints && mount_hints.length > 0 ? { mount_hints } : {}),
    ...(python_preset ? { python_preset } : {}),
    ...(python_import ? { python_import } : {}),
  };
}

export function parseRigSpecJson(jsonText: string, baseUrl?: string): RigSpec {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new RigSpecError(
      `Invalid rig spec JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return validateRigSpec(parsed, 'rig', baseUrl);
}

export async function extractResponseErrorMessage(response: Response): Promise<string | null> {
  if (typeof response.text !== 'function') {
    return null;
  }
  try {
    const bodyText = (await response.text()).trim();
    if (!bodyText) return null;
    if (bodyText.startsWith('{')) {
      const parsed: unknown = JSON.parse(bodyText);
      if (isRecord(parsed)) {
        const msg = parsed.error ?? parsed.message ?? parsed.detail;
        if (typeof msg === 'string' && msg.trim().length > 0) {
          return msg.trim();
        }
      }
    }
  } catch {
    // Ignore unreadable or non-JSON error payloads and fall back to status code
  }
  return null;
}

export async function loadRigSpec(
  source: RigSpec | string,
  options?: { baseUrl?: string; fetchImpl?: typeof fetch },
): Promise<{ spec: RigSpec; sourceUrl?: string }> {
  if (typeof source !== 'string') {
    return {
      spec: validateRigSpec(source, 'rig', options?.baseUrl),
      sourceUrl: options?.baseUrl,
    };
  }

  const trimmed = source.trim();
  if (trimmed.startsWith('{')) {
    return {
      spec: parseRigSpecJson(trimmed, options?.baseUrl),
      sourceUrl: options?.baseUrl,
    };
  }

  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  if (!fetchFn) {
    throw new RigSpecError('fetch is not available to load rig spec URL');
  }
  const response = await fetchFn(trimmed);
  if (!response.ok) {
    const serverError = await extractResponseErrorMessage(response);
    if (serverError) {
      throw new RigSpecError(serverError);
    }
    throw new RigSpecError(`Failed to fetch rig spec "${trimmed}": HTTP ${response.status}`);
  }
  const raw: unknown = await response.json();
  const resolvedUrl = response.url || trimmed;
  return {
    spec: validateRigSpec(raw, 'rig', resolvedUrl),
    sourceUrl: resolvedUrl,
  };
}

/**
 * Extracts the import target string from either a string driver binding
 * ("module.path:ClassName") or a structured `{ target, kwargs }` binding.
 */
export function getDriverTarget(binding: DriverSpec | undefined | null): string | undefined {
  if (!binding) return undefined;
  if (typeof binding === 'string') {
    const trimmed = binding.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof binding === 'object' && typeof binding.target === 'string') {
    const trimmed = binding.target.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

/**
 * Extracts a compact class or symbol name from a driver binding like
 * "hardware.go2.mujoco:MujocoGo2WebRtc" or `{ target: "...", kwargs: {...} }` -> "MujocoGo2WebRtc".
 */
export function shortDriverName(binding: DriverSpec | undefined | null): string {
  const target = getDriverTarget(binding);
  if (!target) return 'unbound';
  const colonIdx = target.lastIndexOf(':');
  if (colonIdx !== -1 && colonIdx < target.length - 1) {
    return target.slice(colonIdx + 1);
  }
  const dotIdx = target.lastIndexOf('.');
  if (dotIdx !== -1 && dotIdx < target.length - 1) {
    return target.slice(dotIdx + 1);
  }
  return target;
}

/**
 * Extracts the module path from a driver binding like
 * "hardware.go2.mujoco:MujocoGo2WebRtc" or `{ target: "...", kwargs: {...} }` -> "hardware.go2.mujoco".
 */
export function formatDriverModule(binding: DriverSpec | undefined | null): string {
  const target = getDriverTarget(binding);
  if (!target) return 'no driver bound for world';
  const colonIdx = target.lastIndexOf(':');
  return colonIdx > 0 ? target.slice(0, colonIdx) : target;
}

/**
 * Formats kwargs of a structured `{ target, kwargs }` driver binding as a compact summary.
 */
export function formatDriverKwargs(binding: DriverSpec | undefined | null): string | undefined {
  if (!binding || typeof binding === 'string') return undefined;
  const entries = Object.entries(binding.kwargs ?? {});
  if (entries.length === 0) return undefined;
  return entries
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(', ');
}

/**
 * Computes the canonical ordered `links` list for a RigSpec (base links + custom frames +
 * scoped child mount links) so exported `.rig.json` stays strictly valid against `rig.spec.v1`.
 */
export function collectRigLinks(spec: RigSpec): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (name: string) => {
    if (name && !seen.has(name)) {
      seen.add(name);
      ordered.push(name);
    }
  };

  add(spec.root_link);
  if (spec.assets?.link_nodes) {
    for (const lnk of spec.assets.link_nodes) add(lnk);
  }
  if (spec.base.kind === 'primitives' && spec.base.links) {
    for (const lnk of spec.base.links) add(lnk);
  }
  if (spec.links) {
    const mountPrefixes = new Set(spec.mounts.map((m) => `${spec.name}.${m.name}.`));
    for (const lnk of spec.links) {
      if (lnk.startsWith(`${spec.name}.`) && lnk.split('.').length >= 3) {
        let matchesActiveMount = false;
        for (const pref of mountPrefixes) {
          if (lnk.startsWith(pref)) {
            matchesActiveMount = true;
            break;
          }
        }
        if (!matchesActiveMount && spec.assets?.link_nodes && !spec.assets.link_nodes.includes(lnk)) {
          continue;
        }
      }
      add(lnk);
    }
  }
  for (const frame of spec.frames) {
    add(frame.name);
  }
  for (const mount of spec.mounts) {
    const childLinks = collectRigLinks(mount.rig);
    for (const cl of childLinks) {
      add(`${spec.name}.${mount.name}.${cl}`);
    }
  }
  return ordered;
}

function cleanExportNum(v: number): number {
  const rounded = Math.round(v * 1e6) / 1e6;
  return Math.abs(rounded) < 1e-9 ? 0 : rounded;
}

function cleanExportVec3(v: Vec3): Vec3 {
  return [cleanExportNum(v[0]), cleanExportNum(v[1]), cleanExportNum(v[2])];
}

/**
 * Produces a clean, strictly schema-valid `rig.spec.v1` object ready for `.rig.json` export.
 * Restores original relative `assets.glb` paths where known and strips incomplete asset stubs.
 */
export function prepareRigSpecForExport(spec: RigSpec): RigSpec {
  const exportedBase: RigBase =
    spec.base.kind === 'fiducial'
      ? {
          kind: 'fiducial',
          family: spec.base.family,
          tag_id: Math.trunc(spec.base.tag_id),
          size_m: cleanExportNum(spec.base.size_m),
          ...(spec.base.thickness_m !== undefined
            ? { thickness_m: cleanExportNum(spec.base.thickness_m) }
            : {}),
          ...(spec.base.quiet_zone_cells !== undefined
            ? { quiet_zone_cells: Math.trunc(spec.base.quiet_zone_cells) }
            : {}),
        }
      : structuredClone(spec.base);

  const exported: RigSpec = {
    schema_version: 'rig.spec.v1',
    name: spec.name,
    root_link: spec.root_link,
    base: exportedBase,
    frames: spec.frames.map((f) => ({
      name: f.name,
      parent: f.parent,
      xyz: cleanExportVec3(f.xyz),
      rpy_deg: cleanExportVec3(f.rpy_deg),
    })),
    mounts: spec.mounts.map((m) => ({
      name: m.name,
      parent: m.parent,
      xyz: cleanExportVec3(m.xyz),
      rpy_deg: cleanExportVec3(m.rpy_deg),
      rig: prepareRigSpecForExport(m.rig),
    })),
    drivers: spec.drivers ? structuredClone(spec.drivers) : {},
    links: collectRigLinks(spec),
  };

  if (spec.contract !== undefined) {
    exported.contract = spec.contract ? structuredClone(spec.contract) : null;
  }
  if (spec.pose !== undefined) {
    exported.pose = { ...spec.pose };
  }
  if (spec.bounds !== undefined) {
    exported.bounds = spec.bounds ? structuredClone(spec.bounds) : null;
  }
  if (spec.assets && spec.base.kind !== 'fiducial') {
    const rawGlb =
      (spec.assets.glb ? resolvedAssetToOriginalPath.get(spec.assets.glb) : undefined) ??
      spec.assets.glb;
    const isEphemeralGlb = isEphemeralInMemoryGlbUri(rawGlb);
    const exportableGlb = rawGlb && !isEphemeralGlb ? rawGlb : undefined;
    const rawUrdf =
      (spec.assets.urdf ? resolvedAssetToOriginalPath.get(spec.assets.urdf) : undefined) ??
      spec.assets.urdf;
    const rawManifest =
      (spec.assets.urdf_manifest
        ? resolvedAssetToOriginalPath.get(spec.assets.urdf_manifest)
        : undefined) ?? spec.assets.urdf_manifest;
    let rawUrdfMeshes: Record<string, string> | undefined;
    if (spec.assets.urdf_meshes) {
      rawUrdfMeshes = {};
      for (const [k, v] of Object.entries(spec.assets.urdf_meshes)) {
        rawUrdfMeshes[k] = resolvedAssetToOriginalPath.get(v) ?? v;
      }
    }
    const hasCompleteGlb = Boolean(exportableGlb && spec.assets.center && spec.assets.bounds);
    const hasPortableUrdfMetadata = Boolean(
      spec.assets.urdf_source ||
        spec.urdf_source ||
        rawUrdf ||
        rawUrdfMeshes ||
        rawManifest ||
        (isEphemeralGlb && (spec.assets.center || spec.assets.bounds || spec.assets.link_nodes)),
    );

    if (hasCompleteGlb || hasPortableUrdfMetadata) {
      const nextAssets: RigAssets = {
        ...(exportableGlb ? { glb: exportableGlb } : {}),
        ...(spec.assets.coordinate_system
          ? { coordinate_system: spec.assets.coordinate_system }
          : {}),
        ...(spec.assets.source_hash ? { source_hash: spec.assets.source_hash } : {}),
        ...(spec.assets.link_nodes ? { link_nodes: [...spec.assets.link_nodes] } : {}),
        ...(spec.assets.center ? { center: [...spec.assets.center] as Vec3 } : {}),
        ...(spec.assets.bounds
          ? {
              bounds: {
                min: [...spec.assets.bounds.min] as Vec3,
                max: [...spec.assets.bounds.max] as Vec3,
              },
            }
          : {}),
        ...(rawUrdf ? { urdf: rawUrdf } : {}),
        ...(rawUrdfMeshes ? { urdf_meshes: rawUrdfMeshes } : {}),
        ...(rawManifest ? { urdf_manifest: rawManifest } : {}),
        ...(spec.assets.urdf_source
          ? { urdf_source: restorePortableUrdfSource(spec.assets.urdf_source) }
          : {}),
      };
      if (Object.keys(nextAssets).length > 0) {
        exported.assets = nextAssets;
      }
    }
  }
  if (spec.python_attr) {
    exported.python_attr = spec.python_attr;
  }
  if (spec.urdf_source) {
    exported.urdf_source = restorePortableUrdfSource(spec.urdf_source);
  }
  if (spec.category) {
    exported.category = spec.category;
  }
  if (spec.default_name) {
    exported.default_name = spec.default_name;
  }
  if (spec.accepts_name !== undefined) {
    exported.accepts_name = spec.accepts_name;
  }
  if (spec.builtin_mounts && spec.builtin_mounts.length > 0) {
    exported.builtin_mounts = spec.builtin_mounts.map((bm) => ({
      name: bm.name,
      parent: bm.parent,
      xyz: cleanExportVec3(bm.xyz),
      rpy_deg: cleanExportVec3(bm.rpy_deg),
      child_name: bm.child_name,
      ...(bm.child_ref ? { child_ref: bm.child_ref } : {}),
      ...(bm.child_kwargs ? { child_kwargs: structuredClone(bm.child_kwargs) } : {}),
    }));
  }
  if (spec.default_mount_name) {
    exported.default_mount_name = spec.default_mount_name;
  }
  if (spec.mount_hints && spec.mount_hints.length > 0) {
    exported.mount_hints = spec.mount_hints.map((mh) => ({
      parent: mh.parent,
      xyz: cleanExportVec3(mh.xyz),
      rpy_deg: cleanExportVec3(mh.rpy_deg),
      ...(mh.mount_name ? { mount_name: mh.mount_name } : {}),
      ...(mh.root_only ? { root_only: true } : {}),
    }));
  }
  if (spec.python_preset) {
    exported.python_preset = spec.python_preset;
  }
  if (spec.python_import) {
    exported.python_import = spec.python_import;
  }

  return exported;
}

export function serializeRigSpecJson(spec: RigSpec): string {
  return `${JSON.stringify(prepareRigSpecForExport(spec), null, 2)}\n`;
}
