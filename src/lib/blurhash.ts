import { GetObjectCommand } from '@aws-sdk/client-s3';
import { encode } from 'blurhash';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { env } from '../config/env.js';
import { getS3Client } from './r2.js';

const MAX_SAMPLE_DIM = 32;
const MAX_FETCH_BYTES = 10 * 1024 * 1024;

interface DecodedRgba {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

function decodeImageBuffer(buf: Buffer): DecodedRgba | null {
  if (buf.length < 8) return null;

  // PNG magic bytes: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    try {
      const parsed = PNG.sync.read(buf);
      if (parsed.width > 0 && parsed.height > 0 && parsed.data.length >= parsed.width * parsed.height * 4) {
        return {
          width: parsed.width,
          height: parsed.height,
          data: new Uint8ClampedArray(parsed.data.buffer, parsed.data.byteOffset, parsed.width * parsed.height * 4),
        };
      }
    } catch {
      return null;
    }
  }

  // JPEG SOI marker: FF D8
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    try {
      const parsed = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true });
      if (parsed.width > 0 && parsed.height > 0 && parsed.data.length >= parsed.width * parsed.height * 4) {
        return {
          width: parsed.width,
          height: parsed.height,
          data: new Uint8ClampedArray(parsed.data.buffer, parsed.data.byteOffset, parsed.width * parsed.height * 4),
        };
      }
    } catch {
      return null;
    }
  }

  return null;
}

function downsampleRgba(src: DecodedRgba): DecodedRgba {
  const { width, height, data } = src;
  if (width <= MAX_SAMPLE_DIM && height <= MAX_SAMPLE_DIM) {
    return src;
  }

  const scale = Math.min(MAX_SAMPLE_DIM / width, MAX_SAMPLE_DIM / height);
  const dstW = Math.max(1, Math.round(width * scale));
  const dstH = Math.max(1, Math.round(height * scale));
  const out = new Uint8ClampedArray(dstW * dstH * 4);

  for (let y = 0; y < dstH; y++) {
    const srcY = Math.min(height - 1, Math.floor((y * height) / dstH));
    for (let x = 0; x < dstW; x++) {
      const srcX = Math.min(width - 1, Math.floor((x * width) / dstW));
      const srcIdx = (srcY * width + srcX) * 4;
      const dstIdx = (y * dstW + x) * 4;
      out[dstIdx] = data[srcIdx];
      out[dstIdx + 1] = data[srcIdx + 1];
      out[dstIdx + 2] = data[srcIdx + 2];
      out[dstIdx + 3] = data[srcIdx + 3];
    }
  }

  return { width: dstW, height: dstH, data: out };
}

/**
 * Encodes a PNG or JPEG image buffer into a compact 4x3 blurhash string.
 * Returns null cleanly for unsupported or unreadable buffers.
 */
export function computeBlurhashFromBuffer(buf: Buffer): string | null {
  try {
    const decoded = decodeImageBuffer(buf);
    if (!decoded) return null;
    const sampled = downsampleRgba(decoded);
    return encode(sampled.data, sampled.width, sampled.height, 4, 3);
  } catch {
    return null;
  }
}

/**
 * Downloads an image from R2/S3 by objectKey and computes its blurhash best-effort.
 */
export async function computeBlurhashForObjectKey(objectKey: string): Promise<string | null> {
  if (!objectKey) return null;
  try {
    const s3 = getS3Client();
    const res = await s3.send(
      new GetObjectCommand({
        Bucket: env.R2_BUCKET,
        Key: objectKey,
      })
    );
    const body = res?.Body;
    if (!body) return null;

    let buf: Buffer;
    if (typeof (body as any).transformToByteArray === 'function') {
      const bytes: Uint8Array = await (body as any).transformToByteArray();
      if (bytes.byteLength > MAX_FETCH_BYTES) return null;
      buf = Buffer.from(bytes);
    } else if (Symbol.asyncIterator in Object(body)) {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of body as AsyncIterable<Uint8Array>) {
        total += chunk.byteLength;
        if (total > MAX_FETCH_BYTES) return null;
        chunks.push(Buffer.from(chunk));
      }
      buf = Buffer.concat(chunks);
    } else {
      return null;
    }

    return computeBlurhashFromBuffer(buf);
  } catch {
    return null;
  }
}
