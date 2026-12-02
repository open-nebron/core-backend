import { describe, it, expect } from 'vitest';
import { PNG } from 'pngjs';
import { computeBlurhashFromBuffer } from '../../src/lib/blurhash.js';

describe('computeBlurhashFromBuffer', () => {
  it('encodes a valid PNG image buffer into a blurhash string', () => {
    const png = new PNG({ width: 16, height: 12 });
    for (let y = 0; y < png.height; y++) {
      for (let x = 0; x < png.width; x++) {
        const idx = (png.width * y + x) << 2;
        png.data[idx] = Math.round((x / png.width) * 255);
        png.data[idx + 1] = Math.round((y / png.height) * 255);
        png.data[idx + 2] = 128;
        png.data[idx + 3] = 255;
      }
    }
    const buf = PNG.sync.write(png);
    const hash = computeBlurhashFromBuffer(buf);
    expect(typeof hash).toBe('string');
    expect(hash!.length).toBeGreaterThanOrEqual(6);
  });

  it('returns null gracefully on non-image or truncated buffers', () => {
    expect(computeBlurhashFromBuffer(Buffer.from('not-an-image'))).toBeNull();
    expect(computeBlurhashFromBuffer(Buffer.alloc(2))).toBeNull();
  });
});
