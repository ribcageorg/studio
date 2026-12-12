import { describe, expect, it } from 'vitest';
import {
  GraphSpecParseError,
  formatPolicyLabel,
  formatSchemaFields,
  formatSchemaShort,
  layoutGraph,
  parseGraphSpecJson,
  type GraphLayout,
  type GraphSpecV1,
  type SchemaAstSpec,
} from '../src/graph';

const VEC3_TY = {
  kind: 'struct' as const,
  name: 'ribcage.Vec3',
  fields: [
    { name: 'x', ty: { kind: 'primitive' as const, primitive: 'f64' }, nullable: false },
    { name: 'y', ty: { kind: 'primitive' as const, primitive: 'f64' }, nullable: false },
    { name: 'z', ty: { kind: 'primitive' as const, primitive: 'f64' }, nullable: false },
  ],
};

const FRAME_ID_TY = {
  kind: 'struct' as const,
  name: 'ribcage.FrameId',
  fields: [
    {
      name: 'scope',
      ty: { kind: 'large_list' as const, elem: { kind: 'primitive' as const, primitive: 'utf8' } },
      nullable: false,
    },
    { name: 'name', ty: { kind: 'primitive' as const, primitive: 'utf8' }, nullable: false },
  ],
};

const IMAGE_SCHEMA: SchemaAstSpec = {
  name: 'ribcage.Image',
  fields: [
    { name: 'frame', ty: FRAME_ID_TY, nullable: false },
    { name: 'width', ty: { kind: 'primitive', primitive: 'u32' }, nullable: false },
    { name: 'height', ty: { kind: 'primitive', primitive: 'u32' }, nullable: false },
    { name: 'encoding', ty: { kind: 'primitive', primitive: 'utf8' }, nullable: false },
    { name: 'data', ty: { kind: 'primitive', primitive: 'large_binary' }, nullable: false },
  ],
};

const POINTCLOUD_SCHEMA: SchemaAstSpec = {
  name: 'ribcage.PointCloud',
  fields: [
    { name: 'frame', ty: FRAME_ID_TY, nullable: false },
    {
      name: 'xyz',
      ty: {
        kind: 'large_list',
        elem: { kind: 'fixed_size_list', elem: { kind: 'primitive', primitive: 'f32' }, len: 3 },
      },
      nullable: false,
    },
    {
      name: 'intensities',
      ty: { kind: 'large_list', elem: { kind: 'primitive', primitive: 'f32' } },
      nullable: true,
    },
  ],
};

const IMU_SCHEMA: SchemaAstSpec = {
  name: 'ribcage.Imu',
  fields: [
    { name: 'accel', ty: VEC3_TY, nullable: false },
    { name: 'gyro', ty: VEC3_TY, nullable: false },
  ],
};

const ODOM_SCHEMA: SchemaAstSpec = {
  name: 'ribcage.Odometry',
  fields: [
    { name: 'pose', ty: { kind: 'struct', name: 'ribcage.Pose', fields: [] }, nullable: false },
    { name: 'twist', ty: { kind: 'struct', name: 'ribcage.Twist', fields: [] }, nullable: false },
  ],
};

const TWIST_SCHEMA: SchemaAstSpec = {
  name: 'ribcage.Twist',
  fields: [
    { name: 'linear', ty: VEC3_TY, nullable: false },
    { name: 'angular', ty: VEC3_TY, nullable: false },
  ],
};

const TRANSFORM_SCHEMA: SchemaAstSpec = {
  name: 'ribcage.Transform',
  fields: [
    { name: 'translation', ty: VEC3_TY, nullable: false },
  ],
};

const MODE_SCHEMA: SchemaAstSpec = {
  name: 'ribcage.Value[str]',
  fields: [{ name: 'value', ty: { kind: 'primitive', primitive: 'utf8' }, nullable: false }],
};

