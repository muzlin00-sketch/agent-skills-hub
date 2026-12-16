#!/usr/bin/env node
// dsh-session-log - inspect and safely modify DSH session logs.
//
// See lib/dsh-session-log.mjs for WHY the container rules matter. Short version:
// a single-frame rewrite looks fine and silently makes a conversation
// unreadable, which for an IM-bound session means "the bot never answers".
//
// Usage:
//   dsh-session-log.mjs check <session.v4.jsonl.zstd> [...more]
//   dsh-session-log.mjs header <session.v4.jsonl.zstd>
//   dsh-session-log.mjs repair <session.v4.jsonl.zstd> [--dry-run]
//   dsh-session-log.mjs set-preset <session.v4.jsonl.zstd> <preset> [--dry-run]
//
// Exit codes: 0 ok, 1 invalid input or unhealthy log, 2 refused/unsafe operation.

import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import {
  checkHeaderFrame,
  readSessionLog,
  setSessionPreset,
  writeSessionLog,
} from "./lib/dsh-session-log.mjs";

const USAGE = `Usage: dsh-session-log <command> [options]
dsh-session-log - inspect and safely modify DSH session logs

  check <file...>          verify the frame container (exit 1 if unhealthy)
  header <file>            print the header line as JSON
  repair <file>            rewrite a broken container into a valid one
  set-preset <file> <name> rewrite the header's agentPreset only

Options
  --dry-run                report what would change, write nothing
  --no-backup              skip the .bak-* copy (set-preset/repair)

Every write is verified by decoding it back with the reader's own rules before
the original file is replaced.`;

function parseArgs(argv) {
  const positional = [];
  const flags = new Set();
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") flags.add("help");
    else if (arg.startsWith("--")) flags.add(arg.slice(2));
    else positional.push(arg);
  }
  return { positional, flags };
}

const LOG_NAME = "session.v4.jsonl.zstd";

/** Recursively collect session logs; layout is sessions/<workspace>/<session>/<log>. */
function collect(dir, files, depth = 0) {
  if (depth > 3) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collect(full, files, depth + 1);
    else if (entry.name === LOG_NAME) files.push(full);
  }
}

/** Expand directories to their session log files so `check <dir>` works too. */
function resolveTargets(values) {
  const files = [];
  for (const value of values) {
    if (!existsSync(value)) throw new Error(`no such file: ${value}`);
    const info = statSync(value);
    if (info.isDirectory()) {
      const found = [];
      collect(value, found);
      if (found.length === 0) throw new Error(`no ${LOG_NAME} under ${value}`);
      files.push(...found);
    } else {
      files.push(value);
    }
  }
  return files;
}

function cmdCheck(files) {
  let bad = 0;
  for (const file of files) {
    const result = checkHeaderFrame(file);
    if (result.ok) {
      let extra = "";
      try {
        const log = readSessionLog(file);
        const header = JSON.parse(log.lines[0]);
        extra = `  preset=${header.agentPreset ?? "-"}  lines=${log.lines.length}`;
      } catch (error) {
        extra = `  (body unreadable: ${error.message})`;
      }
      console.log(`OK    ${basename(file)}  frames=${result.frames}${extra}`);
    } else {
      bad += 1;
      console.log(`BROKEN ${basename(file)}  ${result.reason}`);
    }
  }
  return bad === 0 ? 0 : 1;
}

function cmdHeader(file) {
  const log = readSessionLog(file);
  console.log(JSON.stringify(JSON.parse(log.lines[0]), null, 2));
  console.error(`frames=${log.frames} lines=${log.lines.length}`);
  return 0;
}

function cmdRepair(file, flags) {
  const check = checkHeaderFrame(file);
  if (check.ok) {
    console.log(`already valid (${check.frames} frame(s)); nothing to repair: ${basename(file)}`);
    return 0;
  }
  console.log(`broken: ${check.reason}`);

  // readSessionLog still works on a bad header frame: it concatenates plaintext.
  let log;
  try {
    log = readSessionLog(file);
  } catch (error) {
    console.log(`REFUSE: cannot even read the payload back: ${error.message}`);
    return 2;
  }
  JSON.parse(log.lines[0]); // header must be JSON, else repairing is meaningless

  if (flags.has("dry-run")) {
    console.log(`would rewrite ${log.lines.length} line(s) into a valid container (${basename(file)})`);
    return 0;
  }
  const result = writeSessionLog(file, log.lines, { level: 10 });
  const after = checkHeaderFrame(file);
  console.log(
    `repaired: frames=${result.frames} bytes=${result.bytes} ` +
      `headerFrameOk=${after.ok} lines=${log.lines.length}`,
  );
  return after.ok ? 0 : 2;
}

function cmdSetPreset(file, preset, flags) {
  if (flags.has("dry-run")) {
    const log = readSessionLog(file);
    const header = JSON.parse(log.lines[0]);
    console.log(`dry-run: preset ${header.agentPreset ?? "-"} -> ${preset} (${log.lines.length} lines kept)`);
    return 0;
  }
  const result = setSessionPreset(file, preset);
  console.log(
    `preset: ${result.old ?? "-"} -> ${result.new}  lines=${result.lines} ` +
      `frames=${result.frames} tailIdentical=${result.tailIdentical}`,
  );
  return result.tailIdentical && result.new === preset ? 0 : 2;
}

function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const [command, ...rest] = positional;
  // --help always wins and always succeeds; only a truly empty invocation is an
  // error. Otherwise a caller that just wants usage sees a failure exit code.
  if (flags.has("help")) {
    console.log(USAGE);
    return 0;
  }
  if (!command) {
    console.log(USAGE);
    return 1;
  }

  try {
    switch (command) {
      case "check": {
        if (rest.length === 0) throw new Error("check needs at least one file or directory");
        return cmdCheck(resolveTargets(rest));
      }
      case "header": {
        if (rest.length !== 1) throw new Error("header needs exactly one file");
        return cmdHeader(resolveTargets(rest)[0]);
      }
      case "repair": {
        if (rest.length !== 1) throw new Error("repair needs exactly one file");
        return cmdRepair(resolveTargets(rest)[0], flags);
      }
      case "set-preset": {
        if (rest.length !== 2) throw new Error("set-preset needs <file> <preset>");
        const [file, preset] = rest;
        if (!/^[a-z][a-z0-9-]*$/.test(preset)) throw new Error(`invalid preset id: ${preset}`);
        return cmdSetPreset(resolveTargets([file])[0], preset, flags);
      }
      default:
        console.log(USAGE);
        console.error(`unknown command: ${command}`);
        return 1;
    }
  } catch (error) {
    console.error(`error: ${error.message}`);
    return 1;
  }
}

process.exit(main(process.argv.slice(2)));
