// Regression tests for the session-log container tool.
//
// The point of these tests is not "the happy path works". It is:
//   1. a broken container is DETECTED (not silently accepted), and
//   2. the exact bug we shipped once - a single-frame rewrite - is reproduced
//      deliberately and then repaired, proving the checker can tell the
//      difference between healthy and broken. A checker that passes everything
//      is worse than none.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";

import {
  checkHeaderFrame,
  readSessionLog,
  setSessionPreset,
  writeSessionLog,
} from "../lib/dsh-session-log.mjs";

const HEADER = JSON.stringify({ version: 4, id: "session-test", agentPreset: "standard", cwd: "C:\\x" });
const EVENTS = [
  JSON.stringify({ type: "turn/start", data: { n: 1 } }),
  JSON.stringify({ type: "assistant/message", data: { text: "hi" } }),
  JSON.stringify({ type: "turn/end", data: { n: 1 } }),
];

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL ${name}\n       ${error.message}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), "dsh-session-log-"));
const file = join(dir, "session.v4.jsonl.zstd");

// The container we shipped by accident: everything in ONE frame.
function writeBrokenSingleFrame(path, lines) {
  writeFileSync(path, zlib.zstdCompressSync(Buffer.from(lines.join("\n") + "\n", "utf8")));
  return path;
}

console.log("dsh-session-log");

test("detects the exact historical bug (single-frame rewrite)", () => {
  writeBrokenSingleFrame(file, [HEADER, ...EVENTS]);
  const result = checkHeaderFrame(file);
  assert.equal(result.ok, false, "a single-frame log must be reported broken");
  assert.match(result.reason, /not exactly one header line/);
});

test("still reads a broken container's payload (repair needs it)", () => {
  writeBrokenSingleFrame(file, [HEADER, ...EVENTS]);
  const log = readSessionLog(file);
  assert.equal(log.lines.length, 1 + EVENTS.length);
  assert.equal(log.lines[0], HEADER);
});

test("writes a container the strict reader accepts", () => {
  writeSessionLog(file, [HEADER, ...EVENTS]);
  const result = checkHeaderFrame(file);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.frames, 2, "header frame + event frame");
});

test("round-trips every line byte-for-byte", () => {
  writeSessionLog(file, [HEADER, ...EVENTS]);
  const log = readSessionLog(file);
  assert.deepEqual(log.lines, [HEADER, ...EVENTS]);
});

test("repairing a broken file yields the same lines", () => {
  writeBrokenSingleFrame(file, [HEADER, ...EVENTS]);
  const broken = readSessionLog(file);
  writeSessionLog(file, broken.lines);
  const fixed = readSessionLog(file);
  assert.deepEqual(fixed.lines, broken.lines);
  assert.equal(checkHeaderFrame(file).ok, true);
});

test("header frame carries exactly one newline", () => {
  writeSessionLog(file, [HEADER, ...EVENTS]);
  const buffer = readFileSync(file);
  const firstFrameEnd = (() => {
    // frame 0 ends where frame 1's magic begins
    const second = buffer.indexOf(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), 8);
    return second === -1 ? buffer.length : second;
  })();
  const plain = zlib.zstdDecompressSync(buffer.subarray(0, firstFrameEnd));
  assert.equal(plain[plain.length - 1], 10, "must end with a newline");
  assert.equal(plain.indexOf(10), plain.length - 1, "must contain exactly one newline");
});

test("set-preset changes only the header", () => {
  writeSessionLog(file, [HEADER, ...EVENTS]);
  const result = setSessionPreset(file, "feiyu");
  assert.equal(result.old, "standard");
  assert.equal(result.new, "feiyu");
  assert.equal(result.tailIdentical, true, "event lines must be untouched");
  const log = readSessionLog(file);
  assert.equal(JSON.parse(log.lines[0]).agentPreset, "feiyu");
  assert.deepEqual(log.lines.slice(1), EVENTS);
  assert.equal(checkHeaderFrame(file).ok, true, "result must stay valid");
});

test("refuses a header that is not JSON", () => {
  assert.throws(() => writeSessionLog(file, ["not json", ...EVENTS]), /JSON|Unexpected/);
});

test("refuses a header containing a newline", () => {
  assert.throws(() => writeSessionLog(file, [HEADER + "\nextra", ...EVENTS]), /must not contain a newline/);
});

test("detects a torn tail", () => {
  writeSessionLog(file, [HEADER, ...EVENTS]);
  const good = readFileSync(file);
  writeFileSync(file, good.subarray(0, good.length - 5)); // chop the last frame
  const result = checkHeaderFrame(file);
  assert.equal(result.ok, false);
  assert.match(result.reason, /torn/);
});

test("check on an empty file fails rather than passing", () => {
  writeFileSync(file, "");
  assert.equal(checkHeaderFrame(file).ok, false);
});

rmSync(dir, { recursive: true, force: true });

if (failures > 0) {
  console.log(`\n${failures} test(s) failed`);
  process.exit(1);
}
console.log("\nall session-log container tests passed");