export function makeGo2GraphSpec(): GraphSpecV1 {
  return {
    version: 1,
    name: 'go2_autonomy',
    sources: {
      'go2.lidar': {
        id: 'go2.lidar',
        runtime: { kind: 'rust', crate_name: 'ribcage_livox', type_id: 'Mid360Source' },
        tags: ['sensor', 'lidar'],
        outputs: {
          out: {
            name: 'out',
            schema: POINTCLOUD_SCHEMA,
            schema_hash: 'aaaa111122223333',
            default_frame: { scope: ['go2', 'lidar'], name: 'mid360' },
            tags: ['sensor'],
          },
        },
        params: { hz: 10 },
        optional: false,
      },
      'go2.imu': {
        id: 'go2.imu',
        runtime: { kind: 'rust', crate_name: 'ribcage_go2', type_id: 'Go2ImuSource' },
        tags: ['sensor', 'imu'],
        outputs: {
          out: {
            name: 'out',
            schema: IMU_SCHEMA,
            schema_hash: 'bbbb111122223333',
            default_frame: { scope: ['go2'], name: 'imu_link' },
          },
        },
        params: {},
        optional: false,
      },
      'go2.rgb': {
        id: 'go2.rgb',
        runtime: { kind: 'rust', crate_name: 'ribcage_realsense', type_id: 'D435iSource' },
        tags: ['sensor', 'camera'],
        outputs: {
          out: {
            name: 'out',
            schema: IMAGE_SCHEMA,
            schema_hash: 'cccc111122223333',
            default_frame: { scope: ['go2', 'cam'], name: 'color_optical' },
          },
        },
        params: { encoding: 'rgb', width: 640, height: 480 },
        optional: false,
      },
      mode_cmd: {
        id: 'mode_cmd',
        runtime: { kind: 'builtin' },
        tags: ['control'],
        outputs: {
          mode: {
            name: 'mode',
            schema: MODE_SCHEMA,
            schema_hash: 'dddd111122223333',
          },
        },
        params: {},
        optional: false,
      },
    },
    contracts: {
      go2: {
        id: 'go2',
        contract_name: 'Go2Robot',
        streams: {
          lidar: { producer_id: 'go2.lidar', port: 'out' },
          imu: { producer_id: 'go2.imu', port: 'out' },
          rgb: { producer_id: 'go2.rgb', port: 'out' },
        },
        services: {},
        actions: {},
      },
    },
    nodes: {
      point_lio: {
        id: 'point_lio',
        kind: { kind: 'node' },
        runtime: { kind: 'rust', crate_name: 'ribcage_slam', type_id: 'PointLio' },
        tags: ['slam', 'localization'],
        inputs: {
          scan: {
            stream: { producer_id: 'go2.lidar', port: 'out' },
            policy: { kind: 'trigger', backpressure: 'drop_oldest', queue_capacity: 16 },
            allow_none: false,
          },
          imu: {
            stream: { producer_id: 'go2.imu', port: 'out' },
            policy: { kind: 'window', duration_ns: 200_000_000, max_samples: 64 },
            allow_none: false,
          },
        },
        outputs: {
          odom: {
            name: 'odom',
            schema: ODOM_SCHEMA,
            schema_hash: 'eeee111122223333',
            default_frame: { scope: ['go2'], name: 'odom' },
          },
          tf_odom: {
            name: 'tf_odom',
            schema: TRANSFORM_SCHEMA,
            schema_hash: 'ffff111122223333',
            parent_frame: { scope: [], name: 'world' },
            child_frame: { scope: ['go2'], name: 'base_link' },
          },
        },
        params: { voxel_size_m: 0.15, max_range_m: 30.0 },
        stateful: true,
        checkpoint: true,
        viz_hz: 15,
      },
      detector: {
        id: 'detector',
        kind: { kind: 'node' },
        runtime: { kind: 'python', module: 'autonomy.vision', qualname: 'ObstacleDetector' },
        tags: ['perception', 'gpu'],
        inputs: {
          rgb: {
            stream: { producer_id: 'go2.rgb', port: 'out' },
            policy: { kind: 'trigger', backpressure: 'latest_only', queue_capacity: 2 },
            allow_none: false,
          },
          odom: {
            stream: { producer_id: 'point_lio', port: 'odom' },
            policy: { kind: 'latest', max_age_ns: 100_000_000 },
            allow_none: true,
          },
        },
        outputs: {
          cloud: {
            name: 'cloud',
            schema: POINTCLOUD_SCHEMA,
            schema_hash: 'aaaa111122223333',
            default_frame: { scope: ['go2'], name: 'base_link' },
          },
        },
        tf: {
          streams: [{ producer_id: 'point_lio', port: 'tf_odom' }],
          wait_budget_ns: 20_000_000,
          max_staleness_ns: 150_000_000,
        },
        params: { conf_threshold: 0.45 },
        stateful: false,
        checkpoint: false,
        viz_hz: 5,
      },
      rate_limiter: {
        id: 'rate_limiter',
        kind: { kind: 'rate', hz: 20 },
        runtime: { kind: 'builtin' },
        tags: ['control'],
        inputs: {
          in: {
            stream: { producer_id: 'detector', port: 'cloud' },
            policy: { kind: 'trigger' },
            allow_none: false,
          },
        },
        outputs: {
          out: {
            name: 'out',
            schema: POINTCLOUD_SCHEMA,
            schema_hash: 'aaaa111122223333',
          },
        },
        params: {},
        stateful: true,
      },
      nav_planner: {
        id: 'nav_planner',
        kind: { kind: 'node' },
        runtime: { kind: 'python', module: 'autonomy.nav', qualname: 'MppiPlanner' },
        tags: ['planning'],
        inputs: {
          obstacles: {
            stream: { producer_id: 'rate_limiter', port: 'out' },
            policy: { kind: 'trigger' },
            allow_none: false,
          },
          odom: {
            stream: { producer_id: 'point_lio', port: 'odom' },
            policy: { kind: 'latest', max_age_ns: 50_000_000 },
            allow_none: false,
          },
          prev_cmd: {
            stream: { producer_id: 'nav_planner', port: 'cmd_vel' },
            policy: { kind: 'latest_before', init_json: null },
            allow_none: true,
          },
        },
        outputs: {
          cmd_vel: {
            name: 'cmd_vel',
            schema: TWIST_SCHEMA,
            schema_hash: '1111222233334444',
          },
        },
        tf: {
          streams: [{ producer_id: 'point_lio', port: 'tf_odom' }],
          wait_budget_ns: 10_000_000,
        },
        params: { horizon_s: 1.5, max_vx: 1.2 },
        stateful: true,
        viz_hz: 10,
      },
      teleop_ctrl: {
        id: 'teleop_ctrl',
        kind: { kind: 'node' },
        runtime: { kind: 'rust', crate_name: 'ribcage_teleop', type_id: 'JoyToTwist' },
        tags: ['teleop'],
        inputs: {
          joy: {
            stream: { producer_id: 'ext_joy', port: 'axes' },
            policy: { kind: 'latest' },
            allow_none: true,
          },
        },
        outputs: {
          cmd_vel: {
            name: 'cmd_vel',
            schema: TWIST_SCHEMA,
            schema_hash: '1111222233334444',
          },
        },
        params: { deadzone: 0.05 },
        stateful: false,
      },
    },
    gates: [
      {
        id: 'gate_nav',
        control_stream: 'mode_cmd.mode',
        match_value: 'nav',
        initial_active: true,
        reset_on_unmount: true,
        member_nodes: ['nav_planner'],
        gated_streams: ['nav_planner.cmd_vel'],
        mux_group: 'drive_mode',
      },
      {
        id: 'gate_teleop',
        control_stream: 'mode_cmd.mode',
        match_value: 'teleop',
        initial_active: false,
        reset_on_unmount: true,
        member_nodes: ['teleop_ctrl'],
        gated_streams: ['teleop_ctrl.cmd_vel'],
        mux_group: 'drive_mode',
      },
    ],
    muxes: [
      {
        id: 'cmd_mux',
        output_stream: 'cmd_mux.cmd_vel',
        branches: [
          { gate_id: 'gate_nav', source_stream: 'nav_planner.cmd_vel' },
          { gate_id: 'gate_teleop', source_stream: 'teleop_ctrl.cmd_vel' },
        ],
        reset_on_unmount: true,
        output_port: {
          name: 'cmd_vel',
          schema: TWIST_SCHEMA,
          schema_hash: '1111222233334444',
        },
        tags: ['actuation'],
      },
    ],
    sinks: {
      go2_actuators: {
        id: 'go2_actuators',
        runtime: { kind: 'rust', crate_name: 'ribcage_go2', type_id: 'Go2ActuatorSink' },
        tags: ['actuation'],
        selectors: [{ kind: 'exact', value: 'cmd_mux.cmd_vel' }],
        observational: false,
        params: { safety_timeout_ms: 250 },
      },
      rerun_viz: {
        id: 'rerun_viz',
        runtime: { kind: 'rust', crate_name: 'ribcage_rerun', type_id: 'RerunSink' },
        tags: ['viz'],
        selectors: [{ kind: 'tag', value: 'slam' }],
        observational: true,
        params: {},
      },
    },
    viz_rates: {
      global_hz: 15,
      overrides_hz: { detector: 5 },
    },
    metadata: {
      params_hash: 'deadbeef',
    },
  };
}

