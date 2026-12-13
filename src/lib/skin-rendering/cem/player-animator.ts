// Scripts what the "player" is doing; the CEM rig turns that into poses.

import { Group, Vector3 } from 'three';
import type { Object3D } from 'three';

import { Armor } from './armor';
import { getHeldItem, ROLL_CENTER } from './held-item';
import type { HeldItem } from './held-item';
import { PlayerRig } from './player-rig';
import type { ArmOverride } from './player-rig';
import { SmokeParticles } from './smoke';
import { Tree } from './tree';

const SWING_SECONDS = 0.3;
const ITEMS = {
  axe: 'minecraft:netherite_axe',
  sword: 'minecraft:iron_sword',
  shield: 'minecraft:shield',
  roll: 'minecraft:paper',
};
const MOUTH_POSE = { rx: -1.68, ry: -0.55, rz: 0 };
const WIND_UP_POSE = { rx: -3.5, ry: 0.35, rz: 0.2 };
/** Reaching over the shoulder, to draw or put away gear. */
const BACK_POSE = { rx: -3.5, ry: 0.35, rz: 0.2 };
const OFF_BACK_POSE = { rx: -3.5, ry: -0.35, rz: -0.2 };
/** Reaching into a hip pocket. */
const POCKET_POSE = { rx: 0.45, ry: 0, rz: 0.3 };
const RELEASE_POSE = { rx: -1.1, ry: -0.3, rz: 0 };
/** Side-on, so the tree and the swinging arm are both visible. */
const CHOPPING_TURN = 1.25;
const FLIGHT_SECONDS = 1.6;

type Script = Generator<void, void, void>;
type ArmAngles = typeof MOUTH_POSE;
type Hand = 'right' | 'left';

const easeOutBack = (t: number) => 1 + 2.7 * (t - 1) ** 3 + 1.7 * (t - 1) ** 2;
const easeInOut = (t: number) => t * t * (3 - 2 * t);

interface Props {
  smoke: SmokeParticles;
  armor: Armor;
  tree: Tree;
}

export class PlayerAnimator {
  private readonly rig: PlayerRig;
  private readonly props: Props | null = null;
  private readonly script: Script | null;

  private time = 0;
  private delta = 0;
  private frame = 0;
  private swingProgress = 0;
  private swinging = false;
  private blocking = false;
  private heldItemId = '';
  private held: HeldItem | null = null;
  private offhandItemId = '';
  private offhand: HeldItem | null = null;
  private yaw = 0;
  private pitch = 0;
  private targetYaw = 0;
  private targetPitch = 0;
  private turn = 0;
  private readonly facing: number;
  private armTarget: ArmAngles | null = null;
  private armSpeed = 9;
  private readonly armPose = { ...MOUTH_POSE, weight: 0 };
  private offArmTarget: ArmAngles | null = null;
  private readonly offArmPose = { ...MOUTH_POSE, weight: 0 };
  private flying: { pivot: Group; item: HeldItem; velocity: Vector3; left: number } | null = null;

  private readonly mouth = new Vector3();
  private readonly forward = new Vector3();

  constructor(
    private readonly model: Object3D,
    scripted: boolean,
  ) {
    this.facing = model.rotation.y;
    this.rig = new PlayerRig(model);
    if (scripted) {
      this.props = { smoke: new SmokeParticles(), armor: new Armor(this.rig), tree: new Tree() };
      model.add(this.props.smoke.group);
      this.rig.root.parent!.add(this.props.tree.group);
      this.props.tree.group.position.set(0, this.rig.root.position.y, -0.95);
    }
    this.script = scripted ? this.run() : null;
    // Lets the CEM smoothing variables settle so the first visible frame is already at rest.
    for (let i = 0; i < 30; i++) this.step(1 / 30, false);
  }

  swing(): void {
    if (this.swinging || this.armTarget) return;
    this.swinging = true;
    this.swingProgress = 0;
  }

  update(delta: number): void {
    if (delta > 0) this.step(Math.min(delta, 0.05), true);
  }

