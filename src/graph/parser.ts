import {
  formatFrameId,
  formatNodeKindLabel,
  formatPolicyLabel,
  formatRuntimeDetail,
  formatSchemaShort,
} from './schemaFormat';
import type {
  ActivationGateSpec,
  ContractSpec,
  GraphEdge,
  GraphGroup,
  GraphPort,
  GraphPortFrames,
  GraphRenderNode,
  GraphRuntimeBadge,
  GraphSpecV1,
  InputBindingSpec,
  InputPolicySpec,
  NodeKindSpec,
  NodeRuntimeSpec,
  NodeSpec,
  ParsedGraph,
  PortSpec,
  SelectorSpec,
  SinkSpec,
  SourceSpec,
  StreamMuxSpec,
  StreamRefSpec,
} from './types';

export class GraphSpecParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GraphSpecParseError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalStreamName(ref: StreamRefSpec): string {
  return `${ref.producer_id}.${ref.port}`;
}

function splitCanonicalStream(canonical: string): StreamRefSpec {
  const idx = canonical.lastIndexOf('.');
  if (idx <= 0 || idx === canonical.length - 1) {
    return { producer_id: canonical, port: 'out' };
  }
  return {
    producer_id: canonical.slice(0, idx),
    port: canonical.slice(idx + 1),
  };
}

function extractFrames(port: PortSpec | undefined): GraphPortFrames | undefined {
  if (!port) return undefined;
  const defaultFrame = formatFrameId(port.default_frame);
  const parentFrame = formatFrameId(port.parent_frame);
  const childFrame = formatFrameId(port.child_frame);
  if (!defaultFrame && !parentFrame && !childFrame) return undefined;
  const frames: GraphPortFrames = {};
  if (defaultFrame) frames.defaultFrame = defaultFrame;
  if (parentFrame) frames.parentFrame = parentFrame;
  if (childFrame) frames.childFrame = childFrame;
  return frames;
}

function badgeForRuntime(runtime: NodeRuntimeSpec | undefined, kind?: NodeKindSpec): GraphRuntimeBadge {
  if (kind && kind.kind !== 'node') return 'Op';
  if (!runtime || runtime.kind === 'builtin') return 'Op';
  if (runtime.kind === 'rust') return 'Rust';
  return 'Py';
}

function formatMatchValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (value === null || value === undefined) return 'null';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatGateCondition(controlStream: string, matchValue: unknown): string {
  const shortControl = controlStream.includes('.')
    ? controlStream.split('.').slice(-2).join('.')
    : controlStream;
  if (matchValue === true) return shortControl;
  return `${shortControl} == ${formatMatchValue(matchValue)}`;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexStr = `^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`;
  return new RegExp(regexStr);
}

function selectorMatchesStream(
  selector: SelectorSpec,
  canonicalStream: string,
  producerId: string,
  tags: ReadonlySet<string>,
): boolean {
  switch (selector.kind) {
    case 'exact':
      return canonicalStream === selector.value || producerId === selector.value;
    case 'glob': {
      const re = globToRegExp(selector.value);
      return re.test(canonicalStream) || re.test(producerId);
    }
    case 'tag':
      return tags.has(selector.value);
    default:
      return false;
  }
}

interface ResolvedStreamEntry {
  canonicalStream: string;
  originalProducerId: string;
  renderNodeId: string;
  portName: string;
  port: GraphPort;
  tags: Set<string>;
}

