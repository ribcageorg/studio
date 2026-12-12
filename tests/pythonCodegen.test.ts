import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RigSpec, Vec3 } from '../src/spec/types';
import { generateRigPythonCode } from '../src/studio/pythonCodegen';
import {
  addCustomFrame,
  attachSubRig,
  composeDefaultGo2StartupRig,
  removeMount,
} from '../src/studio/state';

const CATALOG_DIR = path.resolve(__dirname, '../public/catalog');

function loadCatalogSpec(fileName: string): RigSpec {
  return JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, fileName), 'utf-8')) as RigSpec;
}

describe('generateRigPythonCode — Class mode (@rc.rig) & clean variable naming (#502)', () => {
  it('emits exact idiomatic @rc.rig subclass for the default composed Go2WebRtc startup rig', () => {
    const go2 = loadCatalogSpec('go2_webrtc.rig.json');
    const compute = loadCatalogSpec('go2_compute.rig.json');
    const lidar = loadCatalogSpec('mid360.rig.json');
    const respeaker = loadCatalogSpec('respeaker.rig.json');

    // Mount order matching composeDefaultGo2StartupRig(): lidar then respeaker
    const startupSpec = composeDefaultGo2StartupRig({ go2, compute, lidar, respeaker });
    expect(generateRigPythonCode(startupSpec, 'rig', { mode: 'class' })).toBe(
      [
        'import ribcage as rc',
        '',
        'from hardware.go2_compute.rig import Go2Compute',
        'from hardware.mid360.rig import Mid360',
        'from hardware.respeaker.rig import ReSpeaker',
        'from rigs.go2 import Go2WebRtc',
        '',
        '',
        '@rc.rig(category="composed")',
        'class Go2WebRtcRig(Go2WebRtc):',
        '    def build(self) -> None:',
        '        super().build()',
        '        compute = Go2Compute()',
        '        compute.attach(Mid360(), parent="lidar_mount", name="lidar")',
        '        compute.attach(ReSpeaker(), parent="top_mount", name="respeaker")',
        '        self.attach(compute, parent="base", name="compute")',
        '',
      ].join('\n'),
    );

    // Mount order with respeaker before lidar produces exact target shape
    const computeRespFirst = attachSubRig(
      attachSubRig(compute, respeaker, {
        name: 'respeaker',
        parent: 'top_mount',
        xyz: [0, 0, 0],
        rpy_deg: [0, 0, 0],
      }).spec,
      lidar,
      {
        name: 'lidar',
        parent: 'lidar_mount',
        xyz: [0, 0, 0],
        rpy_deg: [0, 0, 0],
      },
    ).spec;
    const composedRespFirst = attachSubRig(go2, computeRespFirst, {
      name: 'compute',
      parent: 'base',
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    }).spec;

    expect(generateRigPythonCode(composedRespFirst, 'rig', { mode: 'class' })).toBe(
      [
        'import ribcage as rc',
        '',
        'from hardware.go2_compute.rig import Go2Compute',
        'from hardware.mid360.rig import Mid360',
        'from hardware.respeaker.rig import ReSpeaker',
        'from rigs.go2 import Go2WebRtc',
        '',
        '',
        '@rc.rig(category="composed")',
        'class Go2WebRtcRig(Go2WebRtc):',
        '    def build(self) -> None:',
        '        super().build()',
        '        compute = Go2Compute()',
        '        compute.attach(ReSpeaker(), parent="top_mount", name="respeaker")',
        '        compute.attach(Mid360(), parent="lidar_mount", name="lidar")',
        '        self.attach(compute, parent="base", name="compute")',
        '',
      ].join('\n'),
    );
  });

  it('defaults to script mode for backward compatibility and enters class mode when className is provided', () => {
    const go2 = loadCatalogSpec('go2_webrtc.rig.json');
    expect(generateRigPythonCode(go2)).toBe('from rigs.go2 import Go2WebRtc\n\nrig = Go2WebRtc()\n');

    // Explicit className automatically activates class mode
    const withClassName = generateRigPythonCode(go2, 'rig', { className: 'FieldGo2' });
    expect(withClassName).toBe(
      [
        'import ribcage as rc',
        '',
        'from rigs.go2 import Go2WebRtc',
        '',
        '',
        '@rc.rig(category="quadruped")',
        'class FieldGo2(Go2WebRtc):',
        '    pass',
        '',
      ].join('\n'),
    );

    // Explicit mode: 'script' stays in script mode even if className is set
    expect(generateRigPythonCode(go2, 'rig', { mode: 'script', className: 'FieldGo2' })).toBe(
      'from rigs.go2 import Go2WebRtc\n\nrig = Go2WebRtc()\n',
    );
  });

  it('resolves @rc.rig category cleanly across explicit override, composed, catalog category, and custom fallback', () => {
    const go2 = loadCatalogSpec('go2_webrtc.rig.json');
    const mid360 = loadCatalogSpec('mid360.rig.json');
    const compute = loadCatalogSpec('go2_compute.rig.json');
    const piper = loadCatalogSpec('piper.rig.json');

    // Explicit category override always wins
    expect(
      generateRigPythonCode(go2, 'rig', { mode: 'class', category: 'inspection' }),
    ).toContain('@rc.rig(category="inspection")');

    // Standalone quadruped preset uses spec.category ("quadruped")
    expect(generateRigPythonCode(go2, 'rig', { mode: 'class' })).toContain(
      '@rc.rig(category="quadruped")',
    );

    // Standalone arm catalog uses spec.category ("arm")
    expect(generateRigPythonCode(piper, 'rig', { mode: 'class' })).toContain(
      '@rc.rig(category="arm")',
    );

    // Standalone sensor / "other" defaults fall back to "custom"
    expect(generateRigPythonCode(mid360, 'rig', { mode: 'class' })).toContain(
      '@rc.rig(category="custom")',
    );
    expect(generateRigPythonCode(compute, 'rig', { mode: 'class' })).toContain(
      '@rc.rig(category="custom")',
    );

    // Any mounted rig becomes "composed"
    const mounted = attachSubRig(go2, mid360, {
      name: 'lidar',
      parent: 'base',
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    }).spec;
    expect(generateRigPythonCode(mounted, 'rig', { mode: 'class' })).toContain(
      '@rc.rig(category="composed")',
    );
  });

  it('derives valid PascalCase class names and never shadows the imported base class', () => {
    const go2 = loadCatalogSpec('go2_webrtc.rig.json');

    // Default "go2", "go2_webrtc", and "Go2WebRtc" all resolve to Go2WebRtcRig (never shadowing Go2WebRtc)
    for (const name of ['go2', 'go2_webrtc', 'Go2WebRtc']) {
      const code = generateRigPythonCode({ ...go2, name }, 'rig', { mode: 'class' });
      expect(code).toContain('class Go2WebRtcRig(Go2WebRtc):');
    }

    // Explicit className colliding with base class appends Rig instead of shadowing
    const shadowAttempt = generateRigPythonCode(go2, 'rig', {
      mode: 'class',
      className: 'Go2WebRtc',
    });
    expect(shadowAttempt).toContain('class Go2WebRtcRig(Go2WebRtc):');

    // Custom names become clean PascalCase without doubling Rig suffix
    expect(
      generateRigPythonCode({ ...go2, name: 'my_rover' }, 'rig', { mode: 'class' }),
    ).toContain('class MyRoverRig(Go2WebRtc):');
    expect(
      generateRigPythonCode({ ...go2, name: 'my_rover_rig' }, 'rig', { mode: 'class' }),
    ).toContain('class MyRoverRig(Go2WebRtc):');

    // Leading digits and punctuation produce valid Python identifiers
    expect(
      generateRigPythonCode({ ...go2, name: '123-bot' }, 'rig', { mode: 'class' }),
    ).toContain('class Rig123Bot(Go2WebRtc):');
    expect(
      generateRigPythonCode(go2, 'rig', { mode: 'class', className: 'None' }),
    ).toContain('class NoneRig(Go2WebRtc):');
  });

  it('handles local variable collisions cleanly across duplicate mounts, keywords, self/rig, and imported symbols', () => {
    const go2 = loadCatalogSpec('go2_webrtc.rig.json');
    const mid360 = loadCatalogSpec('mid360.rig.json');
    // Give each child a custom frame so it requires a local variable instead of being inlined
    const midWithFrame = addCustomFrame(mid360, {
      name: 'scan_ref',
      parent: 'mid360_base',
      xyz: [0, 0, 0.01] as Vec3,
      rpy_deg: [0, 0, 0] as Vec3,
    }).spec;

    // Duplicate mount names ("lidar" twice — e.g. nested under different sub-rigs)
    const compute = loadCatalogSpec('go2_compute.rig.json');
    const computeWithLidar = attachSubRig(compute, midWithFrame, {
      name: 'lidar',
      parent: 'lidar_mount',
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    }).spec;
    let rigSpec = attachSubRig(go2, midWithFrame, {
      name: 'lidar',
      parent: 'base',
      xyz: [0, 0, 0.2],
      rpy_deg: [0, 0, 0],
    }).spec;
    rigSpec = attachSubRig(rigSpec, computeWithLidar, {
      name: 'compute',
      parent: 'base',
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    }).spec;

    // Collisions with keyword ("class"), "self", "rig", imported symbols ("Mid360", "Transform", "rc")
    for (const mountName of ['class', 'self', 'rig', 'Mid360', 'Transform', 'rc']) {
      rigSpec = attachSubRig(rigSpec, midWithFrame, {
        name: mountName,
        parent: 'base',
        xyz: [0, 0, 0],
        rpy_deg: [0, 0, 0],
      }).spec;
    }

    const classCode = generateRigPythonCode(rigSpec, 'rig', { mode: 'class' });
    expect(classCode).toContain('        lidar = Mid360()');
    expect(classCode).toContain('        lidar_2 = Mid360()');
    expect(classCode).toContain('        compute = Go2Compute()');
    expect(classCode).toContain('        class_2 = Mid360()');
    expect(classCode).toContain('        self_2 = Mid360()');
    expect(classCode).toContain('        rig_2 = Mid360()');
    expect(classCode).toContain('        Mid360_2 = Mid360()');
    expect(classCode).toContain('        Transform_2 = Mid360()');
    expect(classCode).toContain('        rc_2 = Mid360()');

    // Script mode applies the same clean collision avoidance
    const scriptCode = generateRigPythonCode(rigSpec, 'rig', { mode: 'script' });
    expect(scriptCode).toContain('\nlidar = Mid360()\n');
    expect(scriptCode).toContain('\nlidar_2 = Mid360()\n');
    expect(scriptCode).toContain('\nclass_2 = Mid360()\n');
    expect(scriptCode).toContain('\nself_2 = Mid360()\n');
    expect(scriptCode).toContain('\nrig_2 = Mid360()\n');
    expect(scriptCode).toContain('\nMid360_2 = Mid360()\n');
    expect(scriptCode).toContain('\nTransform_2 = Mid360()\n');
  });

  it('emits __init__ for presets with detached built-in mounts or custom root names, and respects accepts_name === false', () => {
    // 1. Go2WebRtcMid360 with built-in lidar moved (has Path + Any stdlib imports, accepts_name=true)
    const go2Mid = loadCatalogSpec('go2_webrtc_mid360.rig.json');
    const movedGo2Mid = structuredClone(go2Mid);
    movedGo2Mid.mounts[0]!.xyz = [-0.05, 0, 0.12];

    const movedGo2Code = generateRigPythonCode(movedGo2Mid, 'rig', { mode: 'class' });
    expect(movedGo2Code).toBe(
      [
        'from pathlib import Path',
        'from typing import Any',
        '',
        'from ribcage.msgs import Transform',
        'import ribcage as rc',
        '',
        'from hardware.mid360.rig import Mid360',
        'from rigs.go2_mid360 import Go2WebRtcMid360',
        '',
        '',
        '@rc.rig(category="composed")',
        'class Go2WebRtcMid360Rig(Go2WebRtcMid360):',
        '    def __init__(self, name: str | None = "go2", **kwargs: Any) -> None:',
        '        super().__init__(name=name, **kwargs)',
        '        self.detach("mid360")',
        '        self.attach(Mid360(occlusion_path=Path("rigs/data/go2_mid360_occlusion.npz")), parent="front_camera", name="mid360", transform=Transform.from_xyz(x=-0.05, z=0.12) * Transform.from_rpy(pitch=60.0, degrees=True))',
        '',
      ].join('\n'),
    );

    // 2. Rover (accepts_name: false) with built-in lidar detached -> NEVER passes name=
    const rover = loadCatalogSpec('rover.rig.json');
    const detachedRover = removeMount(rover, 'lidar');
    const detachedRoverCode = generateRigPythonCode(detachedRover, 'rig', { mode: 'class' });
    expect(detachedRoverCode).toBe(
      [
        'from typing import Any',
        '',
        'import ribcage as rc',
        '',
        'from rigs.rover import Rover',
        '',
        '',
        '@rc.rig(category="mobile")',
        'class RoverRig(Rover):',
        '    def __init__(self, **kwargs: Any) -> None:',
        '        super().__init__(**kwargs)',
        '        self.detach("lidar")',
        '',
      ].join('\n'),
    );
    expect(detachedRoverCode).not.toContain('name=');

    // 3. Go2WebRtc with custom root name override (accepts_name: true)
    const go2 = loadCatalogSpec('go2_webrtc.rig.json');
    const renamedGo2 = attachSubRig(
      { ...go2, name: 'dog_alpha' },
      loadCatalogSpec('mid360.rig.json'),
      {
        name: 'lidar',
        parent: 'base',
        xyz: [0, 0, 0.1],
        rpy_deg: [0, 0, 0],
      },
    ).spec;
    const renamedGo2Code = generateRigPythonCode(renamedGo2, 'rig', { mode: 'class' });
    expect(renamedGo2Code).toContain('from typing import Any');
    expect(renamedGo2Code).toContain('class DogAlphaRig(Go2WebRtc):');
    expect(renamedGo2Code).toContain(
      '    def __init__(self, name: str | None = "dog_alpha", **kwargs: Any) -> None:',
    );
    expect(renamedGo2Code).toContain('        super().__init__(name=name, **kwargs)');
    expect(renamedGo2Code).toContain(
      '        self.attach(Mid360(), parent="base", name="lidar", transform=Transform.from_xyz(z=0.1))',
    );
  });

  it('handles catalog, URDF (with & without package_dirs), MJCF, and primitive-body rigs in Class mode', () => {
    const mid360 = loadCatalogSpec('mid360.rig.json');

    // 1. Catalog robot (default name + mount -> urdf class attr + build)
    const spotSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'spot',
      root_link: 'body',
      base: { kind: 'catalog', robot: 'spot' },
      python_attr: 'spot',
      category: 'quadruped',
      frames: [],
      mounts: [],
    };
    expect(generateRigPythonCode(spotSpec, 'rig', { mode: 'class' })).toBe(
      [
        'from ribcage import robots',
        'import ribcage as rc',
        '',
        '',
        '@rc.rig(category="quadruped")',
        'class SpotRig(rc.Rig):',
        '    urdf = robots.spot',
        '',
      ].join('\n'),
    );

    const spotRenamedWithMount = attachSubRig({ ...spotSpec, name: 'spot_field' }, mid360, {
      name: 'lidar',
      parent: 'body',
      xyz: [0.1, 0, 0.2],
      rpy_deg: [0, 0, 0],
    }).spec;
    const spotRenamedCode = generateRigPythonCode(spotRenamedWithMount, 'rig', { mode: 'class' });
    expect(spotRenamedCode).toContain('class SpotFieldRig(rc.Rig):');
    expect(spotRenamedCode).toContain('    urdf = robots.spot');
    expect(spotRenamedCode).toContain(
      '    def __init__(self, name: str | None = "spot_field", **kwargs: Any) -> None:',
    );
    expect(spotRenamedCode).toContain('    def build(self) -> None:');
    expect(spotRenamedCode).toContain(
      '        self.attach(Mid360(), parent="body", name="lidar", transform=Transform.from_xyz(x=0.1, z=0.2))',
    );

    // 2. URDF without package_dirs -> urdf = Path(...)
    const plainUrdfSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'my_arm',
      root_link: 'base_link',
      base: { kind: 'urdf', path: 'robots/my_arm.urdf' },
      category: 'arm',
      frames: [{ name: 'tool0', parent: 'base_link', xyz: [0, 0, 0.5], rpy_deg: [0, 0, 0] }],
      mounts: [],
    };
    expect(generateRigPythonCode(plainUrdfSpec, 'rig', { mode: 'class' })).toBe(
      [
        'from pathlib import Path',
        '',
        'from ribcage.msgs import Transform',
        'import ribcage as rc',
        '',
        '',
        '@rc.rig(category="arm")',
        'class MyArmRig(rc.Rig):',
        '    urdf = Path("robots/my_arm.urdf")',
        '',
        '    def build(self) -> None:',
        '        self.add_frame("tool0", parent="base_link", transform=Transform.from_xyz(z=0.5))',
        '',
      ].join('\n'),
    );

    // 3. URDF with package_dirs -> __init__ calling super().__init__(..., package_dirs=...)
    const pkgUrdfSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'pkg_arm',
      root_link: 'base_link',
      base: {
        kind: 'urdf',
        path: 'robots/arm.urdf',
        package_dirs: { arm_desc: '/opt/ros/arm_desc' },
      },
      frames: [],
      mounts: [],
    };
    const pkgUrdfWithMount = attachSubRig(pkgUrdfSpec, mid360, {
      name: 'lidar',
      parent: 'base_link',
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    }).spec;
    expect(generateRigPythonCode(pkgUrdfWithMount, 'rig', { mode: 'class' })).toBe(
      [
        'from pathlib import Path',
        'from typing import Any',
        '',
        'import ribcage as rc',
        '',
        'from hardware.mid360.rig import Mid360',
        '',
        '',
        '@rc.rig(category="composed")',
        'class PkgArmRig(rc.Rig):',
        '    def __init__(self, name: str | None = "pkg_arm", **kwargs: Any) -> None:',
        '        super().__init__(name=name, urdf=Path("robots/arm.urdf"), package_dirs={"arm_desc": "/opt/ros/arm_desc"}, **kwargs)',
        '        self.attach(Mid360(), parent="base_link", name="lidar")',
        '',
      ].join('\n'),
    );

    // 4. MJCF base -> mjcf = Path(...)
    const mjcfSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'bot',
      root_link: 'trunk',
      base: { kind: 'mjcf', path: 'robots/bot.xml' },
      frames: [],
      mounts: [],
    };
    expect(generateRigPythonCode(mjcfSpec, 'rig', { mode: 'class' })).toBe(
      [
        'from pathlib import Path',
        '',
        'import ribcage as rc',
        '',
        '',
        '@rc.rig(category="custom")',
        'class BotRig(rc.Rig):',
        '    mjcf = Path("robots/bot.xml")',
        '',
      ].join('\n'),
    );

    // 5. Primitive-body rig -> __init__(self, name=...) -> None: super().__init__(name=name, ...)
    const primSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'box_bot',
      root_link: 'chassis',
      base: {
        kind: 'primitives',
        links: ['chassis'],
        bodies: [{ link: 'chassis', shape: { kind: 'box', size: [0.4, 0.3, 0.2] } }],
      },
      frames: [{ name: 'top', parent: 'chassis', xyz: [0, 0, 0.1], rpy_deg: [0, 0, 0] }],
      mounts: [],
      bounds: { length: 0.5, width: 0.4, height: 0.3, xyz: [0, 0, 0], rpy_deg: [0, 0, 0] },
    };
    expect(generateRigPythonCode(primSpec, 'rig', { mode: 'class' })).toBe(
      [
        'from ribcage.msgs import Transform',
        'from ribcage.rig import RigBody',
        'from ribcage.rig import RigBounds',
        'import ribcage as rc',
        '',
        '',
        '@rc.rig(category="custom")',
        'class BoxBotRig(rc.Rig):',
        '    def __init__(self, name: str | None = "box_bot") -> None:',
        '        super().__init__(name=name, links=("chassis",), root_link="chassis", bodies=(RigBody(shape=rc.Box(size=(0.4, 0.3, 0.2)), link="chassis"),))',
        '        self.add_frame("top", parent="chassis", transform=Transform.from_xyz(z=0.1))',
        '        self.bounds = RigBounds(length=0.5, width=0.4, height=0.3)',
        '',
      ].join('\n'),
    );
  });

  it('emits mjcf= (not mjcf_path=) for URDF with package_dirs + mjcf_path and primitive-body rigs with mjcf_path', () => {
    const pkgUrdfWithMjcf: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'pkg_arm',
      root_link: 'base_link',
      base: {
        kind: 'urdf',
        path: 'robots/arm.urdf',
        package_dirs: { arm_desc: '/opt/ros/arm_desc' },
        mjcf_path: 'robots/arm.xml',
      },
      frames: [],
      mounts: [],
    };
    const classUrdfCode = generateRigPythonCode(pkgUrdfWithMjcf, 'rig', { mode: 'class' });
    expect(classUrdfCode).toBe(
      [
        'from pathlib import Path',
        'from typing import Any',
        '',
        'import ribcage as rc',
        '',
        '',
        '@rc.rig(category="custom")',
        'class PkgArmRig(rc.Rig):',
        '    def __init__(self, name: str | None = "pkg_arm", **kwargs: Any) -> None:',
        '        super().__init__(name=name, urdf=Path("robots/arm.urdf"), package_dirs={"arm_desc": "/opt/ros/arm_desc"}, mjcf=Path("robots/arm.xml"), **kwargs)',
        '',
      ].join('\n'),
    );
    expect(classUrdfCode).not.toContain('mjcf_path=');

    const scriptUrdfCode = generateRigPythonCode(pkgUrdfWithMjcf, 'rig', { mode: 'script' });
    expect(scriptUrdfCode).toContain(
      'rig = rc.Rig.from_urdf("robots/arm.urdf", name="pkg_arm", package_dirs={"arm_desc": "/opt/ros/arm_desc"}, mjcf="robots/arm.xml")',
    );
    expect(scriptUrdfCode).not.toContain('mjcf_path=');

    const primWithMjcf: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'box_bot',
      root_link: 'chassis',
      base: {
        kind: 'primitives',
        links: ['chassis'],
        bodies: [{ link: 'chassis', shape: { kind: 'box', size: [0.4, 0.3, 0.2] } }],
        mjcf_path: 'robots/box_bot.xml',
      },
      frames: [],
      mounts: [],
    };
    const classPrimCode = generateRigPythonCode(primWithMjcf, 'rig', { mode: 'class' });
    expect(classPrimCode).toContain(
      'def __init__(self, name: str | None = "box_bot") -> None:',
    );
    expect(classPrimCode).toContain(
      'super().__init__(name=name, links=("chassis",), root_link="chassis", bodies=(RigBody(shape=rc.Box(size=(0.4, 0.3, 0.2)), link="chassis"),), mjcf="robots/box_bot.xml")',
    );
    expect(classPrimCode).not.toContain('mjcf_path=');

    const scriptPrimCode = generateRigPythonCode(primWithMjcf, 'rig', { mode: 'script' });
    expect(scriptPrimCode).toContain('mjcf="robots/box_bot.xml"');
    expect(scriptPrimCode).not.toContain('mjcf_path=');
  });

  it('produces clean runnable script output with inlined leaf children and non-suffixed variables', () => {
    const go2 = loadCatalogSpec('go2_webrtc.rig.json');
    const compute = loadCatalogSpec('go2_compute.rig.json');
    const lidar = loadCatalogSpec('mid360.rig.json');
    const respeaker = loadCatalogSpec('respeaker.rig.json');
    const startupSpec = composeDefaultGo2StartupRig({ go2, compute, lidar, respeaker });

    const script = generateRigPythonCode(startupSpec, 'rig', { mode: 'script' });
    expect(script).toBe(
      [
        'from hardware.go2_compute.rig import Go2Compute',
        'from hardware.mid360.rig import Mid360',
        'from hardware.respeaker.rig import ReSpeaker',
        'from rigs.go2 import Go2WebRtc',
        '',
        'rig = Go2WebRtc()',
        'compute = Go2Compute()',
        'compute.attach(Mid360(), parent="lidar_mount", name="lidar")',
        'compute.attach(ReSpeaker(), parent="top_mount", name="respeaker")',
        'rig.attach(compute, parent="base", name="compute")',
        '',
      ].join('\n'),
    );
  });
});
