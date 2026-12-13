// Builds meshes from Java Edition item models, placed like vanilla does in the hands or on the head.

import {
  BufferGeometry,
  Color,
  Euler,
  Float32BufferAttribute,
  FrontSide,
  Group,
  MathUtils,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  NearestFilter,
  Quaternion,
  RepeatWrapping,
  SRGBColorSpace,
  TextureLoader,
  Vector3,
} from 'three';
import type { Texture } from 'three';

type Vec3 = [number, number, number];
type Face = 'north' | 'south' | 'east' | 'west' | 'up' | 'down';

interface ItemModel {
  textures: Record<string, { file: string; frametime: number }>;
  elements: {
    from: Vec3;
    to: Vec3;
    rotation?: { origin: Vec3; axis?: 'x' | 'y' | 'z'; angle?: number; x?: number; y?: number; z?: number };
    faces: Partial<Record<Face, { uv: [number, number, number, number]; rotation?: number; texture: string }>>;
  }[];
  display: { rotation?: Vec3; translation?: Vec3; scale?: Vec3 };
}

const MODELS = import.meta.glob<ItemModel>('@/assets/props/*.json', { eager: true, import: 'default' });
const TEXTURES = import.meta.glob<string>('@/assets/props/*.png', {
  eager: true,
  import: 'default',
  query: '?url',
});

export function propTextureUrl(file: string): string {
  const entry = Object.entries(TEXTURES).find(([path]) => path.endsWith(`/${file}`));
  if (!entry) throw new Error(`Missing prop texture ${file}`);
  return entry[1];
}

export function loadPixelTexture(file: string, onLoad?: (texture: Texture) => void): Texture {
  const texture = new TextureLoader().load(propTextureUrl(file), onLoad);
  texture.colorSpace = SRGBColorSpace;
  texture.magFilter = NearestFilter;
  texture.minFilter = NearestFilter;
  texture.generateMipmaps = false;
  return texture;
}

// Corners as seen from outside: top left, bottom left, bottom right, top right.
const CORNERS: Record<Face, [number, number, number][]> = {
  north: [[1, 1, 0], [1, 0, 0], [0, 0, 0], [0, 1, 0]],
  south: [[0, 1, 1], [0, 0, 1], [1, 0, 1], [1, 1, 1]],
  west: [[0, 1, 0], [0, 0, 0], [0, 0, 1], [0, 1, 1]],
  east: [[1, 1, 1], [1, 0, 1], [1, 0, 0], [1, 1, 0]],
  up: [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]],
  down: [[0, 0, 1], [0, 0, 0], [1, 0, 0], [1, 0, 1]],
};

const SHADE: Record<Face, number> = { up: 1, down: 0.5, north: 0.8, south: 0.8, east: 0.6, west: 0.6 };

interface AnimatedTexture {
  texture: Texture;
  frametime: number;
  frames: number;
}

export interface HeldItem {
  mesh: Group;
  /** Rolls only: move from the hand to between the lips, or re-centre it to fly on its own. */
  place: (where: 'hand' | 'mouth' | 'thrown') => void;
  /** Grows or fades the item around its grip, to bring it in or out smoothly. */
  show: (scale: number, opacity?: number) => void;
  tick: (age: number) => void;
}

function buildGeometry(model: ItemModel, textureKey: string): BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const color = new Color();
  const vertex = new Vector3();
  const rotation = new Quaternion();

  for (const element of model.elements) {
    const turn = element.rotation;
    const origin = new Vector3(...(turn?.origin ?? [0, 0, 0])).divideScalar(16);
    rotation.identity();
    if (turn) {
      const angle = (axis: 'x' | 'y' | 'z') =>
        MathUtils.degToRad(turn.axis === axis ? (turn.angle ?? 0) : (turn[axis] ?? 0));
      rotation.setFromEuler(new Euler(angle('x'), angle('y'), angle('z'), 'ZYX'));
    }

    for (const [name, face] of Object.entries(element.faces) as [Face, NonNullable<ItemModel['elements'][number]['faces'][Face]>][]) {
      if (face.texture !== `#${textureKey}`) continue;

      const [u1, v1, u2, v2] = face.uv;
      const faceUvs = [[u1, v1], [u1, v2], [u2, v2], [u2, v1]];
      const shift = (face.rotation ?? 0) / 90;
      const first = positions.length / 3;
      color.setRGB(SHADE[name], SHADE[name], SHADE[name], SRGBColorSpace);

      CORNERS[name].forEach((corner, i) => {
        vertex
          .set(
            (corner[0] ? element.to : element.from)[0] / 16,
            (corner[1] ? element.to : element.from)[1] / 16,
            (corner[2] ? element.to : element.from)[2] / 16,
          )
          .sub(origin)
          .applyQuaternion(rotation)
          .add(origin);
        positions.push(vertex.x, vertex.y, vertex.z);
        const [u, v] = faceUvs[(i + shift) % 4];
        uvs.push(u / 16, 1 - v / 16);
        colors.push(color.r, color.g, color.b);
      });
      indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
    }
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  return geometry;
}

export type ItemSlot = 'right' | 'left' | 'head';

