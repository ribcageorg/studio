import type {
  ContractPort,
  PrimitiveBody,
  RigAssets,
  RigBase,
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

function parseNonEmptyString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RigSpecError(`${path} must be a non-empty string`);
  }
  return value;
}

function parsePrimitiveBody(raw: unknown, path: string): PrimitiveBody {
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be an object`);
  }
  const kind = parseNonEmptyString(raw.kind, `${path}.kind`);
  const xyz = parseVec3(raw.xyz, `${path}.xyz`, [0, 0, 0]);
  const rpy_deg = parseVec3(raw.rpy_deg, `${path}.rpy_deg`, [0, 0, 0]);
  const baseMeta = {
    ...(typeof raw.name === 'string' && raw.name.length > 0 ? { name: raw.name } : {}),
    ...(typeof raw.link === 'string' && raw.link.length > 0 ? { link: raw.link } : {}),
    xyz,
    rpy_deg,
  };

  switch (kind) {
    case 'box': {
      const size = parseVec3(raw.size, `${path}.size`);
      if (size[0] <= 0 || size[1] <= 0 || size[2] <= 0) {
        throw new RigSpecError(`${path}.size dimensions must all be > 0`);
      }
      return { ...baseMeta, kind: 'box', size };
    }
    case 'cylinder': {
      const radius = parsePositiveNumber(raw.radius, `${path}.radius`);
      const length = parsePositiveNumber(raw.length, `${path}.length`);
      return { ...baseMeta, kind: 'cylinder', radius, length };
    }
    case 'sphere': {
      const radius = parsePositiveNumber(raw.radius, `${path}.radius`);
      return { ...baseMeta, kind: 'sphere', radius };
    }
    case 'capsule': {
      const radius = parsePositiveNumber(raw.radius, `${path}.radius`);
      const length = parsePositiveNumber(raw.length, `${path}.length`);
      return { ...baseMeta, kind: 'capsule', radius, length };
    }
    default:
      throw new RigSpecError(`${path}.kind "${kind}" is not supported`);
  }
}

function parseBase(raw: unknown, path: string): RigBase {
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be an object`);
  }
  const kind = parseNonEmptyString(raw.kind, `${path}.kind`);
  switch (kind) {
    case 'preset': {
      const preset = parseNonEmptyString(raw.preset ?? raw.name ?? raw.id, `${path}.preset`);
      return { kind: 'preset', preset };
    }
    case 'catalog': {
      const id = parseNonEmptyString(raw.id ?? raw.catalog_id ?? raw.name, `${path}.id`);
      return { kind: 'catalog', id };
    }
    case 'urdf': {
      const urdfPath = parseNonEmptyString(raw.path, `${path}.path`);
      return { kind: 'urdf', path: urdfPath };
    }
    case 'primitives': {
      if (!Array.isArray(raw.bodies)) {
        throw new RigSpecError(`${path}.bodies must be an array`);
      }
      const bodies = raw.bodies.map((b, i) => parsePrimitiveBody(b, `${path}.bodies[${i}]`));
      return { kind: 'primitives', bodies };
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
    return {
      port: parseNonEmptyString(item.port, `${p}.port`),
      type: parseNonEmptyString(item.type, `${p}.type`),
    };
  });
}

function parseContract(raw: unknown, path: string): RigContract | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be an object`);
  }
  return {
    name: parseNonEmptyString(raw.name, `${path}.name`),
    inputs: parseContractPorts(raw.inputs, `${path}.inputs`),
    outputs: parseContractPorts(raw.outputs, `${path}.outputs`),
  };
}

function parseDrivers(raw: unknown, path: string): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be a string map`);
  }
  const result: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw)) {
    result[key] = parseNonEmptyString(val, `${path}.${key}`);
  }
  return result;
}

function parseAssets(raw: unknown, path: string, baseUrl?: string): RigAssets | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new RigSpecError(`${path} must be an object`);
  }
  const assets: RigAssets = {};
  if (raw.glb !== undefined) {
    const glb = parseNonEmptyString(raw.glb, `${path}.glb`);
    assets.glb = resolveAssetUrl(glb, baseUrl);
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
  return assets;
}

export function resolveAssetUrl(assetPath: string, baseUrl?: string): string {
  if (!baseUrl) return assetPath;
  if (/^(https?:|data:|blob:|\/)/i.test(assetPath)) {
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
  const base = parseBase(raw.base, `${path}.base`);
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

  let links: string[] | undefined;
  if (raw.links !== undefined) {
    if (!Array.isArray(raw.links)) {
      throw new RigSpecError(`${path}.links must be an array of strings`);
    }
    links = raw.links.map((item, i) => parseNonEmptyString(item, `${path}.links[${i}]`));
  }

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

  const assets = parseAssets(raw.assets, `${path}.assets`, baseUrl);

  return {
    schema_version: 'rig.spec.v1',
    name,
    root_link,
    base,
    frames,
    mounts,
    ...(contract ? { contract } : {}),
    ...(drivers ? { drivers } : {}),
    ...(links ? { links } : {}),
    ...(pose ? { pose } : {}),
    ...(assets ? { assets } : {}),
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
 * Extracts a compact class or symbol name from a Python import path like
 * "hardware.go2.mujoco:MujocoGo2WebRtc" -> "MujocoGo2WebRtc".
 */
export function shortDriverName(driverPath: string | undefined): string {
  if (!driverPath) return 'unbound';
  const colonIdx = driverPath.lastIndexOf(':');
  if (colonIdx !== -1 && colonIdx < driverPath.length - 1) {
    return driverPath.slice(colonIdx + 1);
  }
  const dotIdx = driverPath.lastIndexOf('.');
  if (dotIdx !== -1 && dotIdx < driverPath.length - 1) {
    return driverPath.slice(dotIdx + 1);
  }
  return driverPath;
}