  dispose(): void {
    this.hold(null);
    this.holdOffhand(null);
    this.land();
    this.props?.smoke.dispose();
    this.props?.armor.dispose();
    this.props?.tree.dispose();
    this.model.rotation.y = this.facing;
  }

  private step(delta: number, scripted: boolean): void {
    this.delta = delta;
    this.time += delta;
    this.frame++;
    if (scripted) this.script?.next();

    if (this.swinging) {
      this.swingProgress += delta / SWING_SECONDS;
      if (this.swingProgress >= 1) {
        this.swinging = false;
        this.swingProgress = 0;
      }
    }

    const ease = Math.min(1, delta * 5);
    this.yaw += (this.targetYaw - this.yaw) * ease;
    this.pitch += (this.targetPitch - this.pitch) * ease;
    this.model.rotation.y += (this.facing + this.turn - this.model.rotation.y) * ease;
    this.moveArm(this.armPose, this.armTarget, delta * this.armSpeed);
    this.moveArm(this.offArmPose, this.offArmTarget, delta * 9);

    const age = 100 + this.time * 20;
    this.rig.update({
      age,
      frameTime: delta,
      frame: this.frame,
      headYaw: this.yaw,
      headPitch: this.pitch,
      swingProgress: this.swingProgress,
      heldItemId: this.heldItemId,
      offhandItemId: this.offhandItemId,
      blocking: this.blocking,
      armPose: this.armPose,
      offArmPose: this.offArmPose,
    });

    this.held?.tick(age);
    this.placeRoll();
    this.fly(delta);
    this.props?.smoke.update(delta);
    this.props?.tree.update(delta);
  }

  private moveArm(pose: ArmOverride, target: ArmAngles | null, step: number): void {
    const blend = Math.min(1, step);
    if (target) {
      // Snap the angles while the override is still invisible, then ease between poses.
      const angleBlend = pose.weight < 0.02 ? 1 : blend;
      pose.rx += (target.rx - pose.rx) * angleBlend;
      pose.ry += (target.ry - pose.ry) * angleBlend;
      pose.rz += (target.rz - pose.rz) * angleBlend;
    }
    pose.weight += (Number(target !== null) - pose.weight) * blend;
  }

  private hold(prop: string | null, itemId = ''): void {
    this.held?.mesh.removeFromParent();
    this.held?.place('hand');
    this.held?.show(1);
    this.held = prop ? getHeldItem(prop) : null;
    this.heldItemId = prop ? itemId : '';
    if (this.held) this.rig.parts.right_arm.add(this.held.mesh);
  }

  private holdOffhand(prop: string | null, itemId = ''): void {
    this.offhand?.mesh.removeFromParent();
    this.offhand?.show(1);
    this.offhand = prop ? getHeldItem(prop, 'left') : null;
    this.offhandItemId = prop ? itemId : '';
    if (this.offhand) this.rig.parts.left_arm.add(this.offhand.mesh);
  }

  private placeRoll(): void {
    if (!this.held || this.heldItemId !== ITEMS.roll) return;
    const inMouth = this.armTarget === MOUTH_POSE && this.armPose.weight > 0.8;
    const parent = inMouth ? this.rig.parts.head : this.rig.parts.right_arm;
    if (this.held.mesh.parent !== parent) parent.add(this.held.mesh);
    this.held.place(inMouth ? 'mouth' : 'hand');
  }

  private throwHeld(): void {
    const item = this.held;
    if (!item) return;

    const space = this.rig.root.parent!;
    const pivot = new Group();
    const arm = this.rig.parts.right_arm;
    arm.updateWorldMatrix(true, false);
    pivot.position.copy(ROLL_CENTER).applyMatrix4(arm.matrixWorld);
    space.worldToLocal(pivot.position);

    this.held = null;
    this.heldItemId = '';
    item.place('thrown');
    pivot.add(item.mesh);
    space.add(pivot);
    this.flying = { pivot, item, velocity: new Vector3(1.7, 3.4, -2.2), left: FLIGHT_SECONDS };
  }

