// Runs the Fresh Animations player CEM files against the GLTF player model.

import { Group } from 'three';
import type { Object3D } from 'three';

import equipmentSource from '@/assets/cem/a_player_equipment.jpm?raw';
import idleSource from '@/assets/cem/a_player_idle.jpm?raw';
import movementSource from '@/assets/cem/a_player_movement.jpm?raw';
import variablesSource from '@/assets/cem/a_player_variables.jpm?raw';
import playerSource from '@/assets/cem/player.jem?raw';

import { CemScope } from './expression';
import type { Evaluate } from './expression';

interface CemFile {
  animations?: Record<string, string>[];
}

const PARTS = ['head', 'body', 'right_arm', 'left_arm', 'right_leg', 'left_leg'] as const;
export type PartName = (typeof PARTS)[number];

// Vanilla pivots in model pixels (y down, -z forward).
const PIVOTS: Record<PartName, [number, number, number]> = {
  head: [0, 0, 0],
  body: [0, 0, 0],
  right_arm: [-5, 2, 0],
  left_arm: [5, 2, 0],
  right_leg: [-1.9, 12, 0],
  left_leg: [1.9, 12, 0],
};

const NECK_HEIGHT = 1.5;
const TRANSFORM_KEYS = ['tx', 'ty', 'tz', 'rx', 'ry', 'rz', 'sx', 'sy', 'sz'] as const;

export interface ArmOverride {
  rx: number;
  ry: number;
  rz: number;
  weight: number;
}

export interface EntityState {
  age: number;
  frameTime: number;
  frame: number;
  headYaw: number;
  headPitch: number;
  swingProgress: number;
  heldItemId: string;
  offhandItemId: string;
  blocking: boolean;
  /** Scripted right arm angles blended over the CEM pose, for actions the game has no pose for. */
  armPose: ArmOverride;
  offArmPose: ArmOverride;
}

export class PlayerRig {
  readonly root = new Group();
  readonly parts: Record<PartName, Object3D>;
  private readonly scope = new CemScope();
  private readonly program: { target: number; evaluate: Evaluate }[] = [];

  constructor(model: Object3D) {
    const find = (name: string) => {
      const node = model.getObjectByName(name);
      if (!node) throw new Error(`Player model is missing node ${name}`);
      return node;
    };

    const bodyPivot = new Group();
    this.parts = {
      head: find('Head'),
      body: bodyPivot,
      right_arm: find('Right_Arm'),
      left_arm: find('Left_Arm'),
      right_leg: find('Right_Leg'),
      left_leg: find('Left_Leg'),
    };

    const orbit = find('Orbit');
    const cape = find('Cape');
    const torso = [find('Body_2'), find('Body_Layer'), cape];

    this.root.position.set(0, NECK_HEIGHT, 0);
    orbit.parent!.add(this.root);
    for (const name of PARTS) {
      if (name !== 'body') this.parts[name].quaternion.identity();
    }
    this.root.add(bodyPivot);
    model.updateMatrixWorld(true);
    for (const name of PARTS) {
      if (name !== 'body') this.root.attach(this.parts[name]);
    }
    for (const node of torso) bodyPivot.attach(node);

    this.compile();
  }

  private compile(): void {
    const files: CemFile[] = [variablesSource, idleSource, equipmentSource, movementSource].map(
      (source) => JSON.parse(source) as CemFile,
    );
    const { models } = JSON.parse(playerSource) as { models: CemFile[] };

    for (const file of [...files, ...models]) {
      for (const block of file.animations ?? []) {
        for (const [name, source] of Object.entries(block)) {
          this.program.push({
            target: this.scope.slot(name),
            evaluate: this.scope.compile(String(source)),
          });
        }
      }
    }
  }

  update(state: EntityState): void {
    this.setInputs(state);
    this.setVanillaPose(state);

    const { values } = this.scope;
    for (const step of this.program) {
      const value = step.evaluate();
      values[step.target] = Number.isFinite(value) ? value : 0;
    }

    this.blendArm('right_arm', state.armPose);
    this.blendArm('left_arm', state.offArmPose);
    this.applyPose();
  }

