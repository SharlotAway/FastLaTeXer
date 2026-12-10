// Smoke test for the pure logic in the main process (no Electron needed).
const assert = require('node:assert/strict');
const path = require('node:path');
const { parseLog, detectEngine } = require('../electron/compiler');

const log = [
  './main.tex:12: Undefined control sequence.',
  "LaTeX Warning: Reference `x' undefined on input line 5.",
  'Overfull \\hbox (12.3pt too wide) in paragraph at lines 20--21',
  '! Missing $ inserted.',
  "./sections/intro.tex:3: LaTeX Error: File `foo' not found.",
].join('\n');

const d = parseLog(log, 'D:/proj/main.tex');
console.log(JSON.stringify(d, null, 1));

const nested = parseLog([
  '(./main.tex (./sections/file b.tex',
  'LaTeX Warning: Child warning on input line 2.',
  '(./sections/file_c.tex',
  'Underfull \\hbox (badness 1331) in paragraph at lines 13--14',
  './sections/file_c.tex:15: Misplaced alignment tab character &.',
  ')',
  'LaTeX Warning: Back in the child on input line 7.',
  ')',
  'LaTeX Warning: Back in the main file on input line 8.',
].join('\n'), path.resolve('main.tex'));
assert.deepEqual(nested.map(({ file, line, severity }) => [path.relative('.', file).replace(/\\/g, '/'), line, severity]), [
  ['sections/file b.tex', 2, 'warning'],
  ['sections/file_c.tex', 13, 'warning'],
  ['sections/file_c.tex', 15, 'error'],
  ['sections/file b.tex', 7, 'warning'],
  ['main.tex', 8, 'warning'],
]);

console.log('detect xelatex:', detectEngineFrom('% !TEX program = xelatex\n\\documentclass{article}'));
console.log('detect default:', detectEngineFrom('\\documentclass{article}'));

function detectEngineFrom(content) {
  // detectEngine reads a file; reimplement a tiny inline check by writing a temp file.
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const tmp = path.join(os.tmpdir(), 'flx-engine-detect.tex');
  fs.writeFileSync(tmp, content);
  const r = detectEngine(tmp);
  fs.unlinkSync(tmp);
  return r;
}
