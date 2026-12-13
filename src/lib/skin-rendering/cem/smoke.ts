// Minecraft's "poof" particle: same sprites, lifetime, drag and rise.

import { Group, Sprite, SpriteMaterial, Vector3 } from 'three';
import type { Texture } from 'three';

import { loadPixelTexture } from './held-item';

const POOL_SIZE = 48;
const TICK = 1 / 20;
const FRAMES = 8;

interface Particle {
  sprite: Sprite;
  velocity: Vector3;
  age: number;
  lifetime: number;
}

let frames: Texture[] | null = null;

export class SmokeParticles {
  readonly group = new Group();
  private readonly particles: Particle[] = [];
  private next = 0;
  private pending = 0;

  constructor() {
    frames ??= Array.from({ length: FRAMES }, (_, i) => loadPixelTexture(`smoke_${i}.png`));

    for (let i = 0; i < POOL_SIZE; i++) {
      const sprite = new Sprite(
        new SpriteMaterial({ map: frames[0], alphaTest: 0.1, toneMapped: false }),
      );
      sprite.visible = false;
      this.group.add(sprite);
      this.particles.push({ sprite, velocity: new Vector3(), age: 0, lifetime: 0 });
    }
  }

  // Velocity is in blocks per tick, as in the game.
  spawn(position: Vector3, direction: Vector3): void {
    const particle = this.particles[this.next];
    this.next = (this.next + 1) % POOL_SIZE;

    const jitter = () => (Math.random() - 0.5) * 0.012;
    particle.velocity
      .copy(direction)
      .multiplyScalar(0.02 + Math.random() * 0.025)
      .add(new Vector3(jitter(), jitter(), jitter()));
    particle.age = 0;
    particle.lifetime = Math.floor(16 / (Math.random() * 0.8 + 0.2)) / 2 + 2;
    particle.sprite.position.copy(position);
    particle.sprite.scale.setScalar(0.09 + Math.random() * 0.11);
    const shade = 0.65 + Math.random() * 0.3;
    particle.sprite.material.color.setScalar(shade);
    particle.sprite.material.map = frames![FRAMES - 1];
    particle.sprite.visible = true;
  }

  update(delta: number): void {
    this.pending += delta;
    const ticks = Math.floor(this.pending / TICK);
    this.pending -= ticks * TICK;

    for (let tick = 0; tick < ticks; tick++) {
      for (const particle of this.particles) {
        const { sprite, velocity } = particle;
        if (!sprite.visible) continue;

        if (++particle.age >= particle.lifetime) {
          sprite.visible = false;
          continue;
        }

        velocity.y += 0.0016;
        sprite.position.add(velocity);
        velocity.multiplyScalar(0.9);
        const stage = Math.min(FRAMES - 1, Math.floor((particle.age / particle.lifetime) * FRAMES));
        sprite.material.map = frames![FRAMES - 1 - stage];
      }
    }
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const { sprite } of this.particles) sprite.material.dispose();
  }
}
