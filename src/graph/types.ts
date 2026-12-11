export interface FrameIdSpec {
  scope: string[];
  name: string;
}

export type SchemaTypeDef =
  | { kind: 'primitive'; primitive: string }
  | { kind: 'fixed_size_list'; elem: SchemaTypeDef; len: number }
  | { kind: 'large_list'; elem: SchemaTypeDef }
  | { kind: 'struct'; name?: string; fields: SchemaFieldDef[] }
  | { kind: 'enum'; variants: string[] }
  | { kind: 'extension'; name: string; storage: SchemaTypeDef };

export interface SchemaFieldDef {
  name: string;
  ty: SchemaTypeDef;
  nullable?: boolean;
}

export interface SchemaAstSpec {
  name: string;
  fields: SchemaFieldDef[];
}

export interface PortSpec {
  name: string;
  schema: SchemaAstSpec;
  schema_hash?: string;
  default_frame?: FrameIdSpec | string | null;
  parent_frame?: FrameIdSpec | string | null;
  child_frame?: FrameIdSpec | string | null;
  tags?: string[];
}

export type NodeRuntimeSpec =
  | { kind: 'builtin' }
  | { kind: 'rust'; crate_name: string; type_id: string }
  | { kind: 'python'; module: string; qualname: string };

export type NodeKindSpec =
  | { kind: 'node' }
  | { kind: 'rate'; hz: number }
  | { kind: 'filter' }
  | { kind: 'map' }
  | { kind: 'sync'; tolerance_ns: number }
  | { kind: 'merge' };

export interface StreamRefSpec {
  producer_id: string;
  port: string;
}

export type InterpOpSpec =
  | { kind: 'lerp' }
  | { kind: 'se3_lerp' }
  | { kind: 'custom_python'; module: string; qualname: string };

export type InputPolicySpec =
  | { kind: 'trigger'; backpressure?: string; queue_capacity?: number }
  | { kind: 'latest'; max_age_ns?: number | null }
  | { kind: 'nearest'; tolerance_ns?: number | null; wait_budget_ns?: number }
  | { kind: 'interpolate'; op?: InterpOpSpec; wait_budget_ns?: number }
  | { kind: 'since_last'; max_window_ns?: number | null; max_samples?: number | null }
  | { kind: 'window'; duration_ns: number; max_samples?: number | null }
  | { kind: 'latest_before'; init_json?: unknown }
  | { kind: 'history'; retention_ns: number; max_samples?: number | null; wait_budget_ns?: number };

export interface InputBindingSpec {
  stream: StreamRefSpec;
  policy: InputPolicySpec;
  allow_none?: boolean;
}

export interface TfDependencySpec {
  streams: StreamRefSpec[];
  wait_budget_ns?: number;
  max_staleness_ns?: number | null;
}

export interface SelectorSpec {
  kind: 'exact' | 'glob' | 'tag';
  value: string;
}

export interface SourceSpec {
  id: string;
  runtime: NodeRuntimeSpec;
  tags?: string[];
  outputs: Record<string, PortSpec>;
  params?: Record<string, unknown>;
  optional?: boolean;
}

export interface NodeSpec {
  id: string;
  kind: NodeKindSpec;
  runtime: NodeRuntimeSpec;
  tags?: string[];
  inputs: Record<string, InputBindingSpec>;
  outputs: Record<string, PortSpec>;
  tf?: TfDependencySpec | null;
  params?: Record<string, unknown>;
  stateful?: boolean;
  checkpoint?: boolean;
  code_hash?: string | null;
  viz_hz?: number | null;
}

export interface SinkSpec {
  id: string;
  runtime: NodeRuntimeSpec;
  tags?: string[];
  selectors: SelectorSpec[];
  observational?: boolean;
  params?: Record<string, unknown>;
}

export interface ServicePortSpec {
  name: string;
  req_stream: StreamRefSpec;
  res_stream: StreamRefSpec;
  req_schema: SchemaAstSpec;
  res_schema: SchemaAstSpec;
}

export interface ActionPortSpec {
  name: string;
  goal_stream: StreamRefSpec;
  cancel_stream: StreamRefSpec;
  feedback_stream: StreamRefSpec;
  result_stream: StreamRefSpec;
  goal_schema: SchemaAstSpec;
  feedback_schema: SchemaAstSpec;
  result_schema: SchemaAstSpec;
}

export interface ContractSpec {
  id: string;
  contract_name: string;
  streams: Record<string, StreamRefSpec>;
  services?: Record<string, ServicePortSpec>;
  actions?: Record<string, ActionPortSpec>;
}

export interface ActivationGateSpec {
  id: string;
  control_stream: string;
  match_value: unknown;
  initial_active?: boolean;
  reset_on_unmount?: boolean;
  member_nodes?: string[];
  gated_streams?: string[];
  mux_group?: string | null;
}

export interface MuxBranchSpec {
  gate_id: string;
  source_stream: string;
}

export interface StreamMuxSpec {
  id: string;
  output_stream: string;
  branches: MuxBranchSpec[];
  reset_on_unmount?: boolean;
  output_port?: PortSpec | null;
  tags?: string[];
}

export interface VizRateConfigSpec {
  global_hz?: number | null;
  overrides_hz?: Record<string, number>;
}

