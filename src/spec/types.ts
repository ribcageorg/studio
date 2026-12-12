export type Vec3 = [number, number, number];

export type Rgba = [number, number, number, number];

export type JointType = 'fixed' | 'revolute' | 'continuous' | 'prismatic';

export interface JointSpec {
  name: string;
  joint_type: JointType;
  parent: string;
  child: string;
  xyz: Vec3;
  rpy_deg: Vec3;
  axis?: Vec3;
  lower?: number | null;
  upper?: number | null;
  effort?: number | null;
  velocity?: number | null;
}

export interface PrimitiveShapeBase {
  xyz?: Vec3;
  rpy_deg?: Vec3;
  rgba?: Rgba;
  name?: string;
  shape_kind?: string;
}

export interface BoxPrimitiveShape extends PrimitiveShapeBase {
  kind: 'box';
  size: Vec3;
  architectural?: boolean;
}

export interface CylinderPrimitiveShape extends PrimitiveShapeBase {
  kind: 'cylinder';
  radius: number;
  height: number;
}

export interface SpherePrimitiveShape extends PrimitiveShapeBase {
  kind: 'sphere';
  radius: number;
}

/** Legacy fallback shape supported alongside canonical box/cylinder/sphere. */
export interface CapsulePrimitiveShape extends PrimitiveShapeBase {
  kind: 'capsule';
  radius: number;
  height: number;
}

export type PrimitiveShapeSpec =
  | BoxPrimitiveShape
  | CylinderPrimitiveShape
  | SpherePrimitiveShape
  | CapsulePrimitiveShape;

export interface PrimitiveBodySpec {
  link: string;
  shape: PrimitiveShapeSpec;
  xyz?: Vec3;
  rpy_deg?: Vec3;
  name?: string;
  rgba?: Rgba | null;
  collision?: boolean;
  visual?: boolean;
  mass?: number | null;
  friction?: Vec3 | null;
}

export type PrimitiveBody = PrimitiveBodySpec;

export type RigBase =
  | {
      kind: 'preset';
      ref: string;
      kwargs?: Record<string, unknown>;
      catalog_id?: string;
      urdf_ref?: string;
    }
  | {
      kind: 'catalog';
      robot: string;
    }
  | {
      kind: 'urdf';
      path: string;
      package_dirs?: Record<string, string>;
      mjcf_path?: string;
    }
  | {
      kind: 'mjcf';
      path: string;
    }
  | {
      kind: 'fiducial';
      family: string;
      tag_id: number;
      size_m: number;
      thickness_m?: number;
      quiet_zone_cells?: number;
    }
  | {
      kind: 'primitives';
      bodies: PrimitiveBodySpec[];
      links?: string[];
      joints?: JointSpec[];
      mjcf_path?: string;
    };

export interface RigFrame {
  name: string;
  parent: string;
  xyz: Vec3;
  rpy_deg: Vec3;
}

export interface RigMount {
  name: string;
  parent: string;
  xyz: Vec3;
  rpy_deg: Vec3;
  rig: RigSpec;
}

export interface ContractPort {
  port: string;
  type: string;
  optional?: boolean;
}

export interface RigContract {
  name: string;
  ref?: string;
  inputs: ContractPort[];
  outputs: ContractPort[];
}

export interface StructuredDriverSpec {
  target: string;
  kwargs: Record<string, unknown>;
}

export type DriverSpec = string | StructuredDriverSpec;

export interface RigBoundsSpec {
  length: number;
  width: number;
  height: number;
  xyz: Vec3;
  rpy_deg: Vec3;
}

export interface RigBounds {
  min: Vec3;
  max: Vec3;
}

export type AssetCoordinateSystem = 'gltf_y_up' | 'ros_z_up';

export interface CatalogUrdfSource {
  host: string;
  repo: string;
  commit: string;
  package_dir: string;
  urdf_path: string;
  raw_base_url: string;
  urdf_url: string;
  extra_raw_bases?: Record<string, string>;
}

export interface UrdfManifest {
  urdf: string;
  meshes: Record<string, string>;
}

export interface RigAssets {
  glb?: string;
  coordinate_system?: AssetCoordinateSystem;
  source_hash?: string;
  link_nodes?: string[];
  center?: Vec3;
  bounds?: RigBounds;
  urdf?: string;
  urdf_meshes?: Record<string, string>;
  urdf_manifest?: string;
  urdf_source?: CatalogUrdfSource | null;
}

export interface BuiltinMountSpec {
  name: string;
  parent: string;
  xyz: Vec3;
  rpy_deg: Vec3;
  child_name: string;
  child_ref?: string;
  child_kwargs?: Record<string, unknown>;
}

export interface MountHintSpec {
  parent: string;
  xyz: Vec3;
  rpy_deg: Vec3;
  mount_name?: string;
  root_only?: boolean;
}

/**
 * Declarative fiducial marker descriptor stored in `base` (`base.kind === "fiducial"`)
 * so Studio and Python (`ribcage`) each generate the exact bit-accurate marker from the same spec.
 */
export interface FiducialSpec {
  family: string;
  tag_id: number;
  size_m: number;
  thickness_m?: number;
  quiet_zone_cells?: number;
}

export interface RigSpec {
  schema_version: 'rig.spec.v1';
  name: string;
  root_link: string;
  base: RigBase;
  frames: RigFrame[];
  mounts: RigMount[];
  contract?: RigContract | null;
  drivers?: Record<string, DriverSpec>;
  links?: string[];
  pose?: Record<string, number>;
  bounds?: RigBoundsSpec | null;
  assets?: RigAssets | null;
  python_attr?: string | null;
  urdf_source?: CatalogUrdfSource | null;
  category?: string | null;
  default_name?: string | null;
  accepts_name?: boolean;
  builtin_mounts?: BuiltinMountSpec[];
  default_mount_name?: string | null;
  mount_hints?: MountHintSpec[];
  python_preset?: string | null;
  python_import?: string | null;
}

export type WorldKey = 'mujoco' | 'real' | 'replay' | (string & {});

export type ThemeMode = 'dark' | 'light';