  private fly(delta: number): void {
    if (!this.flying) return;
    const { pivot, velocity } = this.flying;
    velocity.y -= 5.5 * delta;
    pivot.position.addScaledVector(velocity, delta);
    pivot.rotation.x += 14 * delta;
    pivot.rotation.z += 9 * delta;
    this.flying.left -= delta;
    if (this.frame % 3 === 0) this.trail(pivot);
    if (this.flying.left <= 0) this.land();
  }

  // Leaves smoke behind the thrown roll so the eye can follow it.
  private trail(pivot: Object3D): void {
    pivot.updateWorldMatrix(true, false);
    this.model.updateWorldMatrix(true, false);
    this.model.worldToLocal(pivot.getWorldPosition(this.mouth));
    this.props!.smoke.spawn(this.mouth, this.forward.set(0, 0.4, 0));
  }

  private land(): void {
    if (!this.flying) return;
    this.flying.item.mesh.removeFromParent();
    this.flying.item.place('hand');
    this.flying.pivot.removeFromParent();
    this.flying = null;
  }

  private look(yaw: number, pitch: number): void {
    this.targetYaw = yaw;
    this.targetPitch = pitch;
  }

  private *wait(seconds: number): Script {
    for (let left = seconds; left > 0; left -= this.delta) yield;
  }

  private *animate(seconds: number, apply: (t: number) => void): Script {
    for (let time = 0; time < seconds; time += this.delta) {
      apply(time / seconds);
      yield;
    }
    apply(1);
  }

  private reach(hand: Hand, pose: ArmAngles | null): void {
    if (hand === 'right') this.armTarget = pose;
    else this.offArmTarget = pose;
  }

  // The hand goes to where the item is kept, and comes back with it.
  private *equip(hand: Hand, prop: string, itemId: string, from?: ArmAngles): Script {
    this.reach(hand, from ?? (hand === 'right' ? BACK_POSE : OFF_BACK_POSE));
    yield* this.wait(0.35);
    if (hand === 'right') this.hold(prop, itemId);
    else this.holdOffhand(prop, itemId);
    const item = (hand === 'right' ? this.held : this.offhand)!;
    item.show(0);
    yield* this.animate(0.25, (t) => item.show(easeOutBack(t)));
    this.reach(hand, null);
    yield* this.wait(0.35);
  }

  private *stow(hand: Hand, to?: ArmAngles): Script {
    const item = hand === 'right' ? this.held : this.offhand;
    if (!item) return;

    this.reach(hand, to ?? (hand === 'right' ? BACK_POSE : OFF_BACK_POSE));
    yield* this.wait(0.35);
    yield* this.animate(0.2, (t) => item.show(1 - easeInOut(t)));
    if (hand === 'right') this.hold(null);
    else this.holdOffhand(null);
    this.reach(hand, null);
    yield* this.wait(0.3);
  }

  private *run(): Script {
    for (let round = 0; ; round++) {
      yield* this.idle(round === 0 ? 2 : 4);
      yield* this.lookAround();
      yield* this.chopTree();
      yield* this.idle(1.5);
      yield* this.gearUp();
      yield* this.fight();
      yield* this.gearDown();
      yield* this.idle(1.5);
      yield* this.smokeRoll();
    }
  }

  private *idle(seconds: number): Script {
    for (let left = seconds; left > 0; ) {
      const pause = 1.2 + Math.random() * 1.6;
      this.look((Math.random() - 0.5) * 30, (Math.random() - 0.4) * 12);
      yield* this.wait(pause);
      left -= pause;
    }
    this.look(0, 0);
  }

  private *lookAround(): Script {
    const side = Math.random() < 0.5 ? 1 : -1;
    this.look(55 * side, 4);
    yield* this.wait(1.4);
    this.look(-55 * side, -6);
    yield* this.wait(1.6);
    this.look(0, 0);
    yield* this.wait(0.5);
  }

