import { expect, test } from 'vitest';
import { isSlimSkin, skinErrorKey } from '../src/services/skin/skinTexture';

const skin = (height: number, alpha: number) => new Uint8ClampedArray(64 * height * 4).fill(alpha);

test('an empty strip beside the right arm means slim arms', () => {
  const slim = skin(64, 255);
  for (let y = 20; y < 32; y++) for (let x = 54; x < 56; x++) slim[(y * 64 + x) * 4 + 3] = 0;
  expect(isSlimSkin(slim, 64, 64)).toBe(true);
  expect(isSlimSkin(skin(64, 255), 64, 64)).toBe(false);
  expect(isSlimSkin(skin(32, 0), 64, 32)).toBe(false);
});

test('Mojang errors arrive as plain strings and still get their own message', () => {
  expect(skinErrorKey('Rate limit exceeded (429). Try later')).toBe('rateLimited');
  expect(skinErrorKey('Unauthorized (401)')).toBe('sessionExpired');
  expect(skinErrorKey(new Error('401'))).toBe('sessionExpired');
  expect(skinErrorKey('Bad request (400)')).toBe('changeFailed');
});