  private blendArm(arm: PartName, { rx, ry, rz, weight }: ArmOverride): void {
    for (const [key, angle] of Object.entries({ rx, ry, rz })) {
      const current = this.scope.get(`${arm}.${key}`);
      this.scope.set(`${arm}.${key}`, current + (angle - current) * weight);
    }
  }

  private setInputs(state: EntityState): void {
    const scope = this.scope;
    scope.set('id', 7);
    scope.set('age', state.age);
    scope.set('frame_time', state.frameTime);
    scope.set('frame_counter', state.frame);
    scope.set('head_yaw', state.headYaw);
    scope.set('head_pitch', state.headPitch);
    scope.set('swing_progress', state.swingProgress);
    scope.set('is_on_ground', true);
    scope.set('is_right_handed', true);
    scope.set('is_holding_item_right', state.heldItemId !== '');
    scope.set('is_swinging_right_arm', state.swingProgress > 0);
    scope.set('is_holding_item_left', state.offhandItemId !== '');
    scope.set('is_swinging_left_arm', state.blocking);
    scope.set('is_using_item', state.blocking);
    scope.set('is_blocking', state.blocking);
    scope.strings.set('SelectedItem.id', state.heldItemId);
    scope.strings.set('equipment.offhand', state.offhandItemId);
  }

  // What vanilla HumanoidModel would set; the CEM files read it to detect the current action.
  private setVanillaPose(state: EntityState): void {
    const pose: Record<string, number> = {};
    for (const name of [...PARTS, 'root']) {
      const pivot = PIVOTS[name as PartName] ?? [0, 0, 0];
      TRANSFORM_KEYS.forEach((key, i) => {
        pose[`${name}.${key}`] = i < 3 ? pivot[i] : i < 6 ? 0 : 1;
      });
    }

    const pitch = (state.headPitch * Math.PI) / 180;
    const yaw = (state.headYaw * Math.PI) / 180;
    pose['head.rx'] = pitch;
    pose['head.ry'] = yaw;

    if (state.heldItemId) pose['right_arm.rx'] = -Math.PI / 10;

    if (state.offhandItemId) pose['left_arm.rx'] = -Math.PI / 10;
    if (state.blocking) {
      pose['left_arm.rx'] = -0.9424779;
      pose['left_arm.ry'] = Math.PI / 6;
    }

    const swing = state.swingProgress;
    if (swing > 0) {
      const twist = Math.sin(Math.sqrt(swing) * Math.PI * 2) * 0.2;
      pose['body.ry'] = twist;
      pose['right_arm.tx'] = -Math.cos(twist) * 5;
      pose['right_arm.tz'] = Math.sin(twist) * 5;
      pose['left_arm.tx'] = Math.cos(twist) * 5;
      pose['left_arm.tz'] = -Math.sin(twist) * 5;
      pose['left_arm.rx'] += twist;
      pose['left_arm.ry'] += twist;

      const eased = 1 - (1 - swing) ** 4;
      const lift = Math.sin(swing * Math.PI) * -(pitch - 0.7) * 0.75;
      pose['right_arm.rx'] -= Math.sin(eased * Math.PI) * 1.2 + lift;
      pose['right_arm.ry'] += twist * 3;
      pose['right_arm.rz'] -= Math.sin(swing * Math.PI) * 0.4;
    }

    for (const [name, value] of Object.entries(pose)) this.scope.set(name, value);
  }

  private applyPose(): void {
    const read = (name: string) => this.scope.get(name);
    const apply = (node: Object3D, name: string, height: number) => {
      node.position.set(-read(`${name}.tx`) / 16, height - read(`${name}.ty`) / 16, read(`${name}.tz`) / 16);
      node.rotation.set(-read(`${name}.rx`), -read(`${name}.ry`), read(`${name}.rz`), 'ZYX');
      node.scale.set(read(`${name}.sx`), read(`${name}.sy`), read(`${name}.sz`));
    };

    apply(this.root, 'root', NECK_HEIGHT);
    for (const name of PARTS) apply(this.parts[name], name, 0);
  }
}