function placementMatrix(display: ItemModel['display'], slot: ItemSlot): Matrix4 {
  const side = slot === 'left' ? -1 : 1;
  const [rx, ry, rz] = (display.rotation ?? [0, 0, 0]).map(MathUtils.degToRad);
  const [tx, ty, tz] = (display.translation ?? [0, 0, 0]).map((value) => value / 16);
  const [sx, sy, sz] = display.scale ?? [1, 1, 1];

  const matrix = new Matrix4().makeRotationZ(Math.PI);
  if (slot === 'head') {
    matrix
      .multiply(new Matrix4().makeTranslation(0, -0.25, 0))
      .multiply(new Matrix4().makeRotationY(Math.PI))
      .multiply(new Matrix4().makeScale(0.625, -0.625, -0.625))
      .multiply(new Matrix4().makeTranslation(tx, ty, tz));
  } else {
    matrix
      .multiply(new Matrix4().makeRotationX(-Math.PI / 2))
      .multiply(new Matrix4().makeRotationY(Math.PI))
      .multiply(new Matrix4().makeTranslation(side / 16 + side * tx, 2 / 16 + ty, -10 / 16 + tz));
  }

  return matrix
    .multiply(new Matrix4().makeRotationFromEuler(new Euler(rx, side * ry, side * rz, 'XYZ')))
    .multiply(new Matrix4().makeScale(sx, sy, sz))
    .multiply(new Matrix4().makeTranslation(-0.5, -0.5, -0.5));
}

// Mouth end of the Verdelumbre roll models, in hand space.
const ROLL_END = new Vector3(0.061, -0.566, -0.046);

export const ROLL_CENTER = new Vector3(0.061, -0.566, -0.17);

// Where each slot's item scales from, in the space of the part that holds it.
const GRIPS: Record<ItemSlot, Vector3> = {
  right: new Vector3(1 / 16, -9 / 16, 0),
  left: new Vector3(-1 / 16, -9 / 16, 0),
  head: new Vector3(0, 0.25, 0),
};

const cache = new Map<string, HeldItem>();

export function getHeldItem(name: string, slot: ItemSlot = 'right'): HeldItem {
  const cached = cache.get(`${slot}:${name}`);
  if (cached) return cached;

  const entry = Object.entries(MODELS).find(([path]) => path.endsWith(`/${name}.json`));
  if (!entry) throw new Error(`Missing prop model ${name}`);
  const model = entry[1];

  const group = new Group();
  group.matrixAutoUpdate = false;
  const inHand = placementMatrix(model.display, slot);
  group.matrix.copy(inHand);

  // Head space: the roll's near end lands on the lips and it grows forward from there.
  const inMouth = new Matrix4()
    .makeTranslation(0, 0.085, -0.25)
    .multiply(new Matrix4().makeScale(1.6, 1.6, 1.6))
    .multiply(new Matrix4().makeTranslation(-ROLL_END.x, -ROLL_END.y, -ROLL_END.z))
    .multiply(inHand);

  const thrown = new Matrix4()
    .makeScale(2.4, 2.4, 2.4)
    .multiply(new Matrix4().makeTranslation(-ROLL_CENTER.x, -ROLL_CENTER.y, -ROLL_CENTER.z))
    .multiply(inHand);
  const matrices = { hand: inHand, mouth: inMouth, thrown };

  const materials: MeshBasicMaterial[] = [];
  const grip = GRIPS[slot];
  let where: keyof typeof matrices = 'hand';
  let size = 1;
  const applyMatrix = () => {
    group.matrix
      .makeTranslation(grip.x, grip.y, grip.z)
      .scale(new Vector3(size, size, size))
      .multiply(new Matrix4().makeTranslation(-grip.x, -grip.y, -grip.z))
      .multiply(matrices[where]);
    group.matrixWorldNeedsUpdate = true;
  };

  const animated: AnimatedTexture[] = [];
  for (const [key, { file, frametime }] of Object.entries(model.textures)) {
    const texture = loadPixelTexture(file, (loaded) => {
      if (!frametime) return;
      const image = loaded.image as HTMLImageElement;
      const frames = Math.max(1, Math.round(image.height / image.width));
      loaded.wrapT = RepeatWrapping;
      loaded.repeat.set(1, 1 / frames);
      animated.push({ texture: loaded, frametime, frames });
    });
    const material = new MeshBasicMaterial({
      map: texture,
      vertexColors: true,
      alphaTest: 0.1,
      transparent: true,
      side: FrontSide,
      toneMapped: false,
    });
    materials.push(material);
    group.add(new Mesh(buildGeometry(model, key), material));
  }

  const item: HeldItem = {
    mesh: group,
    place: (value) => {
      where = value;
      applyMatrix();
    },
    show: (scale, opacity = 1) => {
      size = Math.max(scale, 0.001);
      for (const material of materials) material.opacity = opacity;
      applyMatrix();
    },
    tick: (age) => {
      for (const { texture, frametime, frames } of animated) {
        const frame = Math.floor(age / frametime) % frames;
        texture.offset.y = 1 - (frame + 1) / frames;
      }
    },
  };
  cache.set(`${slot}:${name}`, item);
  return item;
}