export interface TfTreeSpec {
  static_transforms?: unknown[];
  rigs?: unknown[];
  joint_stream_rigs?: Record<string, string>;
  static_streams?: string[];
}

export interface GraphSpecV1 {
  version: number;
  name: string;
  sources: Record<string, SourceSpec>;
  nodes: Record<string, NodeSpec>;
  sinks: Record<string, SinkSpec>;
  contracts?: Record<string, ContractSpec>;
  record_policy?: Record<string, unknown>;
  placement?: Record<string, unknown>;
  tf?: TfTreeSpec;
  viz_rates?: VizRateConfigSpec;
  gates?: ActivationGateSpec[];
  muxes?: StreamMuxSpec[];
  metadata?: Record<string, string>;
}

export type GraphDirection = 'LR' | 'TB';

export type GraphNodeRole = 'contract' | 'source' | 'node' | 'mux' | 'sink' | 'unresolved';

export type GraphRuntimeBadge = 'Contract' | 'Rust' | 'Py' | 'Op' | 'Sink';

export type GraphEdgeKind = 'trigger' | 'sampled' | 'tf' | 'sink' | 'mux';

export interface GraphPortFrames {
  defaultFrame?: string;
  parentFrame?: string;
  childFrame?: string;
}

export interface GraphPort {
  id: string;
  nodeId: string;
  name: string;
  direction: 'in' | 'out';
  canonicalStream: string;
  schema?: SchemaAstSpec;
  schemaLabel: string;
  schemaHash?: string;
  frames?: GraphPortFrames;
  tags: string[];
  policy?: InputPolicySpec;
  policyLabel?: string;
  allowNone?: boolean;
  optional?: boolean;
}

export interface GraphTfDependency {
  streams: StreamRefSpec[];
  waitBudgetNs?: number;
  maxStalenessNs?: number;
}

export interface GraphRenderNode {
  id: string;
  displayName: string;
  subtitle?: string;
  role: GraphNodeRole;
  badge: GraphRuntimeBadge;
  runtime?: NodeRuntimeSpec;
  runtimeDetail?: string;
  nodeKind?: NodeKindSpec;
  kindLabel?: string;
  tags: string[];
  params: Record<string, unknown>;
  stateful: boolean;
  checkpoint: boolean;
  optional: boolean;
  observational: boolean;
  vizHz?: number;
  codeHash?: string;
  contractId?: string;
  contractName?: string;
  memberSourceIds?: string[];
  tfDependency?: GraphTfDependency;
  inputs: GraphPort[];
  outputs: GraphPort[];
  gateIds: string[];
  muxGroup?: string;
}

export interface GraphEdge {
  id: string;
  kind: GraphEdgeKind;
  sourceNodeId: string;
  sourcePortName: string;
  targetNodeId: string;
  targetPortName: string;
  streamName: string;
  policy?: InputPolicySpec;
  policyLabel: string;
  allowNone: boolean;
  optional: boolean;
  schema?: SchemaAstSpec;
  schemaLabel: string;
  frames?: GraphPortFrames;
  tfMeta?: {
    waitBudgetNs?: number;
    maxStalenessNs?: number;
  };
  gateId?: string;
  isFeedback: boolean;
}

export interface GraphGroup {
  id: string;
  kind: 'gate' | 'mux_group';
  label: string;
  condition: string;
  controlStream: string;
  matchValue: unknown;
  initialActive: boolean;
  resetOnUnmount: boolean;
  memberNodeIds: string[];
  gatedStreams: string[];
  muxGroup?: string;
}

export interface ParsedGraphStats {
  sourceCount: number;
  nodeCount: number;
  sinkCount: number;
  contractCount: number;
  muxCount: number;
  gateCount: number;
  edgeCount: number;
  tfEdgeCount: number;
}

export interface ParsedGraph {
  version: 1;
  name: string;
  nodes: GraphRenderNode[];
  nodesById: Record<string, GraphRenderNode>;
  edges: GraphEdge[];
  groups: GraphGroup[];
  hasTfEdges: boolean;
  tfTree?: TfTreeSpec;
  vizRates?: VizRateConfigSpec;
  metadata: Record<string, string>;
  stats: ParsedGraphStats;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface LayoutPortPosition {
  portId: string;
  nodeId: string;
  name: string;
  direction: 'in' | 'out';
  x: number;
  y: number;
  labelX: number;
  labelY: number;
}

export interface LayoutNode {
  node: GraphRenderNode;
  layer: number;
  order: number;
  x: number;
  y: number;
  width: number;
  height: number;
  headerHeight: number;
  inputs: LayoutPortPosition[];
  outputs: LayoutPortPosition[];
  tfAnchor: Point2D;
}

export interface LayoutEdge {
  edge: GraphEdge;
  path: string;
  source: Point2D;
  target: Point2D;
  labelPoint: Point2D;
  isBackEdge: boolean;
}

export interface LayoutGroup {
  group: GraphGroup;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GraphLayout {
  direction: GraphDirection;
  width: number;
  height: number;
  nodes: LayoutNode[];
  nodesById: Record<string, LayoutNode>;
  edges: LayoutEdge[];
  groups: LayoutGroup[];
}
