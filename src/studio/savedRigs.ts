import type { RigSpec } from '../spec/types';
import {
  computeRigSpecFingerprint,
  prepareRigSpecForPersistence,
  rehydratePersistedRigSpec,
  validatePersistedRigSpec,
  type PersistenceStorageOptions,
  type RehydratePersistedRigResult,
} from './buildPersistence';
import type { CatalogSpecLoader, LoadedCatalog } from './catalog';

export const SAVED_RIGS_STORAGE_KEY = 'ribcage.studio.savedRigs.v1';
export const SAVED_RIGS_STORAGE_VERSION = 1 as const;

export interface SavedRigRecord {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  spec: RigSpec;
}

export interface SavedRigsStoreV1 {
  version: typeof SAVED_RIGS_STORAGE_VERSION;
  rigs: SavedRigRecord[];
}

export type SavedRigErrorCode =
  | 'storage_unavailable'
  | 'quota_exceeded'
  | 'invalid_name'
  | 'not_found'
  | 'corrupt_store'
  | 'unknown';

export type SavedRigResult<T> =
  | { ok: true; value: T; skippedCorruptCount?: number }
  | { ok: false; code: SavedRigErrorCode; message: string };

export interface SavedRigStorageOptions extends PersistenceStorageOptions {
  baseUrl?: string;
}

export interface SavedRigSummary {
  linkCount: number;
  mountCount: number;
  frameCount: number;
  byteSize: number;
}

function getDefaultStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function resolveStorage(options?: SavedRigStorageOptions): Storage | null {
  if (options && 'storage' in options) {
    return options.storage ?? null;
  }
  return getDefaultStorage();
}

export function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { name?: unknown; code?: unknown; message?: unknown };
  if (
    rec.name === 'QuotaExceededError' ||
    rec.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    rec.code === 22 ||
    rec.code === 1014
  ) {
    return true;
  }
  if (typeof rec.message === 'string' && /quota/i.test(rec.message)) {
    return true;
  }
  return false;
}

