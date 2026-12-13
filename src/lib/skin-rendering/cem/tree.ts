// The oak logs the player chops: block, crack stages and break particles.

import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Vector3 } from 'three';
import type { Texture } from 'three';

import { loadPixelTexture } from './held-item';

const SIZE = 0.62;
const CRACK_STAGES = 10;
const DEBRIS_PER_LOG = 18;

interface Debris {
  mesh: Mesh;
  velocity: Vector3;
  left: number;
}

export class Tree {
  readonly group = new Group();
  private readonly logs: Mesh[] = [];
  private readonly crack: Mesh;
  private readonly debris: Debris[] = [];
  private readonly textures: Texture[];
  private readonly materials: MeshBasicMaterial[];
  private readonly crackMaterial: MeshBasicMaterial;
  private readonly box = new BoxGeometry(SIZE, SIZE, SIZE);
  private readonly chip = new BoxGeometry(0.08, 0.08, 0.08);
  private readonly cracks: Texture[];
  private grown = 0;

  constructor() {
    const side = loadPixelTexture('log_side.png');
    const top = loadPixelTexture('log_top.png');
    this.cracks = Array.from({ length: CRACK_STAGES }, (_, i) => loadPixelTexture(`crack_${i}.png`));
    this.textures = [side, top, ...this.cracks];

    const face = (map: Texture, shade: number) => {
      const material = new MeshBasicMaterial({ map, toneMapped: false });
      material.color.setScalar(shade);
      return material;
    };
    // Box face order: +x, -x, +y, -y, +z, -z.
    this.materials = [face(side, 0.35), face(side, 0.35), face(top, 1), face(top, 0.2), face(side, 0.6), face(side, 0.6)];

    this.crackMaterial = new MeshBasicMaterial({
      map: this.cracks[0],
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    });
    this.crack = new Mesh(this.box, this.crackMaterial);
    this.crack.scale.setScalar(1.01);
  }

  /** Stacks two logs from the ground up. */
  grow(groundY: number): void {
    this.clear();
    this.grown = 0;
    for (let i = 0; i < 2; i++) {
      const log = new Mesh(this.box, this.materials);
      log.position.y = groundY + SIZE * (i + 0.5);
      this.logs.push(log);
      this.group.add(log);
    }
    this.group.scale.setScalar(1);
    for (const log of this.logs) log.scale.setScalar(0.01);
  }

  /** Progress 0..1 of breaking the top log. */
  damage(progress: number): void {
    const log = this.logs[this.logs.length - 1];
    if (!log) return;

    const stage = Math.min(CRACK_STAGES - 1, Math.floor(progress * CRACK_STAGES));
    this.crackMaterial.map = this.cracks[stage];
    this.crack.position.copy(log.position);
    this.group.add(this.crack);
    this.spray(log.position, 3);
  }

  breakTop(): void {
    const log = this.logs.pop();
    if (!log) return;

    log.removeFromParent();
    this.crack.removeFromParent();
    this.spray(log.position, DEBRIS_PER_LOG);
  }

  update(delta: number): void {
    if (this.logs.length && this.grown < 1) {
      this.grown = Math.min(1, this.grown + delta * 4);
      for (const log of this.logs) log.scale.setScalar(this.grown);
    }

    for (let i = this.debris.length - 1; i >= 0; i--) {
      const piece = this.debris[i];
      piece.left -= delta;
      piece.velocity.y -= 7 * delta;
      piece.mesh.position.addScaledVector(piece.velocity, delta);
      if (piece.left <= 0) {
        piece.mesh.removeFromParent();
        this.debris.splice(i, 1);
      }
    }
  }

  clear(): void {
    this.crack.removeFromParent();
    this.logs.splice(0).forEach((log) => log.removeFromParent());
    this.debris.splice(0).forEach((piece) => piece.mesh.removeFromParent());
  }

  dispose(): void {
    this.clear();
    this.group.removeFromParent();
    this.box.dispose();
    this.chip.dispose();
    [...this.materials, this.crackMaterial].forEach((material) => material.dispose());
    this.textures.forEach((texture) => texture.dispose());
  }

  private spray(origin: Vector3, count: number): void {
    for (let i = 0; i < count; i++) {
      const mesh = new Mesh(this.chip, this.materials[0]);
      const offset = () => (Math.random() - 0.5) * SIZE;
      mesh.position.set(origin.x + offset(), origin.y + offset(), origin.z + offset());
      const velocity = new Vector3(offset() * 3, Math.random() * 2, offset() * 3);
      this.group.add(mesh);
      this.debris.push({ mesh, velocity, left: 0.35 + Math.random() * 0.35 });
    }
  }
}
