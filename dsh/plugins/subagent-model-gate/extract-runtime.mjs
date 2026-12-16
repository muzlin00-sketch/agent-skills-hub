/**
 * Regenerate `test/runtime/node_modules` from the installed DSH `app.asar`, so the suites can
 * import the REAL cordis and the REAL @deepseek-ai packages instead of stand-ins.
 *
 *   node test/extract-runtime.mjs "<…>\DeepSeek Harness\resources\app.asar" test/runtime/node_modules
 *
 * Only the JS the tests import is copied; native binaries, images, sourcemaps and packages no JS
 * entry needs are skipped, which is why the tree is ~147 MB instead of the whole app.
 *
 * Read-only against the installation: it opens the archive, never writes to it.
 */
import fs from 'node:fs';
import path from 'node:path';

const [, , archive, outDir] = process.argv;
if (!archive || !outDir) {
  console.error('usage: node test/extract-runtime.mjs <app.asar> <outDir>');
  process.exit(2);
}
const EXCLUDE_PACKAGES = [
  '@deepseek-ai/libreoffice-kit-win32-x64',
  'sherpa-onnx-win-x64',
  '@img/sharp-win32-x64',
  'node-pty',
  'koffi',
  '@koromix',
  '@swc',
  '@vscode',
  'brotli',
  'fontkit',
  'sharp',
  'node-addon-require-builtin-win32-x64-msvc',
  '@deepseek-ai/dsh-experimental-inspector',
  '@deepseek-ai/dsh-client-ui-sidebar-documentpreview',
];
const EXCLUDE_EXT = new Set(['.node', '.exe', '.dll', '.lib', '.so', '.dylib', '.wasm', '.png', '.jpg', '.jpeg',
  '.gif', '.webp', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.wav', '.pdf', '.zip', '.gz', '.bin',
  '.map', '.dylib', '.a', '.obj', '.pdb']);
const MAX_BYTES = 4 * 1024 * 1024;

function readHeader(file) {
  const fd = fs.openSync(file, 'r');
  const b = Buffer.alloc(16);
  fs.readSync(fd, b, 0, 16, 0);
  const headerPickleSize = b.readUInt32LE(4);
  const headerStringSize = b.readUInt32LE(12);
  const hb = Buffer.alloc(headerStringSize);
  fs.readSync(fd, hb, 0, headerStringSize, 16);
  fs.closeSync(fd);
  return { header: JSON.parse(hb.toString('utf8')), baseOffset: 8 + headerPickleSize };
}

const { header, baseOffset } = readHeader(archive);
const prefix = 'dsh/node_modules/';
let node = header;
for (const part of prefix.split('/').filter(Boolean)) node = node.files?.[part];
if (!node) throw new Error('dsh/node_modules not found in archive');

const written = [];
function walk(entry, rel) {
  for (const [name, child] of Object.entries(entry.files ?? {})) {
    const childRel = `${rel}/${name}`;
    if (child.files) { walk(child, childRel); continue; }
    if (EXCLUDE_PACKAGES.some((pkg) => childRel === `/@deepseek-ai/${pkg}` || childRel.startsWith(`/@deepseek-ai/${pkg}/`) || childRel.startsWith(`/${pkg}/`))) continue;
    if (EXCLUDE_EXT.has(path.extname(name).toLowerCase())) continue;
    if ((child.size ?? 0) > MAX_BYTES) continue;
    written.push({ rel: childRel, size: child.size ?? 0, offset: Number(child.offset ?? 0) });
  }
}

walk(node, '');

fs.mkdirSync(outDir, { recursive: true });
const fd = fs.openSync(archive, 'r');
let total = 0;
for (const file of written) {
  const target = path.join(outDir, file.rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const buf = Buffer.alloc(file.size);
  if (file.size > 0) fs.readSync(fd, buf, 0, file.size, baseOffset + file.offset);
  fs.writeFileSync(target, buf);
  total += file.size;
}
fs.closeSync(fd);
console.log(`extracted ${written.length} files, ${(total / 1024 / 1024).toFixed(1)} MB -> ${outDir}`);