function generateSavedRigId(now: number, existingIds: ReadonlySet<string>): string {
  let candidate = '';
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const rand =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().slice(0, 8)
        : Math.random().toString(36).slice(2, 10);
    candidate = `rig_${now.toString(36)}_${rand}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }
  let suffix = 1;
  while (existingIds.has(`rig_${now.toString(36)}_${suffix}`)) {
    suffix += 1;
  }
  return `rig_${now.toString(36)}_${suffix}`;
}

function sanitizeRigName(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function sortSavedRigs(rigs: SavedRigRecord[]): SavedRigRecord[] {
  return [...rigs].sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return a.name.localeCompare(b.name);
  });
}

function readRawStore(options?: SavedRigStorageOptions): SavedRigResult<SavedRigRecord[]> {
  const storage = resolveStorage(options);
  if (!storage) {
    return {
      ok: false,
      code: 'storage_unavailable',
      message: 'Browser localStorage is unavailable in this environment.',
    };
  }
  const key = options?.storageKey ?? SAVED_RIGS_STORAGE_KEY;
  let rawText: string | null;
  try {
    rawText = storage.getItem(key);
  } catch (err) {
    return {
      ok: false,
      code: 'storage_unavailable',
      message:
        err instanceof Error ? err.message : 'Unable to read saved rigs from browser storage.',
    };
  }
  if (rawText === null || rawText.trim().length === 0) {
    return { ok: true, value: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      code: 'corrupt_store',
      message: `Saved rigs storage is corrupt: ${err instanceof Error ? err.message : 'Invalid JSON'}`,
    };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      code: 'corrupt_store',
      message: 'Saved rigs storage payload must be a JSON object.',
    };
  }

  const doc = parsed as Record<string, unknown>;
  if (doc.version !== SAVED_RIGS_STORAGE_VERSION || !Array.isArray(doc.rigs)) {
    return {
      ok: false,
      code: 'corrupt_store',
      message: `Unsupported saved rigs store version: ${String(doc.version)}`,
    };
  }

  const valid: SavedRigRecord[] = [];
  const seenIds = new Set<string>();
  let skippedCorruptCount = 0;

  for (const item of doc.rigs) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      skippedCorruptCount += 1;
      continue;
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const name = typeof rec.name === 'string' ? sanitizeRigName(rec.name) : '';
    if (!id || !name || seenIds.has(id)) {
      skippedCorruptCount += 1;
      continue;
    }
    const createdAt =
      typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0;
    const updatedAt =
      typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)
        ? rec.updatedAt
        : createdAt;
    try {
      const validatedSpec = validatePersistedRigSpec(rec.spec, options?.baseUrl);
      seenIds.add(id);
      valid.push({
        id,
        name,
        createdAt,
        updatedAt,
        spec: validatedSpec,
      });
    } catch {
      skippedCorruptCount += 1;
    }
  }

  return {
    ok: true,
    value: sortSavedRigs(valid),
    ...(skippedCorruptCount > 0 ? { skippedCorruptCount } : {}),
  };
}

function writeRawStore(
  rigs: SavedRigRecord[],
  options?: SavedRigStorageOptions,
): SavedRigResult<SavedRigRecord[]> {
  const storage = resolveStorage(options);
  if (!storage) {
    return {
      ok: false,
      code: 'storage_unavailable',
      message: 'Browser localStorage is unavailable in this environment.',
    };
  }
  const key = options?.storageKey ?? SAVED_RIGS_STORAGE_KEY;
  const serializedRigs: SavedRigRecord[] = rigs.map((r) => ({
    id: r.id,
    name: r.name,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    spec: prepareRigSpecForPersistence(r.spec, options?.baseUrl),
  }));
  const payload: SavedRigsStoreV1 = {
    version: SAVED_RIGS_STORAGE_VERSION,
    rigs: serializedRigs,
  };
  try {
    storage.setItem(key, JSON.stringify(payload));
  } catch (err) {
    if (isQuotaExceededError(err)) {
      return {
        ok: false,
        code: 'quota_exceeded',
        message:
          'Browser storage quota exceeded. Delete unused saved rigs or free browser storage and try again.',
      };
    }
    return {
      ok: false,
      code: 'unknown',
      message:
        err instanceof Error ? err.message : 'Failed to write saved rigs to browser storage.',
    };
  }

  // Re-validate against baseUrl so returned records have resolved asset URLs matching callers' expectations
  const hydrated = serializedRigs.map((r) => ({
    ...r,
    spec: validatePersistedRigSpec(r.spec, options?.baseUrl),
  }));
  return { ok: true, value: sortSavedRigs(hydrated) };
}

export function listSavedRigs(options?: SavedRigStorageOptions): SavedRigResult<SavedRigRecord[]> {
  return readRawStore(options);
}

export function getSavedRig(
  id: string,
  options?: SavedRigStorageOptions,
): SavedRigResult<SavedRigRecord> {
  const listRes = readRawStore(options);
  if (!listRes.ok) return listRes;
  const found = listRes.value.find((r) => r.id === id);
  if (!found) {
    return { ok: false, code: 'not_found', message: `Saved rig "${id}" was not found.` };
  }
  return { ok: true, value: found };
}

export function createSavedRig(
  params: { name: string; spec: RigSpec; now?: number; id?: string },
  options?: SavedRigStorageOptions,
): SavedRigResult<SavedRigRecord> {
  const cleanName = sanitizeRigName(params.name);
  if (!cleanName) {
    return { ok: false, code: 'invalid_name', message: 'Please enter a rig name.' };
  }

  const readRes = readRawStore(options);
  if (!readRes.ok && readRes.code !== 'corrupt_store') {
    return readRes;
  }
  const existing = readRes.ok ? readRes.value : [];
  const now = params.now ?? Date.now();
  const existingIds = new Set(existing.map((r) => r.id));
  const id =
    params.id && params.id.trim().length > 0 && !existingIds.has(params.id.trim())
      ? params.id.trim()
      : generateSavedRigId(now, existingIds);

  const newRecord: SavedRigRecord = {
    id,
    name: cleanName,
    createdAt: now,
    updatedAt: now,
    spec: structuredClone(params.spec),
  };

  const writeRes = writeRawStore([newRecord, ...existing], options);
  if (!writeRes.ok) return writeRes;
  const stored = writeRes.value.find((r) => r.id === id) ?? newRecord;
  return { ok: true, value: stored };
}

export function updateSavedRig(
  id: string,
  params: { spec: RigSpec; name?: string; now?: number },
  options?: SavedRigStorageOptions,
): SavedRigResult<SavedRigRecord> {
  const readRes = readRawStore(options);
  if (!readRes.ok) return readRes;

  const idx = readRes.value.findIndex((r) => r.id === id);
  if (idx === -1) {
    return { ok: false, code: 'not_found', message: `Saved rig "${id}" was not found.` };
  }

  const existing = readRes.value[idx]!;
  const cleanName = params.name !== undefined ? sanitizeRigName(params.name) : existing.name;
  if (!cleanName) {
    return { ok: false, code: 'invalid_name', message: 'Please enter a rig name.' };
  }

  const now = params.now ?? Date.now();
  const updated: SavedRigRecord = {
    ...existing,
    name: cleanName,
    updatedAt: now,
    spec: structuredClone(params.spec),
  };

  const nextList = readRes.value.map((r, i) => (i === idx ? updated : r));
  const writeRes = writeRawStore(nextList, options);
  if (!writeRes.ok) return writeRes;
  const stored = writeRes.value.find((r) => r.id === id) ?? updated;
  return { ok: true, value: stored };
}

export function renameSavedRig(
  id: string,
  newName: string,
  options?: SavedRigStorageOptions & { now?: number },
): SavedRigResult<SavedRigRecord> {
  const cleanName = sanitizeRigName(newName);
  if (!cleanName) {
    return { ok: false, code: 'invalid_name', message: 'Rig name cannot be empty.' };
  }

  const readRes = readRawStore(options);
  if (!readRes.ok) return readRes;

  const idx = readRes.value.findIndex((r) => r.id === id);
  if (idx === -1) {
    return { ok: false, code: 'not_found', message: `Saved rig "${id}" was not found.` };
  }

  const existing = readRes.value[idx]!;
  const updated: SavedRigRecord = {
    ...existing,
    name: cleanName,
    updatedAt: options?.now ?? Date.now(),
  };

  const nextList = readRes.value.map((r, i) => (i === idx ? updated : r));
  const writeRes = writeRawStore(nextList, options);
  if (!writeRes.ok) return writeRes;
  const stored = writeRes.value.find((r) => r.id === id) ?? updated;
  return { ok: true, value: stored };
}

export function duplicateSavedRig(
  id: string,
  options?: SavedRigStorageOptions & { name?: string; now?: number },
): SavedRigResult<SavedRigRecord> {
  const readRes = readRawStore(options);
  if (!readRes.ok) return readRes;

  const source = readRes.value.find((r) => r.id === id);
  if (!source) {
    return { ok: false, code: 'not_found', message: `Saved rig "${id}" was not found.` };
  }

  const existingNames = readRes.value.map((r) => r.name);
  const targetName = options?.name
    ? sanitizeRigName(options.name)
    : deduplicateCopyName(source.name, existingNames);
  if (!targetName) {
    return { ok: false, code: 'invalid_name', message: 'Rig name cannot be empty.' };
  }

  const now = options?.now ?? Date.now();
  const existingIds = new Set(readRes.value.map((r) => r.id));
  const newId = generateSavedRigId(now, existingIds);

  const clone: SavedRigRecord = {
    id: newId,
    name: targetName,
    createdAt: now,
    updatedAt: now,
    spec: structuredClone(source.spec),
  };

  const writeRes = writeRawStore([clone, ...readRes.value], options);
  if (!writeRes.ok) return writeRes;
  const stored = writeRes.value.find((r) => r.id === newId) ?? clone;
  return { ok: true, value: stored };
}

export function deleteSavedRig(
  id: string,
  options?: SavedRigStorageOptions,
): SavedRigResult<{ deletedId: string; remaining: SavedRigRecord[] }> {
  const readRes = readRawStore(options);
  if (!readRes.ok) return readRes;

  const exists = readRes.value.some((r) => r.id === id);
  if (!exists) {
    return { ok: false, code: 'not_found', message: `Saved rig "${id}" was not found.` };
  }

  const remaining = readRes.value.filter((r) => r.id !== id);
  const writeRes = writeRawStore(remaining, options);
  if (!writeRes.ok) return writeRes;
  return {
    ok: true,
    value: {
      deletedId: id,
      remaining: writeRes.value,
    },
  };
}

/**
 * Re-hydrates a saved rig record against the active `LoadedCatalog` and `CatalogSpecLoader`.
 * Always deep-clones `record.spec` before rehydration so loading as base OR attaching onto
 * another rig (including attaching a saved rig onto itself) never aliases shared references.
 */
export async function rehydrateSavedRig(
  record: SavedRigRecord,
  options: {
    catalog: LoadedCatalog | null;
    catalogLoader?: CatalogSpecLoader;
    fetchImpl?: typeof fetch;
    onProgress?: (rigName: string, loaded: number, total: number, label: string) => void;
  },
): Promise<RehydratePersistedRigResult> {
  const baseUrl = options.catalog?.baseUrl;
  const cloned = validatePersistedRigSpec(structuredClone(record.spec), baseUrl);
  return rehydratePersistedRigSpec(cloned, options);
}

export function computeSavedRigFingerprint(record: SavedRigRecord, baseUrl?: string): string {
  return computeRigSpecFingerprint(record.spec, baseUrl);
}

function countSpecStats(spec: RigSpec): { links: number; mounts: number; frames: number } {
  let links = spec.links?.length ?? (spec.root_link ? 1 : 0);
  let mounts = spec.mounts.length;
  let frames = spec.frames.length;
  for (const m of spec.mounts) {
    const child = countSpecStats(m.rig);
    links += child.links;
    mounts += child.mounts;
    frames += child.frames;
  }
  return { links, mounts, frames };
}

export function computeSavedRigSummary(spec: RigSpec, baseUrl?: string): SavedRigSummary {
  const stats = countSpecStats(spec);
  const prepared = prepareRigSpecForPersistence(spec, baseUrl);
  const byteSize = JSON.stringify(prepared).length;
  return {
    linkCount: stats.links,
    mountCount: stats.mounts,
    frameCount: stats.frames,
    byteSize,
  };
}

function humanizeIdentifier(raw: string): string {
  return raw
    .replace(/[_-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function deduplicateCopyName(baseName: string, existingNames: readonly string[]): string {
  const lowerSet = new Set(existingNames.map((n) => n.toLowerCase()));
  const stripped = baseName.replace(/\s*\(Copy(?:\s+\d+)?\)$/i, '').trim() || baseName;
  const first = `${stripped} (Copy)`;
  if (!lowerSet.has(first.toLowerCase())) return first;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${stripped} (Copy ${i})`;
    if (!lowerSet.has(candidate.toLowerCase())) return candidate;
  }
  return `${stripped} (Copy ${Date.now()})`;
}

