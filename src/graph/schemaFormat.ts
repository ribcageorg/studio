import type {
  FrameIdSpec,
  InputPolicySpec,
  NodeKindSpec,
  NodeRuntimeSpec,
  SchemaAstSpec,
  SchemaTypeDef,
} from './types';

export function formatFrameId(frame: FrameIdSpec | string | null | undefined): string | undefined {
  if (!frame) return undefined;
  if (typeof frame === 'string') {
    const trimmed = frame.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  const name = typeof frame.name === 'string' ? frame.name.trim() : '';
  if (!name) return undefined;
  const scope = Array.isArray(frame.scope)
    ? frame.scope.map((s) => String(s).trim()).filter(Boolean)
    : [];
  return scope.length > 0 ? `${scope.join('.')}.${name}` : name;
}

export function formatDurationNs(ns: number | null | undefined): string {
  if (ns === null || ns === undefined || !Number.isFinite(ns)) return '';
  const abs = Math.abs(ns);
  const fmt = (value: number, unit: string): string => {
    const rounded = Math.round(value * 100) / 100;
    return `${Number.isInteger(rounded) ? rounded : rounded}${unit}`;
  };
  if (abs === 0) return '0ns';
  if (abs >= 1_000_000_000) return fmt(ns / 1_000_000_000, 's');
  if (abs >= 1_000_000) return fmt(ns / 1_000_000, 'ms');
  if (abs >= 1_000) return fmt(ns / 1_000, 'us');
  return `${Math.round(ns)}ns`;
}

function stripRibcagePrefix(name: string): string {
  const trimmed = name.trim();
  if (trimmed.startsWith('ribcage.')) {
    return trimmed.slice('ribcage.'.length);
  }
  return trimmed;
}

export function formatTypeDef(ty: SchemaTypeDef | null | undefined): string {
  if (!ty || typeof ty !== 'object') return 'unknown';
  switch (ty.kind) {
    case 'primitive':
      return ty.primitive || 'any';
    case 'fixed_size_list':
      return `${formatTypeDef(ty.elem)}[${ty.len}]`;
    case 'large_list':
      return `list<${formatTypeDef(ty.elem)}>`;
    case 'struct':
      if (ty.name && ty.name.trim().length > 0) {
        return stripRibcagePrefix(ty.name);
      }
      if (Array.isArray(ty.fields) && ty.fields.length > 0) {
        const names = ty.fields.slice(0, 3).map((f) => f.name);
        return `{${names.join(', ')}${ty.fields.length > 3 ? ', ...' : ''}}`;
      }
      return 'struct';
    case 'enum':
      if (Array.isArray(ty.variants) && ty.variants.length > 0) {
        const preview = ty.variants.slice(0, 3).join('|');
        return `enum(${preview}${ty.variants.length > 3 ? '|...' : ''})`;
      }
      return 'enum';
    case 'extension':
      return stripRibcagePrefix(ty.name || formatTypeDef(ty.storage));
    default:
      return 'unknown';
  }
}

export interface FormattedSchemaField {
  name: string;
  typeText: string;
  nullable: boolean;
}

/**
 * Formats a canonical `SchemaAst` into a concise human-readable label.
 *
 * Examples:
 * - `ribcage.Image` -> `Image` (or `Image[RGB, 640x480]` when parameterized in name/metadata)
 * - `ribcage.PointCloud` -> `PointCloud`
 * - `ribcage.Twist` -> `Twist`
 * - `ribcage.Odometry` -> `Odometry`
 * - `ribcage.Value[f64]` -> `f64`
 * - `ribcage.Tuple` with 2 fields -> `(Pose, Twist)`
 */
export function formatSchemaShort(
  schema: SchemaAstSpec | null | undefined,
  paramsHint?: Record<string, unknown>,
): string {
  if (!schema || typeof schema !== 'object') return 'Any';
  const rawName = typeof schema.name === 'string' ? schema.name.trim() : '';
  const fields = Array.isArray(schema.fields) ? schema.fields : [];

  if (!rawName) {
    if (fields.length === 1 && fields[0]?.name === 'value') {
      return formatTypeDef(fields[0].ty);
    }
    return fields.length > 0 ? `Struct(${fields.length})` : 'Unit';
  }

  const shortName = stripRibcagePrefix(rawName);

  // Unwrap single-field scalar envelopes like `ribcage.Value[f64]` or `ribcage.Value[str]`
  if (shortName.startsWith('Value[') && shortName.endsWith(']')) {
    if (fields.length === 1 && fields[0]?.name === 'value') {
      return formatTypeDef(fields[0].ty);
    }
    return shortName.slice('Value['.length, -1);
  }

  if (shortName === 'Tuple' && fields.length > 0) {
    return `(${fields.map((f) => formatTypeDef(f.ty)).join(', ')})`;
  }

  // Enrich Image with encoding / resolution hint if present in port/source params
  if ((shortName === 'Image' || shortName === 'EncodedImage') && paramsHint) {
    const enc =
      typeof paramsHint.encoding === 'string'
        ? paramsHint.encoding.toUpperCase()
        : typeof paramsHint.format === 'string'
          ? paramsHint.format.toUpperCase()
          : typeof paramsHint.codec === 'string'
            ? paramsHint.codec.toUpperCase()
            : undefined;
    const width = typeof paramsHint.width === 'number' ? paramsHint.width : undefined;
    const height = typeof paramsHint.height === 'number' ? paramsHint.height : undefined;
    const parts: string[] = [];
    if (enc) parts.push(enc);
    if (width && height) parts.push(`${width}x${height}`);
    if (parts.length > 0) {
      return `${shortName}[${parts.join(', ')}]`;
    }
  }

  return shortName;
}

export function formatSchemaFields(schema: SchemaAstSpec | null | undefined): FormattedSchemaField[] {
  if (!schema || !Array.isArray(schema.fields)) return [];
  return schema.fields.map((f) => ({
    name: f.name,
    typeText: formatTypeDef(f.ty),
    nullable: Boolean(f.nullable),
  }));
}

export function formatPolicyLabel(
  policy: InputPolicySpec | null | undefined,
  allowNone = false,
): string {
  if (!policy || typeof policy !== 'object') {
    return allowNone ? 'optional' : 'stream';
  }
  let base: string;
  switch (policy.kind) {
    case 'trigger':
      base = 'trigger';
      break;
    case 'latest':
      base =
        policy.max_age_ns != null && Number.isFinite(policy.max_age_ns)
          ? `latest (${formatDurationNs(policy.max_age_ns)})`
          : 'latest';
      break;
    case 'nearest':
      base =
        policy.tolerance_ns != null && Number.isFinite(policy.tolerance_ns)
          ? `nearest (±${formatDurationNs(policy.tolerance_ns)})`
          : 'nearest';
      break;
    case 'interpolate':
      base = policy.op?.kind ? `interp (${policy.op.kind})` : 'interp';
      break;
    case 'since_last':
      base =
        policy.max_window_ns != null && Number.isFinite(policy.max_window_ns)
          ? `since_last (${formatDurationNs(policy.max_window_ns)})`
          : 'since_last';
      break;
    case 'window':
      base = `window (${formatDurationNs(policy.duration_ns)})`;
      break;
    case 'latest_before':
      base = 'latest_before';
      break;
    case 'history':
      base = `history (${formatDurationNs(policy.retention_ns)})`;
      break;
    default:
      base = 'sampled';
      break;
  }
  return allowNone ? `${base} | None` : base;
}

export function formatPolicyCompact(
  policy: InputPolicySpec | null | undefined,
  allowNone = false,
): string {
  if (!policy || typeof policy !== 'object') return allowNone ? 'opt' : '';
  let base: string;
  switch (policy.kind) {
    case 'trigger':
      base = '';
      break;
    case 'latest':
      base = 'latest';
      break;
    case 'nearest':
      base = 'nearest';
      break;
    case 'interpolate':
      base = 'interp';
      break;
    case 'since_last':
      base = 'since_last';
      break;
    case 'window':
      base = `win ${formatDurationNs(policy.duration_ns)}`;
      break;
    case 'latest_before':
      base = 'feedback';
      break;
    case 'history':
      base = 'history';
      break;
    default:
      base = 'sampled';
  }
  if (!base) return allowNone ? 'opt' : '';
  return allowNone ? `${base}?` : base;
}

export function formatRuntimeDetail(runtime: NodeRuntimeSpec | null | undefined): string {
  if (!runtime || typeof runtime !== 'object') return 'unknown';
  switch (runtime.kind) {
    case 'builtin':
      return 'builtin (Rust runtime)';
    case 'rust':
      return `${runtime.crate_name}::${runtime.type_id}`;
    case 'python':
      return `${runtime.module}.${runtime.qualname}`;
    default:
      return 'unknown';
  }
}

export function formatNodeKindLabel(kind: NodeKindSpec | null | undefined): string | undefined {
  if (!kind || typeof kind !== 'object') return undefined;
  switch (kind.kind) {
    case 'node':
      return undefined;
    case 'rate':
      return `rate ${kind.hz} Hz`;
    case 'filter':
      return 'filter';
    case 'map':
      return 'map';
    case 'sync':
      return `sync ±${formatDurationNs(kind.tolerance_ns)}`;
    case 'merge':
      return 'merge';
    default:
      return undefined;
  }
}
