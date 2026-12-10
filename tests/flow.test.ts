import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mountAll, unmount } from '../src/embed/index';
import { RibcageFlowGraph } from '../src/flow/FlowGraph';
import { parseRigSpecJson } from '../src/spec/loader';

const FIXTURE_RAW = fs.readFileSync(
  path.resolve(__dirname, '../fixtures/go2_mid360.rig.json'),
  'utf-8',
);
const FIXTURE_SPEC = parseRigSpecJson(FIXTURE_RAW);

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

describe('RibcageFlowGraph world tab switching & declarative embedding', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('swaps ONLY Column 1 drivers when switching worlds while Rig, Contract, and Graphs DOM stays identical', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const flow = new RibcageFlowGraph(host, {
      spec: FIXTURE_SPEC,
      world: 'mujoco',
    });
    await flush();

    const rigCol = host.querySelector<HTMLElement>('[data-column="rig"]')!;
    const contractCol = host.querySelector<HTMLElement>('[data-column="contract"]')!;
    const graphsCol = host.querySelector<HTMLElement>('[data-column="graphs"]')!;
    const driversSlot = host.querySelector<HTMLElement>('[data-slot="drivers"]')!;

    expect(rigCol).not.toBeNull();
    expect(contractCol).not.toBeNull();
    expect(graphsCol).not.toBeNull();

    const rigHtmlBefore = rigCol.innerHTML;
    const contractHtmlBefore = contractCol.innerHTML;
    const graphsHtmlBefore = graphsCol.innerHTML;

    // Initial MuJoCo drivers
    expect(driversSlot.textContent).toContain('MujocoGo2WebRtc');
    expect(driversSlot.textContent).toContain('MujocoMid360Sensor');

    // Switch to Real HW tab
    const realTab = host.querySelector<HTMLButtonElement>('button[data-world-tab="real"]')!;
    realTab.click();

    expect(flow.getWorld()).toBe('real');
    expect(driversSlot.textContent).toContain('RealGo2WebRtc');
    expect(driversSlot.textContent).toContain('RealMid360Driver');
    expect(driversSlot.textContent).not.toContain('MujocoGo2WebRtc');

    // Exact same DOM nodes and HTML for Columns 2, 3, and 4
    expect(host.querySelector('[data-column="rig"]')).toBe(rigCol);
    expect(host.querySelector('[data-column="contract"]')).toBe(contractCol);
    expect(host.querySelector('[data-column="graphs"]')).toBe(graphsCol);
    expect(rigCol.innerHTML).toBe(rigHtmlBefore);
    expect(contractCol.innerHTML).toBe(contractHtmlBefore);
    expect(graphsCol.innerHTML).toBe(graphsHtmlBefore);

    // Switch to Replay tab
    const replayTab = host.querySelector<HTMLButtonElement>('button[data-world-tab="replay"]')!;
    replayTab.click();

    expect(flow.getWorld()).toBe('replay');
    expect(driversSlot.textContent).toContain('ReplayDriver');
    expect(rigCol.innerHTML).toBe(rigHtmlBefore);
    expect(contractCol.innerHTML).toBe(contractHtmlBefore);
    expect(graphsCol.innerHTML).toBe(graphsHtmlBefore);

    flow.destroy();
  });

  it('auto-mounts declarative widgets with inline <script type="application/json">', async () => {
    const container = document.createElement('div');
    container.className = 'ribcage-flow-graph';
    container.setAttribute('data-theme', 'light');
    container.setAttribute('data-graphs', 'teleop,slam,policy');

    const script = document.createElement('script');
    script.type = 'application/json';
    script.textContent = FIXTURE_RAW;
    container.appendChild(script);
    document.body.appendChild(container);

    const mounted = mountAll(document);
    expect(mounted).toHaveLength(1);
    await flush();

    expect(container.getAttribute('data-theme')).toBe('light');
    const graphsText = container.querySelector('[data-column="graphs"]')?.textContent ?? '';
    expect(graphsText).toContain('teleop');
    expect(graphsText).toContain('slam');
    expect(graphsText).toContain('policy');

    unmount(container);
  });

  it('renders structured { target, kwargs } drivers cleanly in go2_webrtc_mid360 specs without [object Object]', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const realShapedSpec = {
      schema_version: 'rig.spec.v1' as const,
      name: 'go2',
      root_link: 'base',
      base: { kind: 'preset' as const, ref: 'rigs.go2_mid360:Go2WebRtcMid360', catalog_id: 'go2' },
      frames: [],
      mounts: [
        {
          name: 'lidar',
          parent: 'front_camera',
          xyz: [-0.072703, 0.0, 0.0965] as [number, number, number],
          rpy_deg: [0.0, 60.0, 0.0] as [number, number, number],
          rig: {
            schema_version: 'rig.spec.v1' as const,
            name: 'mid360',
            root_link: 'mid360_base',
            base: {
              kind: 'preset' as const,
              ref: 'hardware.mid360.rig:Mid360',
              kwargs: { occlusion_path: 'rigs/data/go2_mid360_occlusion.npz' },
            },
            frames: [],
            mounts: [],
            drivers: {
              mujoco: {
                target: 'hardware.mid360.mujoco:MujocoMid360Sensor',
                kwargs: { hz: 10.0, occlusion_path: 'rigs/data/go2_mid360_occlusion.npz' },
              },
            },
            links: ['mid360_base', 'mid360_link'],
            contract: {
              name: 'Mid360Contract',
              ref: 'hardware.mid360.contract:Mid360Contract',
              inputs: [],
              outputs: [{ port: 'scan', type: 'PointCloud' }],
            },
          },
        },
      ],
      drivers: {
        mujoco: 'hardware.go2.mujoco:MujocoGo2WebRtc',
      },
      links: ['base', 'front_camera'],
      contract: {
        name: 'Go2WebRtcContract',
        ref: 'hardware.go2.contracts:Go2WebRtcContract',
        inputs: [{ port: 'cmd_vel', type: 'Twist' }],
        outputs: [
          { port: 'odom', type: 'Pose' },
          { port: 'front_camera', type: 'Image', optional: true },
        ],
      },
    };

    const flow = new RibcageFlowGraph(host, {
      spec: realShapedSpec,
      world: 'mujoco',
    });
    await flush();

    const driversSlot = host.querySelector<HTMLElement>('[data-slot="drivers"]')!;
    expect(driversSlot.textContent).toContain('MujocoGo2WebRtc');
    expect(driversSlot.textContent).toContain('hardware.go2.mujoco');
    expect(driversSlot.textContent).toContain('MujocoMid360Sensor');
    expect(driversSlot.textContent).toContain('hardware.mid360.mujoco');
    expect(driversSlot.textContent).not.toContain('[object Object]');

    flow.destroy();
  });
});