export function suggestSaveAsName(params: {
  activeSavedRigName?: string | null;
  spec?: RigSpec | null;
  existingNames?: readonly string[];
}): string {
  const existingNames = params.existingNames ?? [];
  if (params.activeSavedRigName && params.activeSavedRigName.trim().length > 0) {
    return deduplicateCopyName(params.activeSavedRigName.trim(), existingNames);
  }
  if (!params.spec) {
    return 'Custom Rig';
  }
  const baseLabel = humanizeIdentifier(params.spec.name) || 'Custom Rig';
  const mountLabels = params.spec.mounts.slice(0, 2).map((m) => humanizeIdentifier(m.name));
  const rawSuggested =
    mountLabels.length > 0 ? `${baseLabel} + ${mountLabels.join(' + ')}` : baseLabel;

  const lowerSet = new Set(existingNames.map((n) => n.toLowerCase()));
  if (!lowerSet.has(rawSuggested.toLowerCase())) {
    return rawSuggested;
  }
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${rawSuggested} (${i})`;
    if (!lowerSet.has(candidate.toLowerCase())) return candidate;
  }
  return rawSuggested;
}

export function formatSavedRigTimestamp(timestampMs: number, now = Date.now()): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return 'Saved';
  const diffSec = Math.max(0, Math.floor((now - timestampMs) / 1000));
  if (diffSec < 45) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  try {
    const d = new Date(timestampMs);
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  } catch {
    return 'Saved';
  }
}
