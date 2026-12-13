// MythicArmor pieces, decoded from the resource pack into quads that follow the rig's parts.

import {
  BufferGeometry,
  Color,
  DoubleSide,
  Float32BufferAttribute,
  FrontSide,
  Mesh,
  MeshBasicMaterial,
  SRGBColorSpace,
  Vector3,
} from 'three';

import armorData from '@/assets/props/leather_armor.json';

import { getHeldItem, loadPixelTexture } from './held-item';
import type { PartName, PlayerRig } from './player-rig';

export type ArmorPiece = 'helmet' | 'chest' | 'legs' | 'feet';

interface Quad {
  part: string;
  texture: string;
  double: boolean;
  normal: number[];
  points: number[][];
  uvs: number[][];
}

const PIECES = armorData as Record<'chest' | 'legs' | 'feet', Quad[]>;

export class Armor {
  private readonly meshes: Partial<Record<ArmorPiece, Mesh[]>> = {};
  private readonly materials = new Map<string, MeshBasicMaterial>();

  constructor(private readonly rig: PlayerRig) {}

  wear(piece: ArmorPiece): void {
    if (piece === 'helmet') {
      this.rig.parts.head.add(getHeldItem('leather_helmet', 'head').mesh);
    } else {
      const meshes = (this.meshes[piece] ??= this.build(PIECES[piece]));
      for (const mesh of meshes) this.rig.parts[mesh.name as PartName].add(mesh);
    }
    this.setPresence(piece, 0);
  }

  /** 0 is floating away and invisible, 1 is fitted on the body. */
  setPresence(piece: ArmorPiece, presence: number): void {
    const scale = 1 + (1 - presence) * 0.6;
    const opacity = Math.min(1, presence * 1.4);

    if (piece === 'helmet') {
      getHeldItem('leather_helmet', 'head').show(scale, opacity);
      return;
    }

    const center = new Vector3();
    for (const mesh of this.meshes[piece] ?? []) {
      // Scale around the piece itself rather than around the joint it hangs from.
      mesh.geometry.boundingBox!.getCenter(center);
      mesh.scale.setScalar(scale);
      mesh.position.copy(center).multiplyScalar(1 - scale);
      (mesh.material as MeshBasicMaterial).opacity = opacity;
    }
  }

  takeOff(piece: ArmorPiece): void {
    if (piece === 'helmet') getHeldItem('leather_helmet', 'head').mesh.removeFromParent();
    else this.meshes[piece]?.forEach((mesh) => mesh.removeFromParent());
  }

  removeAll(): void {
    for (const piece of ['helmet', 'chest', 'legs', 'feet'] as const) this.takeOff(piece);
  }

  dispose(): void {
    this.removeAll();
    for (const meshes of Object.values(this.meshes)) meshes.forEach((mesh) => mesh.geometry.dispose());
    for (const material of this.materials.values()) {
      material.map?.dispose();
      material.dispose();
    }
  }

  // One mesh per body part and texture layer.
  private build(quads: Quad[]): Mesh[] {
    const groups = new Map<string, Quad[]>();
    for (const quad of quads) {
      const key = `${quad.part}|${quad.texture}|${quad.double}`;
      groups.set(key, [...(groups.get(key) ?? []), quad]);
    }

    const color = new Color();
    return [...groups.values()].map((group) => {
      const positions: number[] = [];
      const uvs: number[] = [];
      const colors: number[] = [];
      const indices: number[] = [];

      group.forEach((quad, i) => {
        const [x, y, z] = quad.normal;
        const shade = x * x * 0.6 + y * y * (y > 0 ? 1 : 0.5) + z * z * 0.8;
        color.setRGB(shade, shade, shade, SRGBColorSpace);
        quad.points.forEach((point, corner) => {
          positions.push(...point);
          uvs.push(...quad.uvs[corner]);
          colors.push(color.r, color.g, color.b);
        });
        const first = i * 4;
        indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
      });

      const geometry = new BufferGeometry();
      geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
      geometry.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
      geometry.setAttribute('color', new Float32BufferAttribute(colors, 3));
      geometry.setIndex(indices);
      geometry.computeBoundingBox();

      const mesh = new Mesh(geometry, this.material(group[0].texture, group[0].double));
      mesh.name = group[0].part;
      return mesh;
    });
  }

  private material(texture: string, double: boolean): MeshBasicMaterial {
    const key = `${texture}|${double}`;
    let material = this.materials.get(key);
    if (!material) {
      material = new MeshBasicMaterial({
        map: loadPixelTexture(texture),
        vertexColors: true,
        alphaTest: 0.1,
        transparent: true,
        side: double ? DoubleSide : FrontSide,
        toneMapped: false,
      });
      this.materials.set(key, material);
    }
    return material;
  }
}
