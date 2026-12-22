import { crc32 } from "node:zlib";

export const MAX_STICKER_BYTES = 5 * 1024 * 1024;
const MAX_DIMENSION = 2048;
const MAX_FRAMES = 300;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

export interface StickerMedia {
  ext: "png" | "jpg" | "gif" | "webp";
  mime: string;
  width: number;
  height: number;
  frames: number;
  animated: boolean;
  thumbnail?: Buffer;
}

function invalid(): never {
  throw new Error("Unsupported or invalid image format (PNG, JPG, GIF or WebP required)");
}

function dimensions(width: number, height: number) {
  if (!width || !height || width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw new Error("Sticker dimensions must be within 2048×2048");
  }
  return { width, height };
}

function countFrame(count: number): number {
  if (count >= MAX_FRAMES) throw new Error("Sticker exceeds 300 frames");
  return count + 1;
}

function png(buffer: Buffer) {
  if (buffer.length < 33 || buffer.readUInt32BE(8) !== 13 || buffer.toString("latin1", 12, 16) !== "IHDR") invalid();
  const size = dimensions(buffer.readUInt32BE(16), buffer.readUInt32BE(20));
  let declared = 0;
  let actual = 0;
  let hasData = false;
  const chunks: Buffer[] = [PNG_SIGNATURE];
  for (let offset = 8; offset + 12 <= buffer.length;) {
    const length = buffer.readUInt32BE(offset);
    const end = offset + length + 12;
    const start = offset + 8;
    if (end > buffer.length || crc32(buffer.subarray(offset + 4, end - 4)) !== buffer.readUInt32BE(end - 4)) invalid();
    const kind = buffer.toString("latin1", offset + 4, start);
    if (kind === "acTL") {
      if (length !== 8 || declared || hasData) invalid();
      declared = buffer.readUInt32BE(start);
      if (!declared || declared > MAX_FRAMES) throw new Error("Sticker exceeds 300 frames");
    } else if (kind === "fcTL") {
      if (!declared || length !== 26) invalid();
      const frame = dimensions(buffer.readUInt32BE(start + 4), buffer.readUInt32BE(start + 8));
      if (frame.width + buffer.readUInt32BE(start + 12) > size.width || frame.height + buffer.readUInt32BE(start + 16) > size.height) invalid();
      actual = countFrame(actual);
    } else if (kind === "fdAT") {
      if (!actual || !hasData || length < 4) invalid();
    } else {
      chunks.push(buffer.subarray(offset, end));
      if (kind === "IDAT") hasData = true;
      if (kind === "IEND") {
        if (!hasData || length || actual !== declared || end !== buffer.length) invalid();
        return { ...size, frames: declared || 1, animated: !!declared, thumbnail: declared ? Buffer.concat(chunks) : undefined };
      }
    }
    offset = end;
  }
  return invalid();
}

function gif(buffer: Buffer) {
  if (buffer.length < 14) invalid();
  const size = dimensions(buffer.readUInt16LE(6), buffer.readUInt16LE(8));
  const paletteBytes = (packed: number) => packed & 128 ? 3 << ((packed & 7) + 1) : 0;
  const blocksEnd = (start: number) => {
    for (let i = start; i < buffer.length;) {
      const length = buffer[i]!;
      if (!length) return i + 1;
      i += length + 1;
    }
    return invalid();
  };
  const headerEnd = 13 + paletteBytes(buffer[10]!);
  let frames = 0;
  let firstEnd = 0;
  for (let offset = headerEnd; offset < buffer.length;) {
    const kind = buffer[offset];
    if (kind === 0x3b && frames && offset === buffer.length - 1) {
      const animated = frames > 1;
      return { ...size, frames, animated, thumbnail: animated ? Buffer.concat([buffer.subarray(0, firstEnd), Buffer.of(0x3b)]) : undefined };
    }
    if (kind === 0x21) {
      offset = blocksEnd(offset + 2);
      continue;
    }
    if (kind !== 0x2c || offset + 11 > buffer.length) invalid();
    const frame = dimensions(buffer.readUInt16LE(offset + 5), buffer.readUInt16LE(offset + 7));
    if (frame.width + buffer.readUInt16LE(offset + 1) > size.width || frame.height + buffer.readUInt16LE(offset + 3) > size.height) invalid();
    offset = blocksEnd(offset + 11 + paletteBytes(buffer[offset + 9]!));
    frames = countFrame(frames);
    if (frames === 1) firstEnd = offset;
  }
  return invalid();
}

