export type Vec3 = [number, number, number];

export interface PrimitiveBodyBase {
  name?: string;
  link?: string;
  xyz?: Vec3;
  rpy_deg?: Vec3;
}

export interface BoxPrimitiveBody extends PrimitiveBodyBase {
  kind: 'box';
  size: Vec3;
}

export interface CylinderPrimitiveBody extends PrimitiveBodyBase {
  kind: 'cylinder';
  radius: number;
  length: number;
}

export interface SpherePrimitiveBody extends PrimitiveBodyBase {
  kind: 'sphere';
  radius: number;
}

export interface CapsulePrimitiveBody extends PrimitiveBodyBase {
  kind: 'capsule';
  radius: number;
  length: number;
}

export type PrimitiveBody =
  | BoxPrimitiveBody
  | CylinderPrimitiveBody
  | SpherePrimitiveBody
  | CapsulePrimitiveBody;

export type RigBase =
  | { kind: 'preset'; preset: string }
  | { kind: 'catalog'; id: string }
  | { kind: 'urdf'; path: string }
  | { kind: 'primitives'; bodies: PrimitiveBody[] };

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
}

export interface RigContract {
  name: string;
  inputs: ContractPort[];
  outputs: ContractPort[];
}

export interface RigBounds {
  min: Vec3;
  max: Vec3;
}

export interface RigAssets {
  glb?: string;
  center?: Vec3;
  bounds?: RigBounds;
}

export interface RigSpec {
  schema_version: 'rig.spec.v1';
  name: string;
  root_link: string;
  base: RigBase;
  frames: RigFrame[];
  mounts: RigMount[];
  contract?: RigContract;
  drivers?: Record<string, string>;
  links?: string[];
  pose?: Record<string, number>;
  assets?: RigAssets;
}

export interface NormalizedPrimitiveBodyBase {
  name?: string;
  link?: string;
  xyz: Vec3;
  rpy_deg: Vec3;
}

export type NormalizedPrimitiveBody =
  | (NormalizedPrimitiveBodyBase & { kind: 'box'; size: Vec3 })
  | (NormalizedPrimitiveBodyBase & { kind: 'cylinder'; radius: number; length: number })
  | (NormalizedPrimitiveBodyBase & { kind: 'sphere'; radius: number })
  | (NormalizedPrimitiveBodyBase & { kind: 'capsule'; radius: number; length: number });

export type WorldKey = 'mujoco' | 'real' | 'replay' | (string & {});

export type ThemeMode = 'dark' | 'light';
