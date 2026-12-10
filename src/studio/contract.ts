import { formatDriverKwargs, getDriverTarget, shortDriverName } from '../spec/loader';
import type { DriverSpec, RigSpec, WorldKey } from '../spec/types';

export interface ComposedPortEntry {
  rigId: string;
  rigName: string;
  mountPath: string[];
  isRoot: boolean;
  topic: string;
  port: string;
  type: string;
  optional: boolean;
  direction: 'in' | 'out';
}

export interface ComposedRigContractEntry {
  rigId: string;
  rigName: string;
  mountName?: string;
  mountPath: string[];
  parentFrame?: string;
  isRoot: boolean;
  contractName?: string;
  contractRef?: string;
  inputs: ComposedPortEntry[];
  outputs: ComposedPortEntry[];
  drivers: Record<string, DriverSpec>;
}

export interface ComposedDriverEntry {
  rigId: string;
  rigName: string;
  mountName?: string;
  mountPath: string[];
  isRoot: boolean;
  driver?: DriverSpec;
  className: string;
  target?: string;
  modulePath: string;
  kwargsSummary?: string;
}

export interface ComposedRigSummary {
  rigs: ComposedRigContractEntry[];
  allInputs: ComposedPortEntry[];
  allOutputs: ComposedPortEntry[];
  worlds: WorldKey[];
  driversForWorld: (world: WorldKey) => ComposedDriverEntry[];
}

const DEFAULT_WORLDS: WorldKey[] = ['mujoco', 'real', 'replay'];

function formatModulePath(driver: DriverSpec | undefined): string {
  const target = getDriverTarget(driver);
  if (!target) return 'unbound';
  const idx = target.lastIndexOf(':');
  return idx > 0 ? target.slice(0, idx) : target;
}

/**
 * Aggregates live typed SinkPort inputs, Stream outputs, and per-world Driver bindings
 * across a root RigSpec and all mounted sub-rigs.
 */
export function aggregateComposedContract(root: RigSpec): ComposedRigSummary {
  const rigs: ComposedRigContractEntry[] = [];
  const allInputs: ComposedPortEntry[] = [];
  const allOutputs: ComposedPortEntry[] = [];
  const worldSet = new Set<WorldKey>(DEFAULT_WORLDS);

  const visit = (
    spec: RigSpec,
    mountPath: string[],
    parentFrame?: string,
  ) => {
    const isRoot = mountPath.length === 0;
    const mountName = isRoot ? undefined : mountPath[mountPath.length - 1];
    const rigId = isRoot ? `root:${spec.name}` : `mount:${mountPath.join('/')}:${spec.name}`;
    const topicPrefix = isRoot ? '' : `${mountPath.join('.')}.`;

    const inputs: ComposedPortEntry[] = (spec.contract?.inputs ?? []).map((p) => ({
      rigId,
      rigName: spec.name,
      mountPath: [...mountPath],
      isRoot,
      topic: `${topicPrefix}${p.port}`,
      port: p.port,
      type: p.type,
      optional: Boolean(p.optional),
      direction: 'in',
    }));

    const outputs: ComposedPortEntry[] = (spec.contract?.outputs ?? []).map((p) => ({
      rigId,
      rigName: spec.name,
      mountPath: [...mountPath],
      isRoot,
      topic: `${topicPrefix}${p.port}`,
      port: p.port,
      type: p.type,
      optional: Boolean(p.optional),
      direction: 'out',
    }));

    const drivers = spec.drivers ?? {};
    for (const worldKey of Object.keys(drivers)) {
      worldSet.add(worldKey);
    }

    rigs.push({
      rigId,
      rigName: spec.name,
      mountName,
      mountPath: [...mountPath],
      parentFrame,
      isRoot,
      contractName: spec.contract?.name,
      contractRef: spec.contract?.ref,
      inputs,
      outputs,
      drivers,
    });

    allInputs.push(...inputs);
    allOutputs.push(...outputs);

    for (const mount of spec.mounts) {
      visit(mount.rig, [...mountPath, mount.name], mount.parent);
    }
  };

  visit(root, []);

  const worlds = Array.from(worldSet);

  const driversForWorld = (world: WorldKey): ComposedDriverEntry[] =>
    rigs.map((r) => {
      const driver = r.drivers[world];
      return {
        rigId: r.rigId,
        rigName: r.rigName,
        mountName: r.mountName,
        mountPath: r.mountPath,
        isRoot: r.isRoot,
        driver,
        className: shortDriverName(driver),
        target: getDriverTarget(driver),
        modulePath: formatModulePath(driver),
        kwargsSummary: formatDriverKwargs(driver),
      };
    });

  return {
    rigs,
    allInputs,
    allOutputs,
    worlds,
    driversForWorld,
  };
}