function webpFrameSize(type: string, data: Buffer) {
  if (type === "VP8 " && data.length >= 10 && (data[0]! & 1) === 0 && data.readUIntLE(3, 3) === 0x2a019d) {
    return dimensions(data.readUInt16LE(6) & 0x3fff, data.readUInt16LE(8) & 0x3fff);
  }
  if (type === "VP8L" && data.length >= 5 && data[0] === 0x2f) {
    const bits = data.readUInt32LE(1);
    return dimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  return invalid();
}

function webp(buffer: Buffer) {
  if (buffer.readUInt32LE(4) !== buffer.length - 8) invalid();
  const chunks = function* (body: Buffer) {
    let offset = 0;
    while (offset + 8 <= body.length) {
      const length = body.readUInt32LE(offset + 4);
      const end = offset + 8 + length;
      const paddedEnd = end + (length & 1);
      if (paddedEnd > body.length) invalid();
      yield { type: body.toString("latin1", offset, offset + 4), data: body.subarray(offset + 8, end), raw: body.subarray(offset, paddedEnd) };
      offset = paddedEnd;
    }
    if (offset !== body.length) invalid();
  };
  let canvas: ReturnType<typeof dimensions> | undefined;
  let hasAnimationFlag = false;
  let animated = false;
  let frames = 0;
  let image: ReturnType<typeof dimensions> | undefined;
  let thumbnail: Buffer | undefined;
  for (const { type, data } of chunks(buffer.subarray(12))) {
    if (type === "VP8X") {
      if (canvas || image || data.length !== 10) invalid();
      canvas = dimensions(data.readUIntLE(4, 3) + 1, data.readUIntLE(7, 3) + 1);
      hasAnimationFlag = !!(data[0]! & 2);
    } else if (type === "ANIM") {
      if (!hasAnimationFlag || animated || data.length !== 6) invalid();
      animated = true;
    } else if (type === "ANMF") {
      if (!animated || !canvas || data.length < 16) invalid();
      const frame = dimensions(data.readUIntLE(6, 3) + 1, data.readUIntLE(9, 3) + 1);
      if (frame.width + data.readUIntLE(0, 3) * 2 > canvas.width || frame.height + data.readUIntLE(3, 3) * 2 > canvas.height) invalid();
      let bitmap = false;
      let alpha = false;
      const rasterChunks: Buffer[] = [];
      for (const inner of chunks(data.subarray(16))) {
        if (inner.type === "ALPH" && !bitmap && !alpha) alpha = true;
        else {
          if (bitmap || (alpha && inner.type !== "VP8 ")) invalid();
          const size = webpFrameSize(inner.type, inner.data);
          if (size.width !== frame.width || size.height !== frame.height) invalid();
          bitmap = true;
        }
        rasterChunks.push(inner.raw);
      }
      if (!bitmap) invalid();
      frames = countFrame(frames);
      if (frames === 1) {
        const header = Buffer.from("RIFF\0\0\0\0WEBP", "latin1");
        if (alpha) {
          const extended = Buffer.alloc(18);
          extended.write("VP8X");
          extended.writeUInt32LE(10, 4);
          extended[8] = 16;
          extended.writeUIntLE(frame.width - 1, 12, 3);
          extended.writeUIntLE(frame.height - 1, 15, 3);
          rasterChunks.unshift(extended);
        }
        thumbnail = Buffer.concat([header, ...rasterChunks]);
        thumbnail.writeUInt32LE(thumbnail.length - 8, 4);
      }
    } else if (type === "VP8 " || type === "VP8L") {
      if (image || hasAnimationFlag) invalid();
      image = webpFrameSize(type, data);
    }
  }
  if (animated && frames && canvas) return { ...canvas, frames, animated, thumbnail };
  if (!hasAnimationFlag && image && (!canvas || (canvas.width === image.width && canvas.height === image.height))) {
    return { ...image, frames: 1, animated: false };
  }
  return invalid();
}

function jpeg(buffer: Buffer) {
  let size: ReturnType<typeof dimensions> | undefined;
  let scanning = false;
  let offset = 2;
  while (offset < buffer.length) {
    if (scanning) {
      offset = buffer.indexOf(0xff, offset);
      if (offset < 0) break;
    }
    if (buffer[offset++] !== 0xff) invalid();
    while (buffer[offset] === 0xff) offset += 1;
    const marker = buffer[offset++];
    if (scanning && (marker === 0 || (marker !== undefined && marker >= 0xd0 && marker <= 0xd7))) continue;
    if (marker === 0xd9 && scanning && size && offset === buffer.length) return { ...size, frames: 1, animated: false };
    scanning = false;
    if (marker === undefined || offset + 2 > buffer.length || marker < 0xc0 || marker === 0xd8) invalid();
    const length = buffer.readUInt16BE(offset);
    if (length < 2 || offset + length > buffer.length) invalid();
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (size || length < 8) invalid();
      size = dimensions(buffer.readUInt16BE(offset + 5), buffer.readUInt16BE(offset + 3));
    }
    if (marker === 0xda) {
      if (!size || length < 6) invalid();
      scanning = true;
    }
    offset += length;
  }
  return invalid();
}

export function inspectStickerMedia(buffer: Buffer): StickerMedia {
  if (buffer.length > MAX_STICKER_BYTES) throw new Error("Sticker exceeds 5 MB");
  if (buffer.length < 12) invalid();
  if (buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return { ext: "png", mime: "image/png", ...png(buffer) };
  if (buffer.readUInt16BE(0) === 0xffd8) return { ext: "jpg", mime: "image/jpeg", ...jpeg(buffer) };
  const signature = buffer.toString("latin1", 0, 6);
  if (signature === "GIF87a" || signature === "GIF89a") return { ext: "gif", mime: "image/gif", ...gif(buffer) };
  if (buffer.toString("latin1", 0, 4) === "RIFF" && buffer.toString("latin1", 8, 12) === "WEBP") {
    return { ext: "webp", mime: "image/webp", ...webp(buffer) };
  }
  if (buffer.toString("utf8", 0, 512).trimStart().startsWith("<")) {
    throw new Error("SVG, XML and HTML stickers are forbidden");
  }
  return invalid();
}
