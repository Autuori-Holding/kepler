// Pictures going into a whiteboard and pictures coming out of it, with what the browser already has.
import { toSvg } from './boardExport';
import type { BoardElement } from './boardModel';

const LONGEST_SIDE = 1280;

/** Shrinks a picture and returns it inside a data address, with the size to draw it at. */
export async function shrink(file: Blob): Promise<{ src: string; w: number; h: number }> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, LONGEST_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const shown = Math.min(1, 480 / canvas.width);
  return { src: canvas.toDataURL('image/webp', 0.85), w: Math.round(canvas.width * shown), h: Math.round(canvas.height * shown) };
}

function save(blob: Blob, name: string): void {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export async function exportPage(elements: BoardElement[], page: string, name: string, kind: 'png' | 'svg'): Promise<void> {
  const { svg, width, height } = toSvg(elements, page);
  const picture = new Blob([svg], { type: 'image/svg+xml' });
  if (kind === 'svg') return save(picture, `${name}.svg`);
  const address = URL.createObjectURL(picture);
  try {
    const image = new Image();
    image.src = address;
    await image.decode();
    // Twice the size for sharp text, within what a canvas can hold.
    const scale = Math.min(2, 8000 / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
    const png = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/png'));
    if (!png) throw new Error('This drawing is too large for a PNG. Export it as SVG.');
    save(png, `${name}.png`);
  } finally {
    URL.revokeObjectURL(address);
  }
}
