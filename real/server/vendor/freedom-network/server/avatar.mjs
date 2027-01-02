import crypto from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";

const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
const maxAvatarBytes = 2 * 1024 * 1024;
const generated = new Map();

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, body) {
  const name = Buffer.from(type, "ascii");
  const chunk = Buffer.alloc(12 + body.length);
  chunk.writeUInt32BE(body.length, 0);
  name.copy(chunk, 4);
  body.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + body.length)), 8 + body.length);
  return chunk;
}

function defaultAvatar(accountId) {
  const cached = generated.get(accountId);
  if (cached) return cached;

  const hash = crypto.createHash("sha256").update(accountId).digest();
  const size = 160;
  const raw = Buffer.alloc(size * (1 + size * 4));
  const colors = [
    [49, 91, 194], [17, 130, 117], [165, 70, 112],
    [146, 89, 31], [100, 79, 177], [44, 113, 157],
  ];
  const foreground = colors[hash[15] % colors.length];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const gx = Math.floor((x - 20) / 24);
      const gy = Math.floor((y - 20) / 24);
      const inGrid = gx >= 0 && gx < 5 && gy >= 0 && gy < 5;
      const filled = inGrid && (hash[gy * 3 + Math.min(gx, 4 - gx)] & 1) !== 0;
      const color = filled ? foreground : [235, 240, 248];
      const offset = y * (1 + size * 4) + 1 + x * 4;
      raw[offset] = color[0];
      raw[offset + 1] = color[1];
      raw[offset + 2] = color[2];
      raw[offset + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 8-bit RGBA
  ihdr[9] = 6;
  const image = Buffer.concat([
    pngSignature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  if (generated.size >= 256) generated.delete(generated.keys().next().value);
  generated.set(accountId, image);
  return image;
}

export function avatarPng(dataDir, accountId) {
  // The account ID is validated at the route before it becomes a file name.
  const file = path.join(dataDir, "avatars", `${accountId}.png`);
  try {
    const info = statSync(file);
    if (info.isFile() && info.size >= 33 && info.size <= maxAvatarBytes) {
      const image = readFileSync(file);
      if (image.subarray(0, 8).equals(pngSignature) &&
          image.toString("ascii", 12, 16) === "IHDR" &&
          image.readUInt32BE(16) > 0 && image.readUInt32BE(16) <= 1024 &&
          image.readUInt32BE(20) > 0 && image.readUInt32BE(20) <= 1024) return image;
    }
  } catch (err) {
    if (err.code !== "ENOENT") console.warn("[AVATAR] invalid user image:", err.code || err.message);
  }
  return defaultAvatar(accountId);
}