function assertValidNonOverlappingLayout(layout: GraphLayout): void {
  expect(Number.isFinite(layout.width)).toBe(true);
  expect(Number.isFinite(layout.height)).toBe(true);
  expect(layout.width).toBeGreaterThan(0);
  expect(layout.height).toBeGreaterThan(0);

  for (const ln of layout.nodes) {
    expect(Number.isFinite(ln.x)).toBe(true);
    expect(Number.isFinite(ln.y)).toBe(true);
    expect(Number.isFinite(ln.width)).toBe(true);
    expect(Number.isFinite(ln.height)).toBe(true);
    expect(ln.width).toBeGreaterThan(0);
    expect(ln.height).toBeGreaterThan(0);

    for (const p of ln.inputs) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
      if (layout.direction === 'LR') {
        expect(p.x).toBe(ln.x);
      } else {
        expect(p.y).toBe(ln.y);
      }
    }
    for (const p of ln.outputs) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
      if (layout.direction === 'LR') {
        expect(p.x).toBe(ln.x + ln.width);
      } else {
        expect(p.y).toBe(ln.y + ln.height);
      }
    }
  }

  // Pairwise non-overlap check on all node bounding boxes
  for (let i = 0; i < layout.nodes.length; i += 1) {
    for (let j = i + 1; j < layout.nodes.length; j += 1) {
      const a = layout.nodes[i]!;
      const b = layout.nodes[j]!;
      const overlapX = a.x < b.x + b.width && a.x + a.width > b.x;
      const overlapY = a.y < b.y + b.height && a.y + a.height > b.y;
      expect(
        overlapX && overlapY,
        `Nodes ${a.node.id} and ${b.node.id} overlap in ${layout.direction} layout`,
      ).toBe(false);
    }
  }

  for (const le of layout.edges) {
    expect(Number.isFinite(le.source.x)).toBe(true);
    expect(Number.isFinite(le.source.y)).toBe(true);
    expect(Number.isFinite(le.target.x)).toBe(true);
    expect(Number.isFinite(le.target.y)).toBe(true);
    expect(Number.isFinite(le.labelPoint.x)).toBe(true);
    expect(Number.isFinite(le.labelPoint.y)).toBe(true);
    expect(le.path).not.toContain('NaN');
    expect(le.path).toMatch(/^M /);
  }

  for (const lg of layout.groups) {
    expect(Number.isFinite(lg.x)).toBe(true);
    expect(Number.isFinite(lg.y)).toBe(true);
    expect(lg.width).toBeGreaterThan(0);
    expect(lg.height).toBeGreaterThan(0);
  }
}

