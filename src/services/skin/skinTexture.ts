import { normalizeTextureUrl } from '@/lib/skin-rendering/skin-rendering';

// Mojang hands out http URLs, which the macOS webview refuses to fetch.
export async function downloadTexture(url: string): Promise<ArrayBuffer> {
  const response = await fetch(normalizeTextureUrl(url));
  if (!response.ok) throw new Error(`Skin download failed (${response.status})`);
  return response.arrayBuffer();
}

/** Slim arms are 3 pixels wide, which leaves the right arm's last two columns empty. */
export function isSlimSkin(rgba: Uint8ClampedArray, width: number, height: number): boolean {
  if (width !== 64 || height !== 64) return false;
  for (let y = 20; y < 32; y++) {
    for (let x = 54; x < 56; x++) {
      if (rgba[(y * width + x) * 4 + 3] !== 0) return false;
    }
  }
  return true;
}

/** Reads a skin's size and arm model. Returns null if it is not an image. */
export async function inspectSkin(png: ArrayBuffer): Promise<{ width: number; height: number; variant: 'classic' | 'slim' } | null> {
  try {
    const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    return { width: canvas.width, height: canvas.height, variant: isSlimSkin(data, canvas.width, canvas.height) ? 'slim' : 'classic' };
  } catch {
    return null;
  }
}

/** Why Mojang rejected a change, as a toast key. */
export function skinErrorKey(error: unknown): 'rateLimited' | 'sessionExpired' | 'changeFailed' {
  const text = String(error);
  if (/\b429\b|rate limit/i.test(text)) return 'rateLimited';
  if (/\b401\b|unauthorized/i.test(text)) return 'sessionExpired';
  return 'changeFailed';
}
