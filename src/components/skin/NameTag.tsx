import { forwardRef, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

// Screen pixels per Minecraft font pixel.
const SCALE = 2;

let fontRequest: Promise<HTMLImageElement> | null = null;

// The glyphs come from the game jar the launcher already downloaded.
function loadFont(): Promise<HTMLImageElement> {
  fontRequest ??= invoke<number[]>('get_minecraft_font')
    .then(bytes => new Promise<HTMLImageElement>((resolve, reject) => {
      const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
      const image = new Image();
      image.onload = () => { URL.revokeObjectURL(url); resolve(image); };
      image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Invalid font')); };
      image.src = url;
    }))
    .catch(error => { fontRequest = null; throw error; });
  return fontRequest;
}

/** Draws text the way the game does above a player: ascii.png glyphs, white, on 25% black. */
function draw(canvas: HTMLCanvasElement, font: HTMLImageElement, name: string): boolean {
  const cell = font.width / 16;
  const sheet = document.createElement('canvas');
  sheet.width = font.width;
  sheet.height = font.height;
  const reader = sheet.getContext('2d', { willReadFrequently: true });
  if (!reader) return false;
  reader.drawImage(font, 0, 0);

  const glyphs = [...name].map(character => {
    const code = character.charCodeAt(0) < 256 ? character.charCodeAt(0) : 63;
    const x = (code % 16) * cell;
    const y = Math.floor(code / 16) * cell;
    if (code === 32) return { x, y, width: 0, advance: 4 };
    const { data } = reader.getImageData(x, y, cell, cell);
    let width = 0;
    for (let column = cell - 1; column >= 0 && !width; column--) {
      for (let row = 0; row < cell; row++) {
        if (data[(row * cell + column) * 4 + 3] > 0) { width = column + 1; break; }
      }
    }
    return { x, y, width, advance: Math.round(width * 8 / cell) + 1 };
  });

  const width = glyphs.reduce((total, glyph) => total + glyph.advance, 0) + 1;
  const height = 10;
  const pixel = SCALE * Math.max(1, Math.round(window.devicePixelRatio || 1));
  canvas.width = width * pixel;
  canvas.height = height * pixel;
  canvas.style.width = `${width * SCALE}px`;
  canvas.style.height = `${height * SCALE}px`;

  const context = canvas.getContext('2d');
  if (!context) return false;
  context.imageSmoothingEnabled = false;
  context.fillStyle = 'rgba(0, 0, 0, 0.25)';
  context.fillRect(0, 0, canvas.width, canvas.height);
  let left = 1;
  for (const glyph of glyphs) {
    if (glyph.width) {
      context.drawImage(font, glyph.x, glyph.y, glyph.width, cell, left * pixel, pixel, (glyph.width * 8 / cell) * pixel, 8 * pixel);
    }
    left += glyph.advance;
  }
  return true;
}

/** Positioned by the preview's render loop, just above the model's head. */
export const NameTag = forwardRef<HTMLDivElement, { name: string; visible: boolean }>(({ name, visible }, ref) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void loadFont()
      .then(font => { if (!cancelled && canvasRef.current) setDrawn(draw(canvasRef.current, font, name)); })
      .catch(() => { if (!cancelled) setDrawn(false); });
    return () => { cancelled = true; };
  }, [name]);

  return (
    <div ref={ref} className="pointer-events-none absolute left-0 top-0 z-40" style={{ visibility: 'hidden' }}>
      <div role="img" aria-label={name} className={`transition-opacity duration-500 ${visible ? 'opacity-100' : 'opacity-0'}`}>
        <canvas ref={canvasRef} className={drawn ? 'block' : 'hidden'} style={{ imageRendering: 'pixelated' }} />
        {!drawn && <span className="font-minecraft block whitespace-nowrap bg-black/25 px-1 text-sm text-white">{name}</span>}
      </div>
    </div>
  );
});
NameTag.displayName = 'NameTag';