describe('GraphSpec v1 parser, schema formatter & layered-DAG layout', () => {
  it('parses a linear GraphSpec v1 pipeline accurately', () => {
    const linear: GraphSpecV1 = {
      version: 1,
      name: 'linear_demo',
      sources: {
        cam: {
          id: 'cam',
          runtime: { kind: 'rust', crate_name: 'rc_cam', type_id: 'Cam' },
          outputs: { rgb: { name: 'rgb', schema: IMAGE_SCHEMA } },
        },
      },
      nodes: {
        proc: {
          id: 'proc',
          kind: { kind: 'node' },
          runtime: { kind: 'python', module: 'app', qualname: 'Proc' },
          inputs: {
            img: { stream: { producer_id: 'cam', port: 'rgb' }, policy: { kind: 'trigger' } },
          },
          outputs: {
            cmd: { name: 'cmd', schema: TWIST_SCHEMA },
          },
        },
      },
      sinks: {
        out: {
          id: 'out',
          runtime: { kind: 'builtin' },
          selectors: [{ kind: 'exact', value: 'proc.cmd' }],
        },
      },
    };

    const parsed = parseGraphSpecJson(JSON.stringify(linear));
    expect(parsed.name).toBe('linear_demo');
    expect(parsed.nodes.map((n) => n.id)).toEqual(['cam', 'proc', 'out']);
    expect(parsed.nodesById.cam!.badge).toBe('Rust');
    expect(parsed.nodesById.proc!.badge).toBe('Py');
    expect(parsed.nodesById.out!.badge).toBe('Sink');
    expect(parsed.edges).toHaveLength(2);
    expect(parsed.edges[0]!.kind).toBe('trigger');
    expect(parsed.edges[1]!.kind).toBe('sink');
    expect(parsed.hasTfEdges).toBe(false);
  });

  it('groups contract sources, resolves TF deps, gates, muxes, and unresolved optional refs', () => {
    const parsed = parseGraphSpecJson(makeGo2GraphSpec());

    // Contract `go2` groups go2.lidar, go2.imu, go2.rgb into one Contract card
    const go2Node = parsed.nodesById.go2;
    expect(go2Node).toBeDefined();
    expect(go2Node!.role).toBe('contract');
    expect(go2Node!.badge).toBe('Contract');
    expect(go2Node!.contractName).toBe('Go2Robot');
    expect(go2Node!.outputs.map((o) => o.name)).toEqual(['imu', 'lidar', 'rgb']);
    expect(parsed.nodesById['go2.lidar']).toBeUndefined();
    expect(parsed.nodesById['go2.rgb']).toBeUndefined();

    // Runtime badges
    expect(parsed.nodesById.point_lio!.badge).toBe('Rust');
    expect(parsed.nodesById.detector!.badge).toBe('Py');
    expect(parsed.nodesById.rate_limiter!.badge).toBe('Op');
    expect(parsed.nodesById.cmd_mux!.badge).toBe('Op');
    expect(parsed.nodesById.go2_actuators!.badge).toBe('Sink');

    // Unresolved optional external stream `ext_joy.axes` creates a clean placeholder node
    expect(parsed.nodesById.ext_joy).toBeDefined();
    expect(parsed.nodesById.ext_joy!.role).toBe('unresolved');
    expect(parsed.nodesById.ext_joy!.optional).toBe(true);

    // Edge kinds: trigger, sampled (latest/window/latest_before), tf, mux, sink
    const kinds = new Set(parsed.edges.map((e) => e.kind));
    expect(kinds.has('trigger')).toBe(true);
    expect(kinds.has('sampled')).toBe(true);
    expect(kinds.has('tf')).toBe(true);
    expect(kinds.has('mux')).toBe(true);
    expect(kinds.has('sink')).toBe(true);
    expect(parsed.hasTfEdges).toBe(true);

    // Gates & mux group metadata
    expect(parsed.groups).toHaveLength(2);
    expect(parsed.groups[0]!.condition).toBe('mode_cmd.mode == "nav"');
    expect(parsed.groups[0]!.kind).toBe('mux_group');
    expect(parsed.groups[0]!.initialActive).toBe(true);
    expect(parsed.nodesById.nav_planner!.gateIds).toContain('gate_nav');

    // Sink selector resolution (tag:slam matches point_lio outputs)
    const rerunSink = parsed.nodesById.rerun_viz!;
    expect(rerunSink.inputs.map((i) => i.canonicalStream).sort()).toEqual([
      'point_lio.odom',
      'point_lio.tf_odom',
    ]);
  });

  it('throws clear GraphSpecParseError on malformed JSON or unsupported version', () => {
    expect(() => parseGraphSpecJson('{ not json')).toThrow(GraphSpecParseError);
    expect(() => parseGraphSpecJson('')).toThrow(GraphSpecParseError);
    expect(() => parseGraphSpecJson('[]')).toThrow(GraphSpecParseError);
    expect(() => parseGraphSpecJson({ version: 2, name: 'future', sources: {}, nodes: {}, sinks: {} })).toThrow(
      /Unsupported GraphSpec IR version 2/i,
    );
    expect(() => parseGraphSpecJson({ name: 'no_version', sources: {}, nodes: {}, sinks: {} })).toThrow(
      /version/i,
    );
  });

  it('formats schema_ast types, fields, and policies concisely', () => {
    expect(formatSchemaShort(IMAGE_SCHEMA, { encoding: 'rgb', width: 640, height: 480 })).toBe(
      'Image[RGB, 640x480]',
    );
    expect(formatSchemaShort(POINTCLOUD_SCHEMA)).toBe('PointCloud');
    expect(formatSchemaShort(TWIST_SCHEMA)).toBe('Twist');
    expect(formatSchemaShort(ODOM_SCHEMA)).toBe('Odometry');
    expect(formatSchemaShort(MODE_SCHEMA)).toBe('utf8');

    const pcFields = formatSchemaFields(POINTCLOUD_SCHEMA);
    expect(pcFields).toEqual([
      { name: 'frame', typeText: 'FrameId', nullable: false },
      { name: 'xyz', typeText: 'list<f32[3]>', nullable: false },
      { name: 'intensities', typeText: 'list<f32>', nullable: true },
    ]);

    expect(formatPolicyLabel({ kind: 'trigger' }, false)).toBe('trigger');
    expect(formatPolicyLabel({ kind: 'latest', max_age_ns: 100_000_000 }, true)).toBe(
      'latest (100ms) | None',
    );
    expect(formatPolicyLabel({ kind: 'window', duration_ns: 200_000_000 }, false)).toBe(
      'window (200ms)',
    );
  });

  it('produces deterministic, non-overlapping layouts with valid finite coordinates in LR and TB', () => {
    const parsed = parseGraphSpecJson(makeGo2GraphSpec());

    const lr1 = layoutGraph(parsed, { direction: 'LR', includeTfEdges: true });
    const lr2 = layoutGraph(parsed, { direction: 'LR', includeTfEdges: true });
    expect(lr1).toEqual(lr2);
    assertValidNonOverlappingLayout(lr1);

    const tb1 = layoutGraph(parsed, { direction: 'TB', includeTfEdges: true });
    const tb2 = layoutGraph(parsed, { direction: 'TB', includeTfEdges: true });
    expect(tb1).toEqual(tb2);
    assertValidNonOverlappingLayout(tb1);

    // Compact mode also satisfies all invariants
    const compactLr = layoutGraph(parsed, { direction: 'LR', compact: true, includeTfEdges: false });
    assertValidNonOverlappingLayout(compactLr);
    expect(compactLr.edges.some((e) => e.edge.kind === 'tf')).toBe(false);

    // Upstream contract `go2` is placed strictly before downstream sink `go2_actuators`
    expect(lr1.nodesById.go2!.x).toBeLessThan(lr1.nodesById.go2_actuators!.x);
    expect(tb1.nodesById.go2!.y).toBeLessThan(tb1.nodesById.go2_actuators!.y);
  });

  it('hugs content with tight outer margins and non-negative coordinates in normal and compact modes', () => {
    const parsed = parseGraphSpecJson(makeGo2GraphSpec());

    for (const compact of [false, true]) {
      const expectedPad = compact ? 6 : 8;
      for (const direction of ['LR', 'TB'] as const) {
        const layout = layoutGraph(parsed, { direction, compact, includeTfEdges: true });
        assertValidNonOverlappingLayout(layout);

        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;

        for (const ln of layout.nodes) {
          expect(ln.x).toBeGreaterThanOrEqual(expectedPad);
          expect(ln.y).toBeGreaterThanOrEqual(expectedPad);
          expect(ln.x + ln.width).toBeLessThanOrEqual(layout.width - expectedPad + 1);
          expect(ln.y + ln.height).toBeLessThanOrEqual(layout.height - expectedPad + 1);
          minX = Math.min(minX, ln.x);
          minY = Math.min(minY, ln.y);
          maxX = Math.max(maxX, ln.x + ln.width);
          maxY = Math.max(maxY, ln.y + ln.height);
        }
        for (const lg of layout.groups) {
          expect(lg.x).toBeGreaterThanOrEqual(expectedPad);
          expect(lg.y).toBeGreaterThanOrEqual(expectedPad);
          expect(lg.x + lg.width).toBeLessThanOrEqual(layout.width - expectedPad + 1);
          expect(lg.y + lg.height).toBeLessThanOrEqual(layout.height - expectedPad + 1);
          minX = Math.min(minX, lg.x);
          minY = Math.min(minY, lg.y);
          maxX = Math.max(maxX, lg.x + lg.width);
          maxY = Math.max(maxY, lg.y + lg.height);
        }
        for (const le of layout.edges) {
          expect(le.labelPoint.x).toBeGreaterThan(0);
          expect(le.labelPoint.y).toBeGreaterThan(0);
          expect(le.labelPoint.x).toBeLessThan(layout.width);
          expect(le.labelPoint.y).toBeLessThan(layout.height);
          const hasBadge = le.edge.kind === 'tf' || le.edge.kind === 'sampled';
          const mx = hasBadge || le.isBackEdge ? 28 : 6;
          const my = hasBadge || le.isBackEdge ? 16 : 6;
          minX = Math.min(minX, le.labelPoint.x - mx);
          minY = Math.min(minY, le.labelPoint.y - my);
          maxX = Math.max(maxX, le.labelPoint.x + mx);
          maxY = Math.max(maxY, le.labelPoint.y + my);
        }

        // Normalized outer margin hugs the full bounding box tightly (no ~32-66px dead bands)
        expect(minX).toBeGreaterThanOrEqual(expectedPad);
        expect(minX).toBeLessThanOrEqual(expectedPad + 1);
        expect(minY).toBeGreaterThanOrEqual(expectedPad);
        expect(minY).toBeLessThanOrEqual(expectedPad + 1);
        expect(layout.width - maxX).toBeGreaterThanOrEqual(expectedPad);
        expect(layout.width - maxX).toBeLessThanOrEqual(expectedPad + 1);
        expect(layout.height - maxY).toBeGreaterThanOrEqual(expectedPad);
        expect(layout.height - maxY).toBeLessThanOrEqual(expectedPad + 1);
      }
    }
  });
});
