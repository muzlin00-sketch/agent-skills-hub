// dsh-session-log: read/write DSH session logs without breaking the container.
//
// WHY THIS EXISTS
// The session log is not "a zstd file". It is a concatenated-frame container
// with two invariants that live only in the DSH reader
// (@deepseek-ai/dsh-session-persistence-jsonl):
//
//   1. frame 0 must decode to EXACTLY one newline-terminated header line
//      (assertIndependentHeaderFrame: indexOf(10) === length - 1)
//   2. the file must not end in a torn frame
//
// A hand-rolled single-frame rewrite satisfies neither, and the failure is
// silent and delayed: the app looks fine, then every read of THAT conversation
// throws "first frame is not exactly one header line". For an IM channel the
// conversation is permanently bound to that session, so it becomes "the bot
// never answers" - with no crash and no log. That is exactly what happened on
// 2026-10-22.
//
// So this module owns the container rules once. Every tool that touches a
// session log goes through it, and writes are verified by decoding them back
// with the same strictness the reader applies.

import { readFileSync, writeFileSync, renameSync, copyFileSync, existsSync } from "node:fs";
import zlib from "node:zlib";

const ZSTD_MAGIC = 0xfd2fb528;

/** Locate complete frames without decompressing blocks (mirrors scanZstdFrames). */
export function scanFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`invalid frame magic at byte ${offset}`);
    }
    offset += 4;
    if (offset === buffer.length) return { frames, tornStart: start };

    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) throw new Error(`reserved frame-header bit at byte ${offset - 1}`);

    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remaining = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remaining) return { frames, tornStart: start };
    offset += remaining;

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) throw new Error(`reserved block type at byte ${offset - 3}`);
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return { frames };
}

/** Decode one complete frame (node only decodes the first, so slice per frame). */
function decodeFrame(buffer, frame) {
  return zlib.zstdDecompressSync(buffer.subarray(frame.start, frame.end));
}

/**
 * Read a session log the way DSH does: split into frames, concatenate plaintext.
 * Throws if the container is corrupt, so callers cannot silently accept damage.
 */
export function readSessionLog(path) {
  const buffer = readFileSync(path);
  const { frames, tornStart } = scanFrames(buffer);
  if (tornStart !== undefined) {
    throw new Error(`torn physical tail starting at byte ${tornStart} (not a complete frame)`);
  }
  const chunks = frames.map((frame) => decodeFrame(buffer, frame));
  const plaintext = Buffer.concat(chunks);
  const text = plaintext.toString("utf8");
  const lines = text.split("\n");
  const trailing = lines.length > 0 && lines[lines.length - 1] === "";
  if (trailing) lines.pop();
  return { lines, frames: frames.length, plaintextBytes: plaintext.length, text };
}

/** Check the header-frame invariant the reader enforces. */
export function checkHeaderFrame(path) {
  const buffer = readFileSync(path);
  const { frames, tornStart } = scanFrames(buffer);
  if (tornStart !== undefined) return { ok: false, reason: `torn tail at byte ${tornStart}` };
  if (frames.length === 0) return { ok: false, reason: "no frames" };
  const first = decodeFrame(buffer, frames[0]);
  if (first.length === 0 || first.indexOf(10) !== first.length - 1) {
    const newlines = first.reduce((n, byte) => n + (byte === 10 ? 1 : 0), 0);
    return {
      ok: false,
      reason: `frame 0 is not exactly one header line (${first.length} bytes, ${newlines} newline(s))`,
    };
  }
  return { ok: true, frames: frames.length };
}

/**
 * Serialise a session log to a VALID container.
 *
 * The header goes in its own frame; every event line goes in a second frame.
 * Events may span frames freely (the scanner buffers fragments across writes),
 * but splitting them keeps the file small and readable if it ever needs repair.
 */
export function writeSessionLog(path, lines, { level = 10 } = {}) {
  if (lines.length < 1) throw new Error("a session log needs at least a header line");
  const header = lines[0];
  if (header.includes("\n")) throw new Error("header line must not contain a newline");
  JSON.parse(header); // the header must be JSON; fail here, not inside the app

  // NOTE: the zstd parameter is ZSTD_c_compressionLevel, not `level` -
  // passing `level` throws "level is not a valid zstd parameter".
  const compress = (value) =>
    zlib.zstdCompressSync(Buffer.from(value, "utf8"), {
      params: { [zlib.constants.ZSTD_c_compressionLevel]: level },
    });
  const parts = [compress(header + "\n")];
  if (lines.length > 1) parts.push(compress(lines.slice(1).join("\n") + "\n"));
  const buffer = Buffer.concat(parts);

  const tmp = path + ".dshsession-tmp";
  writeFileSync(tmp, buffer);

  // verify BEFORE replacing: decode with the same rules the reader uses
  const check = checkHeaderFrame(tmp);
  if (!check.ok) throw new Error(`refusing to write: ${check.reason}`);
  const back = readSessionLog(tmp);
  if (back.lines.length !== lines.length) {
    throw new Error(`refusing to write: line count changed (${lines.length} -> ${back.lines.length})`);
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (back.lines[i] !== lines[i]) throw new Error(`refusing to write: line ${i + 1} differs`);
  }
  renameSync(tmp, path);
  return { frames: check.frames, bytes: buffer.length };
}

/** Rewrite only the header's agentPreset, keeping every other byte of the log. */
export function setSessionPreset(path, preset, { backup = true } = {}) {
  const before = readSessionLog(path);
  const header = JSON.parse(before.lines[0]);
  const old = header.agentPreset ?? null;
  header.agentPreset = preset;
  const lines = before.lines.slice();
  lines[0] = JSON.stringify(header);

  if (backup) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const target = `${path}.bak-${stamp}-preset`;
    if (!existsSync(target)) copyFileSync(path, target);
  }
  const result = writeSessionLog(path, lines);
  const after = readSessionLog(path);
  return {
    old,
    new: JSON.parse(after.lines[0]).agentPreset,
    lines: after.lines.length,
    frames: result.frames,
    bytes: result.bytes,
    tailIdentical: after.lines.slice(1).every((line, i) => line === before.lines[i + 1]),
  };
}