  private *chopTree(): Script {
    const { tree } = this.props!;
    this.look(0, 8);
    yield* this.equip('right', 'netherite_axe', ITEMS.axe);
    yield* this.wait(0.4);

    this.turn = CHOPPING_TURN;
    tree.grow(-this.rig.root.position.y);
    yield* this.wait(0.8);

    for (const pitch of [16, 42]) {
      this.look(0, pitch);
      yield* this.wait(0.3);
      for (let hit = 1; hit <= 5; hit++) {
        this.swing();
        yield* this.wait(SWING_SECONDS / 2);
        if (hit < 5) tree.damage(hit / 5);
        else tree.breakTop();
        yield* this.wait(0.3);
      }
    }

    this.look(0, 0);
    yield* this.wait(0.7);
    this.turn = 0;
    yield* this.stow('right');
  }

  private *gearUp(): Script {
    const { armor } = this.props!;
    for (const [piece, pitch] of [['feet', 40], ['legs', 32], ['chest', 20], ['helmet', -8]] as const) {
      this.look(0, pitch);
      yield* this.wait(0.45);
      armor.wear(piece);
      yield* this.animate(0.5, (t) => armor.setPresence(piece, easeInOut(t)));
      yield* this.wait(0.15);
    }
    this.look(30, 10);
    yield* this.wait(0.9);
    this.look(-30, 10);
    yield* this.wait(0.9);
    this.look(0, 0);
  }

  private *gearDown(): Script {
    const { armor } = this.props!;
    for (const [piece, pitch] of [['helmet', -8], ['chest', 20], ['legs', 32], ['feet', 40]] as const) {
      this.look(0, pitch);
      yield* this.wait(0.25);
      yield* this.animate(0.45, (t) => armor.setPresence(piece, 1 - easeInOut(t)));
      armor.takeOff(piece);
    }
    this.look(0, 0);
  }

  private *fight(): Script {
    yield* this.equip('left', 'shield', ITEMS.shield);
    yield* this.equip('right', 'iron_knight_sword', ITEMS.sword);
    yield* this.wait(0.4);
    this.blocking = true;
    yield* this.wait(1.8);
    this.blocking = false;
    yield* this.wait(0.3);
    for (let i = 0; i < 3; i++) {
      this.swing();
      yield* this.wait(0.5);
    }
    this.look(35, 0);
    yield* this.wait(1);
    this.look(0, 0);
    yield* this.stow('right');
    yield* this.stow('left');
  }

  private *smokeRoll(): Script {
    this.look(0, 12);
    yield* this.equip('right', 'rollo_0', ITEMS.roll, POCKET_POSE);
    yield* this.wait(0.6);

    for (let puff = 1; puff <= 3; puff++) {
      this.look(0, 0);
      this.armTarget = MOUTH_POSE;
      yield* this.wait(0.35);
      this.hold(`rollo_${puff}`, ITEMS.roll);
      yield* this.wait(1.5);
      this.armTarget = null;
      yield* this.wait(0.45);

      this.look((Math.random() - 0.5) * 24, -16);
      yield* this.wait(0.3);
      yield* this.exhale(1.1);
      yield* this.wait(0.9);
    }

    yield* this.flickAway();
  }

  private *flickAway(): Script {
    this.hold('rollo_4', ITEMS.roll);
    this.look(0, 20);
    yield* this.wait(1.1);

    this.look(0, -4);
    this.armTarget = WIND_UP_POSE;
    yield* this.wait(0.45);
    this.armSpeed = 28;
    this.armTarget = RELEASE_POSE;
    yield* this.wait(0.09);
    this.throwHeld();
    yield* this.wait(0.2);
    this.armSpeed = 9;
    this.look(-45, -12);
    this.armTarget = null;
    yield* this.wait(1.3);
    this.look(0, 0);
  }

  private *exhale(seconds: number): Script {
    for (let left = seconds, owed = 0; left > 0; left -= this.delta) {
      for (owed += this.delta * 22; owed >= 1; owed--) this.puff();
      yield;
    }
  }

  private puff(): void {
    const head = this.rig.parts.head;
    head.updateWorldMatrix(true, false);
    this.model.updateWorldMatrix(true, false);

    this.model.worldToLocal(head.localToWorld(this.mouth.set(0, 0.09, -0.29)));
    this.model.worldToLocal(head.localToWorld(this.forward.set(0, 0.03, -1.29)));
    this.props!.smoke.spawn(this.mouth, this.forward.sub(this.mouth).normalize());
  }
}
