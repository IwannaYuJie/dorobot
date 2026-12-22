#!/usr/bin/env node
import sharp from "sharp";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { Resvg } = require("@resvg/resvg-js");

const SOURCE_PNG = path.join(root, "public/brand/doro_icon_a_classic_smug.png");
const ios = "ios-shell/Sources/Assets.xcassets";

function save(name, bytes) {
  const dest = path.join(root, name);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, bytes);
}

// Standard macOS ICNS PNG-backed OSType chunks (supported on macOS 10.7+ and iconutil).
const ICNS_CHUNKS = [
  { type: "icp4", size: 16 },
  { type: "icp5", size: 32 },
  { type: "ic11", size: 32 },
  { type: "icp6", size: 64 },
  { type: "ic12", size: 64 },
  { type: "ic07", size: 128 },
  { type: "ic13", size: 256 },
  { type: "ic08", size: 256 },
  { type: "ic14", size: 512 },
  { type: "ic09", size: 512 },
  { type: "ic10", size: 1024 },
];

function buildMacIconSvg(sourcePngBase64) {
  // 824x824 rounded-square tile inside a 1024x1024 transparent canvas (rx=230.4 in 1024 space -> 185.4px).
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <defs>
    <clipPath id="tile">
      <rect x="0" y="0" width="1024" height="1024" rx="230.4" ry="230.4" />
    </clipPath>
  </defs>
  <g transform="translate(100 100) scale(0.8046875)">
    <g clip-path="url(#tile)">
      <image href="data:image/png;base64,${sourcePngBase64}" x="0" y="0" width="1024" height="1024" preserveAspectRatio="xMidYMid meet" />
    </g>
  </g>
</svg>`;
}

function renderPng(svg, size) {
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: size },
    background: "rgba(0, 0, 0, 0)",
  });
  const png = Buffer.from(resvg.render().asPng());
  // Validate PNG signature & IHDR dimensions
  if (png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
    throw new Error(`Rendered ${size}px buffer is not a valid PNG`);
  }
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  if (w !== size || h !== size) {
    throw new Error(`Expected ${size}x${size} PNG, got ${w}x${h}`);
  }
  return png;
}

function packIcns(entries) {
  const chunkBuffers = entries.map(({ type, data }) => {
    const header = Buffer.alloc(8);
    header.write(type, 0, 4, "ascii");
    header.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([header, data]);
  });
  const totalSize = 8 + chunkBuffers.reduce((sum, buf) => sum + buf.length, 0);
  const fileHeader = Buffer.alloc(8);
  fileHeader.write("icns", 0, 4, "ascii");
  fileHeader.writeUInt32BE(totalSize, 4);
  return Buffer.concat([fileHeader, ...chunkBuffers]);
}

function verifyIcns(buffer) {
  if (buffer.subarray(0, 4).toString("ascii") !== "icns") {
    throw new Error("Invalid ICNS magic header");
  }
  const declared = buffer.readUInt32BE(4);
  if (declared !== buffer.length) {
    throw new Error(`ICNS size mismatch: header=${declared}, actual=${buffer.length}`);
  }
  let offset = 8;
  let count = 0;
  while (offset < buffer.length) {
    const tag = buffer.subarray(offset, offset + 4).toString("ascii");
    const len = buffer.readUInt32BE(offset + 4);
    if (len < 16 || offset + len > buffer.length) {
      throw new Error(`Corrupt ICNS chunk ${tag} at offset ${offset}`);
    }
    const payload = buffer.subarray(offset + 8, offset + len);
    if (payload.subarray(0, 4).toString("hex") !== "89504e47") {
      throw new Error(`ICNS chunk ${tag} is not a PNG payload`);
    }
    offset += len;
    count += 1;
  }
  if (count !== ICNS_CHUNKS.length) {
    throw new Error(`Expected ${ICNS_CHUNKS.length} ICNS chunks, found ${count}`);
  }
}

function webIconSvg(size, png) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">
  <title>DoroBot</title>
  <image width="${size}" height="${size}" href="data:image/png;base64,${png(size).toString("base64")}"/>
</svg>
`;
}

function packIco(sizes, png) {
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  const images = sizes.map((size, index) => {
    const data = renderPng(webIconSvg(size, png), size);
    const pos = 6 + index * 16;
    header[pos] = header[pos + 1] = size === 256 ? 0 : size;
    header.writeUInt16LE(1, pos + 4);
    header.writeUInt16LE(32, pos + 6);
    header.writeUInt32LE(data.length, pos + 8);
    header.writeUInt32LE(offset, pos + 12);
    offset += data.length;
    return data;
  });
  return Buffer.concat([header, ...images]);
}

async function scaled(source, sizes) {
  const cache = new Map([[1024, source]]);
  for (const size of new Set(sizes)) {
    if (size !== 1024) cache.set(size, await sharp(source).resize(size).png().toBuffer());
  }
  return (size) => cache.get(size);
}

const original = readFileSync(SOURCE_PNG);
if (original.readUInt32BE(16) !== 1024 || original.readUInt32BE(20) !== 1024 || original[25] !== 2) {
  throw new Error("Expected an opaque RGB 1024×1024 PNG for iOS");
}
const appSizes = [120, 152, 167, 180, 1024];
const windowsSizes = [256, 128, 64, 48, 32, 16];
const png = await scaled(original, [...appSizes, ...windowsSizes, 192, 288, 512]);
for (const size of appSizes) save(`${ios}/AppIcon.appiconset/AppIcon-${size}.png`, png(size));
for (const scale of [2, 3]) save(`${ios}/LaunchLogo.imageset/LaunchLogo@${scale}x.png`, png(96 * scale));
for (const size of [192, 512]) save(`public/app-icon-${size}.png`, png(size));
save("public/apple-touch-icon.png", png(180));
save("public/app-icon.svg", webIconSvg(192, png));
save("public/favicon.ico", packIco([48, 32, 16], png));
save("build/icon.ico", packIco(windowsSizes, png));

const svg = buildMacIconSvg(original.toString("base64"));
save("build/icon.svg", svg + "\n");
const desktop = renderPng(svg, 1024);
for (const file of ["build/icon-1024.png", "build/doro-icon-1024.png", "electron/resources/app-icon.png", "electron/resources/doro-app-icon.png"]) {
  save(file, desktop);
}
const mac = await scaled(desktop, ICNS_CHUNKS.map(({ size }) => size));
for (const size of [16, 32, 64, 128, 256, 512]) {
  save(`build/icon.iconset/icon_${size}x${size}.png`, mac(size));
  save(`build/icon.iconset/icon_${size}x${size}@2x.png`, mac(size * 2));
}
const icns = packIcns(ICNS_CHUNKS.map(({ type, size }) => ({ type, data: mac(size) })));
verifyIcns(icns);
for (const file of ["build/icon.icns", "build/doro-icon.icns"]) save(file, icns);