function validateRawGraphSpec(raw: unknown): GraphSpecV1 {
  if (!isPlainObject(raw)) {
    throw new GraphSpecParseError('GraphSpec IR must be a JSON object.');
  }

  const version = raw.version;
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    throw new GraphSpecParseError('GraphSpec IR is missing a valid integer "version" field.');
  }
  if (version !== 1) {
    throw new GraphSpecParseError(
      `Unsupported GraphSpec IR version ${version} (supported version: 1).`,
    );
  }

  const name = raw.name;
  if (name !== undefined && typeof name !== 'string') {
    throw new GraphSpecParseError('GraphSpec IR "name" must be a string.');
  }

  for (const field of ['sources', 'nodes', 'sinks'] as const) {
    if (raw[field] !== undefined && !isPlainObject(raw[field])) {
      throw new GraphSpecParseError(`GraphSpec IR "${field}" must be an object map.`);
    }
  }

  if (raw.contracts !== undefined && !isPlainObject(raw.contracts)) {
    throw new GraphSpecParseError('GraphSpec IR "contracts" must be an object map.');
  }

  if (raw.gates !== undefined && !Array.isArray(raw.gates)) {
    throw new GraphSpecParseError('GraphSpec IR "gates" must be an array.');
  }

  if (raw.muxes !== undefined && !Array.isArray(raw.muxes)) {
    throw new GraphSpecParseError('GraphSpec IR "muxes" must be an array.');
  }

  return {
    version: 1,
    name: typeof name === 'string' && name.trim().length > 0 ? name.trim() : 'graph',
    sources: (raw.sources as Record<string, SourceSpec>) ?? {},
    nodes: (raw.nodes as Record<string, NodeSpec>) ?? {},
    sinks: (raw.sinks as Record<string, SinkSpec>) ?? {},
    contracts: (raw.contracts as Record<string, ContractSpec>) ?? {},
    record_policy: isPlainObject(raw.record_policy) ? raw.record_policy : undefined,
    placement: isPlainObject(raw.placement) ? raw.placement : undefined,
    tf: isPlainObject(raw.tf) ? (raw.tf as GraphSpecV1['tf']) : undefined,
    viz_rates: isPlainObject(raw.viz_rates)
      ? (raw.viz_rates as GraphSpecV1['viz_rates'])
      : undefined,
    gates: Array.isArray(raw.gates) ? (raw.gates as ActivationGateSpec[]) : [],
    muxes: Array.isArray(raw.muxes) ? (raw.muxes as StreamMuxSpec[]) : [],
    metadata: isPlainObject(raw.metadata)
      ? Object.fromEntries(
          Object.entries(raw.metadata).map(([k, v]) => [k, typeof v === 'string' ? v : String(v)]),
        )
      : {},
  };
}

function buildOutputPort(
  nodeId: string,
  portName: string,
  canonical: string,
  portSpec: PortSpec | undefined,
  paramsHint?: Record<string, unknown>,
  optional = false,
): GraphPort {
  const tags = Array.isArray(portSpec?.tags) ? [...portSpec.tags].sort() : [];
  return {
    id: `${nodeId}::out::${portName}`,
    nodeId,
    name: portName,
    direction: 'out',
    canonicalStream: canonical,
    schema: portSpec?.schema,
    schemaLabel: formatSchemaShort(portSpec?.schema, paramsHint),
    schemaHash: portSpec?.schema_hash,
    frames: extractFrames(portSpec),
    tags,
    optional,
  };
}

function sourceSubtitle(src: SourceSpec): string | undefined {
  const params = isPlainObject(src.params) ? src.params : undefined;
  if (params) {
    const hz = params.__ribcage_clock_hz;
    if (typeof hz === 'number' && Number.isFinite(hz) && hz > 0) {
      return `clock ${hz} Hz`;
    }
    if (params.__ribcage_const === true) {
      return 'const';
    }
  }
  if (src.optional) return 'optional source';
  return undefined;
}

