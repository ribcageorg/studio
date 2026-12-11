import { parseGraphSpecJson, type GraphSpecV1, type ParsedGraph } from '../graph';
import go2Ch05ObstacleAvoidanceJson from './graphs/go2_ch05_obstacle_avoidance.graph.json';
import go2Ch06PatrolAndFollowJson from './graphs/go2_ch06_patrol_and_follow.graph.json';
import go2Ch07MultiGo2Json from './graphs/go2_ch07_multi_go2.graph.json';
import realsenseRgbdImuJson from './graphs/realsense_rgbd_imu.graph.json';

export interface GraphSampleEntry {
  readonly id: string;
  readonly aliases: readonly string[];
  readonly filename: string;
  readonly url: string;
  readonly title: string;
  readonly subtitle: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly spec: GraphSpecV1;
  readonly parsed: ParsedGraph;
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly tfEdgeCount: number;
  readonly gateCount: number;
  readonly muxCount: number;
}

interface RawGraphSampleDef {
  id: string;
  aliases: readonly string[];
  filename: string;
  title: string;
  subtitle: string;
  description: string;
  tags: readonly string[];
  rawSpec: unknown;
}

const RAW_GRAPH_SAMPLES: readonly RawGraphSampleDef[] = [
  {
    id: 'go2_ch05_obstacle_avoidance',
    aliases: ['go2-ch05-obstacle-avoidance', 'obstacle_avoidance', 'obstacle-avoidance', 'ch05'],
    filename: 'go2_ch05_obstacle_avoidance.graph.json',
    title: 'Go2 Obstacle Avoidance',
    subtitle: 'Goal seeker + LiDAR safety filter',
    description:
      'Unitree Go2 reactive navigation pipeline combining odometry, 20 Hz control clock, goal seeker, and LiDAR obstacle avoidance with TF transforms.',
    tags: ['Go2', 'LiDAR', 'TF'],
    rawSpec: go2Ch05ObstacleAvoidanceJson,
  },
  {
    id: 'go2_ch06_patrol_and_follow',
    aliases: ['go2-ch06-patrol-and-follow', 'patrol_and_follow', 'patrol-and-follow', 'ch06'],
    filename: 'go2_ch06_patrol_and_follow.graph.json',
    title: 'Go2 Patrol & Follow',
    subtitle: 'Gated behavior mux + safety shield',
    description:
      'Dual-mode Unitree Go2 mission with target detector, activation gates for patrol vs. follow branches, command mux, and safety avoidance.',
    tags: ['Go2', 'Gates', 'Mux', 'TF'],
    rawSpec: go2Ch06PatrolAndFollowJson,
  },
  {
    id: 'go2_ch07_multi_go2',
    aliases: ['go2-ch07-multi-go2', 'multi_go2', 'multi-go2', 'ch07'],
    filename: 'go2_ch07_multi_go2.graph.json',
    title: 'Multi-Go2 Fleet',
    subtitle: 'Leader-follower dual-robot coordination',
    description:
      'Coordinated two-robot Unitree Go2 fleet where a waypoint-following leader streams world-frame pose to a follower controller.',
    tags: ['Multi-Robot', 'Fleet', 'TF'],
    rawSpec: go2Ch07MultiGo2Json,
  },
  {
    id: 'realsense_rgbd_imu',
    aliases: ['realsense-rgbd-imu', 'realsense', 'rgbd_imu', 'rgbd-imu'],
    filename: 'realsense_rgbd_imu.graph.json',
    title: 'Go2 + RealSense RGB-D + IMU',
    subtitle: 'Depth perception + proximity slow-down',
    description:
      'Unitree Go2 with mounted RealSense RGB-D + IMU streams feeding depth proximity perception into a speed-modulated waypoint cruiser.',
    tags: ['Go2', 'RealSense', 'RGB-D', 'IMU', 'TF'],
    rawSpec: realsenseRgbdImuJson,
  },
];

function buildSampleEntry(def: RawGraphSampleDef): GraphSampleEntry {
  const parsed = parseGraphSpecJson(def.rawSpec);
  return {
    id: def.id,
    aliases: def.aliases,
    filename: def.filename,
    url: `./graphs/${def.filename}`,
    title: def.title,
    subtitle: def.subtitle,
    description: def.description,
    tags: def.tags,
    spec: def.rawSpec as GraphSpecV1,
    parsed,
    nodeCount: parsed.nodes.length,
    edgeCount: parsed.edges.length,
    tfEdgeCount: parsed.stats.tfEdgeCount,
    gateCount: parsed.stats.gateCount,
    muxCount: parsed.stats.muxCount,
  };
}

export const GRAPH_SAMPLES: readonly GraphSampleEntry[] = RAW_GRAPH_SAMPLES.map(buildSampleEntry);

export const DEFAULT_GRAPH_SAMPLE_ID = GRAPH_SAMPLES[0]!.id;

export function findGraphSample(idOrAlias: string | null | undefined): GraphSampleEntry | null {
  if (!idOrAlias) return null;
  const norm = idOrAlias
    .trim()
    .toLowerCase()
    .replace(/\.graph\.json$/i, '')
    .replace(/\.json$/i, '');
  if (!norm) return null;
  for (const sample of GRAPH_SAMPLES) {
    if (sample.id.toLowerCase() === norm) return sample;
    if (sample.aliases.some((alias) => alias.toLowerCase() === norm)) return sample;
  }
  return null;
}

export function getDefaultGraphSample(): GraphSampleEntry {
  return GRAPH_SAMPLES[0]!;
}