function cleanParams(params: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!isPlainObject(params)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (k.startsWith('__ribcage_')) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Parses and validates a canonical `GraphSpec` v1 JSON string or object into a
 * normalized `ParsedGraph` ready for layered-DAG layout and interactive SVG rendering.
 */
export function parseGraphSpecJson(input: string | unknown): ParsedGraph {
  let raw: unknown = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.length === 0) {
      throw new GraphSpecParseError('GraphSpec IR JSON is empty.');
    }
    try {
      raw = JSON.parse(trimmed);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new GraphSpecParseError(`Invalid GraphSpec JSON: ${detail}`);
    }
  }

  const spec = validateRawGraphSpec(raw);

  const renderNodes: GraphRenderNode[] = [];
  const nodesById: Record<string, GraphRenderNode> = {};
  const streamLookup = new Map<string, ResolvedStreamEntry>();
  const claimedSourceIds = new Set<string>();

  const registerNode = (node: GraphRenderNode): void => {
    renderNodes.push(node);
    nodesById[node.id] = node;
  };

  const registerStream = (entry: ResolvedStreamEntry): void => {
    streamLookup.set(entry.canonicalStream, entry);
  };

  // 1. Group contract-owned sources into crisp Contract cards
  const contractIds = Object.keys(spec.contracts ?? {}).sort();
  let groupedContractCount = 0;

  for (const cid of contractIds) {
    const contract = spec.contracts![cid];
    if (!contract || !isPlainObject(contract)) continue;
    const streams = isPlainObject(contract.streams) ? contract.streams : {};
    const contractStreamEntries = Object.entries(streams).sort(([a], [b]) => a.localeCompare(b));

    const ownedSourceIds = new Set<string>();
    for (const [, ref] of contractStreamEntries) {
      if (!ref || typeof ref.producer_id !== 'string') continue;
      if (
        ref.producer_id in spec.sources &&
        !(ref.producer_id in spec.nodes) &&
        !claimedSourceIds.has(ref.producer_id)
      ) {
        ownedSourceIds.add(ref.producer_id);
      }
    }

    if (ownedSourceIds.size === 0) continue;

    groupedContractCount += 1;
    for (const sid of ownedSourceIds) claimedSourceIds.add(sid);

    const contractNodeId = cid in spec.nodes ? `contract:${cid}` : cid;
    const memberSourceIds = [...ownedSourceIds].sort();
    const mergedTags = new Set<string>();
    const mergedParams: Record<string, unknown> = {};
    let firstRuntime: NodeRuntimeSpec | undefined;
    let allOptional = true;

    for (const sid of memberSourceIds) {
      const src = spec.sources[sid];
      if (!src) continue;
      if (!firstRuntime) firstRuntime = src.runtime;
      if (!src.optional) allOptional = false;
      for (const t of src.tags ?? []) mergedTags.add(t);
      const cp = cleanParams(src.params);
      if (Object.keys(cp).length > 0) {
        if (memberSourceIds.length === 1) {
          Object.assign(mergedParams, cp);
        } else {
          mergedParams[sid] = cp;
        }
      }
    }

    const outputs: GraphPort[] = [];
    const mappedCanonicals = new Set<string>();

    for (const [portAlias, ref] of contractStreamEntries) {
      if (!ref || !ownedSourceIds.has(ref.producer_id)) continue;
      const src = spec.sources[ref.producer_id];
      const portSpec = src?.outputs?.[ref.port];
      const canonical = canonicalStreamName(ref);
      const port = buildOutputPort(
        contractNodeId,
        portAlias,
        canonical,
        portSpec,
        isPlainObject(src?.params) ? src.params : undefined,
        Boolean(src?.optional),
      );
      outputs.push(port);
      mappedCanonicals.add(canonical);
      const tags = new Set<string>([...mergedTags, ...port.tags]);
      registerStream({
        canonicalStream: canonical,
        originalProducerId: ref.producer_id,
        renderNodeId: contractNodeId,
        portName: portAlias,
        port,
        tags,
      });
    }

    // Also expose any extra outputs on those owned sources not explicitly listed in contract.streams
    for (const sid of memberSourceIds) {
      const src = spec.sources[sid];
      if (!src || !isPlainObject(src.outputs)) continue;
      for (const pname of Object.keys(src.outputs).sort()) {
        const canonical = `${sid}.${pname}`;
        if (mappedCanonicals.has(canonical)) continue;
        const portAlias = memberSourceIds.length === 1 ? pname : `${sid.replace(`${cid}.`, '')}.${pname}`;
        const portSpec = src.outputs[pname];
        const port = buildOutputPort(
          contractNodeId,
          portAlias,
          canonical,
          portSpec,
          isPlainObject(src.params) ? src.params : undefined,
          Boolean(src.optional),
        );
        outputs.push(port);
        mappedCanonicals.add(canonical);
        const tags = new Set<string>([...mergedTags, ...port.tags]);
        registerStream({
          canonicalStream: canonical,
          originalProducerId: sid,
          renderNodeId: contractNodeId,
          portName: portAlias,
          port,
          tags,
        });
      }
    }

    registerNode({
      id: contractNodeId,
      displayName: cid,
      subtitle: contract.contract_name || 'Contract',
      role: 'contract',
      badge: 'Contract',
      runtime: firstRuntime,
      runtimeDetail: firstRuntime ? formatRuntimeDetail(firstRuntime) : undefined,
      tags: [...mergedTags].sort(),
      params: mergedParams,
      stateful: false,
      checkpoint: false,
      optional: allOptional,
      observational: false,
      contractId: cid,
      contractName: contract.contract_name,
      memberSourceIds,
      inputs: [],
      outputs,
      gateIds: [],
    });
  }

  // 2. Standalone sources
  const standaloneSourceIds = Object.keys(spec.sources)
    .filter((sid) => !claimedSourceIds.has(sid))
    .sort();

  for (const sid of standaloneSourceIds) {
    const src = spec.sources[sid];
    if (!src || !isPlainObject(src)) continue;
    const nodeTags = Array.isArray(src.tags) ? [...src.tags].sort() : [];
    const outputs: GraphPort[] = [];
    const outputEntries = isPlainObject(src.outputs) ? Object.keys(src.outputs).sort() : [];
    for (const pname of outputEntries) {
      const portSpec = src.outputs[pname];
      const canonical = `${sid}.${pname}`;
      const port = buildOutputPort(
        sid,
        pname,
        canonical,
        portSpec,
        isPlainObject(src.params) ? src.params : undefined,
        Boolean(src.optional),
      );
      outputs.push(port);
      registerStream({
        canonicalStream: canonical,
        originalProducerId: sid,
        renderNodeId: sid,
        portName: pname,
        port,
        tags: new Set<string>([...nodeTags, ...port.tags]),
      });
    }

    registerNode({
      id: sid,
      displayName: sid,
      subtitle: sourceSubtitle(src),
      role: 'source',
      badge: badgeForRuntime(src.runtime),
      runtime: src.runtime,
      runtimeDetail: formatRuntimeDetail(src.runtime),
      tags: nodeTags,
      params: cleanParams(src.params),
      stateful: false,
      checkpoint: false,
      optional: Boolean(src.optional),
      observational: false,
      inputs: [],
      outputs,
      gateIds: [],
    });
  }

  // 3. Processing nodes
  const nodeIds = Object.keys(spec.nodes).sort();
  for (const nid of nodeIds) {
    const node = spec.nodes[nid];
    if (!node || !isPlainObject(node)) continue;
    const nodeTags = Array.isArray(node.tags) ? [...node.tags].sort() : [];
    const outputs: GraphPort[] = [];
    const outputKeys = isPlainObject(node.outputs) ? Object.keys(node.outputs).sort() : [];
    for (const pname of outputKeys) {
      const portSpec = node.outputs[pname];
      const canonical = `${nid}.${pname}`;
      const port = buildOutputPort(nid, pname, canonical, portSpec);
      outputs.push(port);
      registerStream({
        canonicalStream: canonical,
        originalProducerId: nid,
        renderNodeId: nid,
        portName: pname,
        port,
        tags: new Set<string>([...nodeTags, ...port.tags]),
      });
    }

    const kindLabel = formatNodeKindLabel(node.kind);
    const tfDep = node.tf && Array.isArray(node.tf.streams) && node.tf.streams.length > 0
      ? {
          streams: node.tf.streams.filter((s) => s && s.producer_id !== nid),
          waitBudgetNs: node.tf.wait_budget_ns,
          maxStalenessNs: node.tf.max_staleness_ns ?? undefined,
        }
      : undefined;

    registerNode({
      id: nid,
      displayName: nid,
      subtitle: kindLabel,
      role: 'node',
      badge: badgeForRuntime(node.runtime, node.kind),
      runtime: node.runtime,
      runtimeDetail: formatRuntimeDetail(node.runtime),
      nodeKind: node.kind,
      kindLabel,
      tags: nodeTags,
      params: cleanParams(node.params),
      stateful: Boolean(node.stateful),
      checkpoint: node.checkpoint !== false,
      optional: false,
      observational: false,
      vizHz: typeof node.viz_hz === 'number' && Number.isFinite(node.viz_hz) ? node.viz_hz : undefined,
      codeHash: typeof node.code_hash === 'string' ? node.code_hash : undefined,
      tfDependency: tfDep && tfDep.streams.length > 0 ? tfDep : undefined,
      inputs: [],
      outputs,
      gateIds: [],
    });
  }

  // 4. Stream Muxes (register outputs before wiring downstream inputs)
  const muxSpecs = [...(spec.muxes ?? [])].sort((a, b) => a.id.localeCompare(b.id));
  const muxNodeIdMap = new Map<string, string>();
  for (const mux of muxSpecs) {
    if (!mux || !mux.id || !mux.output_stream) continue;
    const muxNodeId = mux.id in nodesById ? `mux:${mux.id}` : mux.id;
    muxNodeIdMap.set(mux.id, muxNodeId);
    const outRef = splitCanonicalStream(mux.output_stream);
    const muxTags = Array.isArray(mux.tags) ? [...mux.tags].sort() : [];

    // Resolve output port spec (explicit output_port, or fall back to first branch's port spec)
    let portSpec: PortSpec | undefined = mux.output_port ?? undefined;
    if (!portSpec && Array.isArray(mux.branches) && mux.branches.length > 0) {
      const firstBranch = streamLookup.get(mux.branches[0]!.source_stream);
      if (firstBranch?.port.schema) {
        portSpec = {
          name: outRef.port,
          schema: firstBranch.port.schema,
          schema_hash: firstBranch.port.schemaHash,
          tags: firstBranch.port.tags,
        };
      }
    }

    const outPort = buildOutputPort(muxNodeId, outRef.port, mux.output_stream, portSpec);
    registerStream({
      canonicalStream: mux.output_stream,
      originalProducerId: outRef.producer_id,
      renderNodeId: muxNodeId,
      portName: outRef.port,
      port: outPort,
      tags: new Set<string>([...muxTags, ...outPort.tags]),
    });

    registerNode({
      id: muxNodeId,
      displayName: mux.id,
      subtitle: 'mux',
      role: 'mux',
      badge: 'Op',
      runtime: { kind: 'builtin' },
      runtimeDetail: 'builtin (stream mux)',
      tags: muxTags,
      params: {
        reset_on_unmount: mux.reset_on_unmount !== false,
        output_stream: mux.output_stream,
      },
      stateful: false,
      checkpoint: false,
      optional: false,
      observational: false,
      inputs: [],
      outputs: [outPort],
      gateIds: [],
    });
  }

  // Helper to resolve or lazily fabricate an unresolved external source node
  const ensureStreamEntry = (ref: StreamRefSpec, allowNone = false): ResolvedStreamEntry => {
    const canonical = canonicalStreamName(ref);
    const existing = streamLookup.get(canonical);
    if (existing) return existing;

    // Fallback: if producer_id itself is a node/source with single output or matching port
    const placeholderId =
      ref.producer_id in nodesById ? `ext:${ref.producer_id}` : ref.producer_id;
    let placeholder = nodesById[placeholderId];
    if (!placeholder) {
      placeholder = {
        id: placeholderId,
        displayName: ref.producer_id,
        subtitle: allowNone ? 'optional ext' : 'external',
        role: 'unresolved',
        badge: 'Contract',
        tags: [],
        params: {},
        stateful: false,
        checkpoint: false,
        optional: allowNone,
        observational: false,
        inputs: [],
        outputs: [],
        gateIds: [],
      };
      registerNode(placeholder);
    }

    let outPort = placeholder.outputs.find((p) => p.name === ref.port);
    if (!outPort) {
      outPort = {
        id: `${placeholderId}::out::${ref.port}`,
        nodeId: placeholderId,
        name: ref.port,
        direction: 'out',
        canonicalStream: canonical,
        schemaLabel: 'Any',
        tags: [],
        optional: allowNone,
      };
      placeholder.outputs.push(outPort);
    }

    const entry: ResolvedStreamEntry = {
      canonicalStream: canonical,
      originalProducerId: ref.producer_id,
      renderNodeId: placeholderId,
      portName: ref.port,
      port: outPort,
      tags: new Set<string>(),
    };
    registerStream(entry);
    return entry;
  };

  // 5. Wire processing node inputs + TF dependencies
  const edges: GraphEdge[] = [];
  let edgeSeq = 0;

  for (const nid of nodeIds) {
    const rawNode = spec.nodes[nid];
    const renderNode = nodesById[nid];
    if (!rawNode || !renderNode) continue;

    const inputNames = isPlainObject(rawNode.inputs) ? Object.keys(rawNode.inputs).sort() : [];
    for (const inName of inputNames) {
      const binding: InputBindingSpec | undefined = rawNode.inputs[inName];
      if (!binding || !binding.stream) continue;
      const allowNone = Boolean(binding.allow_none);
      const policy: InputPolicySpec = binding.policy ?? { kind: 'trigger' };
      const resolved = ensureStreamEntry(binding.stream, allowNone);
      const policyLabel = formatPolicyLabel(policy, allowNone);
      const isTrigger = policy.kind === 'trigger' && !allowNone;
      const isFeedback = policy.kind === 'latest_before';

      const inPort: GraphPort = {
        id: `${nid}::in::${inName}`,
        nodeId: nid,
        name: inName,
        direction: 'in',
        canonicalStream: resolved.canonicalStream,
        schema: resolved.port.schema,
        schemaLabel: resolved.port.schemaLabel,
        schemaHash: resolved.port.schemaHash,
        frames: resolved.port.frames,
        tags: [...resolved.port.tags],
        policy,
        policyLabel,
        allowNone,
        optional: allowNone || resolved.port.optional,
      };
      renderNode.inputs.push(inPort);

      edgeSeq += 1;
      edges.push({
        id: `e:${edgeSeq}:${resolved.renderNodeId}.${resolved.portName}->${nid}.${inName}`,
        kind: isTrigger ? 'trigger' : 'sampled',
        sourceNodeId: resolved.renderNodeId,
        sourcePortName: resolved.portName,
        targetNodeId: nid,
        targetPortName: inName,
        streamName: resolved.canonicalStream,
        policy,
        policyLabel,
        allowNone,
        optional: allowNone || Boolean(resolved.port.optional),
        schema: resolved.port.schema,
        schemaLabel: resolved.port.schemaLabel,
        frames: resolved.port.frames,
        isFeedback,
      });
    }

    // TF dependencies
    if (renderNode.tfDependency) {
      const seenTfSources = new Set<string>();
      for (const ref of renderNode.tfDependency.streams) {
        const resolved = ensureStreamEntry(ref, true);
        if (resolved.renderNodeId === nid) continue;
        const dedupeKey = `${resolved.renderNodeId}::${resolved.portName}`;
        if (seenTfSources.has(dedupeKey)) continue;
        seenTfSources.add(dedupeKey);

        edgeSeq += 1;
        edges.push({
          id: `tf:${edgeSeq}:${resolved.renderNodeId}.${resolved.portName}->${nid}`,
          kind: 'tf',
          sourceNodeId: resolved.renderNodeId,
          sourcePortName: resolved.portName,
          targetNodeId: nid,
          targetPortName: '__tf__',
          streamName: resolved.canonicalStream,
          policyLabel: 'TF',
          allowNone: false,
          optional: false,
          schema: resolved.port.schema,
          schemaLabel: resolved.port.schemaLabel,
          frames: resolved.port.frames,
          tfMeta: {
            waitBudgetNs: renderNode.tfDependency.waitBudgetNs,
            maxStalenessNs: renderNode.tfDependency.maxStalenessNs,
          },
          isFeedback: false,
        });
      }
    }
  }

  // 6. Wire Stream Mux branches
  const gateById = new Map<string, ActivationGateSpec>();
  for (const g of spec.gates ?? []) {
    if (g && g.id) gateById.set(g.id, g);
  }

  for (const mux of muxSpecs) {
    const muxNodeId = muxNodeIdMap.get(mux.id);
    if (!muxNodeId) continue;
    const muxNode = nodesById[muxNodeId];
    if (!muxNode) continue;

    for (let i = 0; i < (mux.branches ?? []).length; i += 1) {
      const branch = mux.branches[i]!;
      const ref = splitCanonicalStream(branch.source_stream);
      const resolved = ensureStreamEntry(ref, false);
      const gate = gateById.get(branch.gate_id);
      const inName = gate ? String(gate.match_value ?? branch.gate_id) : `branch_${i}`;
      const portName = muxNode.inputs.some((p) => p.name === inName) ? `${inName}_${i}` : inName;
      const condLabel = gate
        ? formatGateCondition(gate.control_stream, gate.match_value)
        : branch.gate_id;

      muxNode.inputs.push({
        id: `${muxNodeId}::in::${portName}`,
        nodeId: muxNodeId,
        name: portName,
        direction: 'in',
        canonicalStream: resolved.canonicalStream,
        schema: resolved.port.schema,
        schemaLabel: resolved.port.schemaLabel,
        schemaHash: resolved.port.schemaHash,
        frames: resolved.port.frames,
        tags: [...resolved.port.tags],
        policyLabel: `mux (${condLabel})`,
      });

      edgeSeq += 1;
      edges.push({
        id: `mux:${edgeSeq}:${resolved.renderNodeId}.${resolved.portName}->${muxNodeId}.${portName}`,
        kind: 'mux',
        sourceNodeId: resolved.renderNodeId,
        sourcePortName: resolved.portName,
        targetNodeId: muxNodeId,
        targetPortName: portName,
        streamName: resolved.canonicalStream,
        policyLabel: `mux (${condLabel})`,
        allowNone: false,
        optional: false,
        schema: resolved.port.schema,
        schemaLabel: resolved.port.schemaLabel,
        frames: resolved.port.frames,
        gateId: branch.gate_id,
        isFeedback: false,
      });
    }
  }

  // 7. Sinks & selector resolution
  const sinkIds = Object.keys(spec.sinks).sort();
  const allStreams = [...streamLookup.values()].sort((a, b) =>
    a.canonicalStream.localeCompare(b.canonicalStream),
  );

  for (const sid of sinkIds) {
    const sink: SinkSpec | undefined = spec.sinks[sid];
    if (!sink || !isPlainObject(sink)) continue;
    const sinkNodeId = sid in nodesById ? `sink:${sid}` : sid;
    const sinkTags = Array.isArray(sink.tags) ? [...sink.tags].sort() : [];
    const selectors = Array.isArray(sink.selectors) ? sink.selectors : [];

    const matchedStreams: ResolvedStreamEntry[] = [];
    const seenMatched = new Set<string>();

    for (const sel of selectors) {
      if (!sel || typeof sel.value !== 'string') continue;
      let anyMatched = false;
      for (const entry of allStreams) {
        if (
          selectorMatchesStream(sel, entry.canonicalStream, entry.originalProducerId, entry.tags)
        ) {
          anyMatched = true;
          if (!seenMatched.has(entry.canonicalStream)) {
            seenMatched.add(entry.canonicalStream);
            matchedStreams.push(entry);
          }
        }
      }
      // If an exact selector refers to an undeclared stream, wire via unresolved placeholder only if exact stream
      if (!anyMatched && sel.kind === 'exact' && sel.value.includes('.')) {
        const ref = splitCanonicalStream(sel.value);
        const entry = ensureStreamEntry(ref, true);
        if (!seenMatched.has(entry.canonicalStream)) {
          seenMatched.add(entry.canonicalStream);
          matchedStreams.push(entry);
        }
      }
    }

    const inputs: GraphPort[] = [];
    const usedPortNames = new Set<string>();

    for (const entry of matchedStreams) {
      let portName = entry.portName;
      if (usedPortNames.has(portName)) {
        portName = entry.canonicalStream;
      }
      usedPortNames.add(portName);

      inputs.push({
        id: `${sinkNodeId}::in::${portName}`,
        nodeId: sinkNodeId,
        name: portName,
        direction: 'in',
        canonicalStream: entry.canonicalStream,
        schema: entry.port.schema,
        schemaLabel: entry.port.schemaLabel,
        schemaHash: entry.port.schemaHash,
        frames: entry.port.frames,
        tags: [...entry.port.tags],
        policyLabel: sink.observational ? 'observe' : 'sink',
      });

      edgeSeq += 1;
      edges.push({
        id: `sink:${edgeSeq}:${entry.renderNodeId}.${entry.portName}->${sinkNodeId}.${portName}`,
        kind: 'sink',
        sourceNodeId: entry.renderNodeId,
        sourcePortName: entry.portName,
        targetNodeId: sinkNodeId,
        targetPortName: portName,
        streamName: entry.canonicalStream,
        policyLabel: sink.observational ? 'observe' : 'sink',
        allowNone: false,
        optional: Boolean(sink.observational),
        schema: entry.port.schema,
        schemaLabel: entry.port.schemaLabel,
        frames: entry.port.frames,
        isFeedback: false,
      });
    }

    registerNode({
      id: sinkNodeId,
      displayName: sid,
      subtitle: sink.observational ? 'observational' : 'sink',
      role: 'sink',
      badge: 'Sink',
      runtime: sink.runtime,
      runtimeDetail: formatRuntimeDetail(sink.runtime),
      tags: sinkTags,
      params: cleanParams(sink.params),
      stateful: false,
      checkpoint: false,
      optional: Boolean(sink.observational),
      observational: Boolean(sink.observational),
      inputs,
      outputs: [],
      gateIds: [],
    });
  }

  // 8. Activation gates & mux groups
  const groups: GraphGroup[] = [];
  for (const gate of spec.gates ?? []) {
    if (!gate || !gate.id) continue;
    const memberNodeIds: string[] = [];
    for (const mid of gate.member_nodes ?? []) {
      if (mid in nodesById) {
        memberNodeIds.push(mid);
        const memberNode = nodesById[mid]!;
        if (!memberNode.gateIds.includes(gate.id)) {
          memberNode.gateIds.push(gate.id);
        }
        if (gate.mux_group && !memberNode.muxGroup) {
          memberNode.muxGroup = gate.mux_group;
        }
      }
    }
    if (memberNodeIds.length === 0) continue;

    const condition = formatGateCondition(gate.control_stream, gate.match_value);
    groups.push({
      id: gate.id,
      kind: gate.mux_group ? 'mux_group' : 'gate',
      label: gate.mux_group ? `${gate.mux_group} · ${condition}` : condition,
      condition,
      controlStream: gate.control_stream,
      matchValue: gate.match_value,
      initialActive: Boolean(gate.initial_active),
      resetOnUnmount: gate.reset_on_unmount !== false,
      memberNodeIds,
      gatedStreams: [...(gate.gated_streams ?? [])],
      muxGroup: gate.mux_group ?? undefined,
    });
  }

  const tfEdgeCount = edges.filter((e) => e.kind === 'tf').length;

  return {
    version: 1,
    name: spec.name,
    nodes: renderNodes,
    nodesById,
    edges,
    groups,
    hasTfEdges: tfEdgeCount > 0,
    tfTree: spec.tf,
    vizRates: spec.viz_rates,
    metadata: spec.metadata ?? {},
    stats: {
      sourceCount: Object.keys(spec.sources).length,
      nodeCount: Object.keys(spec.nodes).length,
      sinkCount: Object.keys(spec.sinks).length,
      contractCount: groupedContractCount || Object.keys(spec.contracts ?? {}).length,
      muxCount: muxSpecs.length,
      gateCount: groups.length,
      edgeCount: edges.length,
      tfEdgeCount,
    },
  };
}
