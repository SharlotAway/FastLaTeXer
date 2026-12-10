// LaTeX compilation via the local TeX Live toolchain (latexmk).
const fs = require('fs');
const path = require('path');
const fsp = require('fs/promises');
const { findTool, runProcess } = require('./tex-tools');

function detectEngine(mainFile) {
  let content = '';
  try { content = fs.readFileSync(mainFile, 'utf8'); } catch { return null; }
  const lines = content.split(/\r?\n/).slice(0, 80);
  for (const line of lines) {
    const m = line.match(/^\s*%\s*!TEX\s+(?:TS-)?program\s*=\s*(\S+)/i);
    if (m) {
      const prog = m[1].toLowerCase();
      if (prog.includes('xelatex')) return 'xelatex';
      if (prog.includes('lualatex')) return 'lualatex';
      if (prog.includes('pdflatex')) return 'pdflatex';
    }
  }
  return null;
}

function resolveFile(p, mainFile) {
  const file = p.trim().replace(/^"(.*)"$/, '$1');
  return file ? path.resolve(path.dirname(mainFile), file) : mainFile;
}

function trackLogFiles(line, files, mainFile) {
  // TeX prints "(filename" when it opens an input and ")" when it closes it.
  // Other parentheses on the same line (such as package names) are ordinary text.
  const tokens = /\((?:"([^"]+)"|((?:[a-z]:[/\\]|\.{1,2}[/\\]|[/\\])[^"\r\n]*?\.[a-z0-9]+|[^\s()"]+\.[a-z0-9]+)(?=\s|[()]|$))|[()]/gi;
  let groupDepth = 0;
  for (const [token, quoted, unquoted] of line.matchAll(tokens)) {
    if (quoted || unquoted) files.push(resolveFile(quoted ?? unquoted, mainFile));
    else if (token === '(') groupDepth++;
    else if (groupDepth) groupDepth--;
    else files.pop();
  }
}

function parseLog(log, mainFile) {
  const diags = [];
  if (!log) return diags;
  const lines = log.split(/\r?\n/);
  const seen = new Set();
  const files = [];
  const sourceFile = /\.(?:tex|ltx|sty|cls|def|cfg|clo|fd)$/i;
  const add = (severity, file, line, message, raw) => {
    const key = JSON.stringify([severity, file.toLowerCase(), line, message]);
    if (seen.has(key)) return;
    seen.add(key);
    diags.push({ severity, file, line, message, raw });
  };
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index];
    const file = files.findLast((input) => sourceFile.test(input)) ?? mainFile;
    // file:line: error (produced by -file-line-error)
    const located = raw.match(/^(.+?):(\d+):\s*(\S.*)$/);
    if (located && (sourceFile.test(located[1].replace(/"$/, '')) || /error|undefined|missing|runaway|emergency|capacity|fatal|not found/i.test(located[3]))) {
      add('error', resolveFile(located[1], mainFile), Number(located[2]), located[3].trim(), raw);
      continue;
    }
    // traditional "! message" errors (fallback)
    if (raw.trimStart().startsWith('!')) {
      let context = '';
      for (const next of lines.slice(index + 1, index + 9)) {
        if (!next.trim() || next.trimStart().startsWith('!') || /^\s*\(.*\.(?:tex|ltx)\b/i.test(next)) break;
        if (/^\s*l\.\d+/.test(next)) {
          context = next;
          break;
        }
      }
      const line = Number(context.match(/^\s*l\.(\d+)/)?.[1] ?? 0);
      add('error', file, line, raw.trimStart().replace(/^!\s*/, ''), context ? raw + '\n' + context : raw);
      continue;
    }
    // LaTeX / Package / Class warnings
    const warning = raw.match(/^(LaTeX|Class|Package)(?:\s+[^\s:]+)?\s+Warning:\s*(.*)$/);
    if (warning) {
      const details = [raw];
      while (/^\([^()./\\]+\)\s+\S/.test(lines[index + 1] ?? '')) {
        details.push(lines[++index]);
      }
      const detail = details.join('\n');
      const line = Number(detail.match(/on input line\s+(\d+)/)?.[1] ?? 0);
      add('warning', file, line, warning[2].trim(), detail);
      continue;
    }
    if (/^\s*(?:Overfull|Underfull)\s+\\[hv]box\b/.test(raw)) {
      const line = Number(raw.match(/\bat lines?\s+(\d+)/)?.[1] ?? 0);
      add('warning', file, line, raw.trim(), raw);
      continue;
    }
    trackLogFiles(raw, files, mainFile);
  }
  return diags;
}

async function compile({ mainFile, rootDir, buildDir, engine }) {
  const latexmk = findTool('latexmk');
  const effEngine = detectEngine(mainFile) || engine || 'xelatex';
  await fsp.mkdir(buildDir, { recursive: true });
  const base = path.basename(mainFile, path.extname(mainFile));
  const args = [
    '-pdf',
    '-' + effEngine,
    '-synctex=1',
    '-interaction=nonstopmode',
    '-file-line-error',
    '-f',
    '-outdir=' + buildDir,
    '-cd',
    mainFile,
  ];
  const res = await runProcess(latexmk, args, {
    cwd: rootDir,
    timeout: 240000,
    // Keep TeX's input paths and source locations intact in the log.
    env: { ...process.env, max_print_line: '4096' },
  });
  const logPath = path.join(buildDir, base + '.log');
  const pdfPath = path.join(buildDir, base + '.pdf');
  const synctexPath = path.join(buildDir, base + '.synctex.gz');
  let log = '';
  try { log = await fsp.readFile(logPath, 'utf8'); } catch {}
  const pdfExists = fs.existsSync(pdfPath);
  const diagnostics = parseLog(log, mainFile);
  return {
    success: res.code === 0 && pdfExists,
    exitCode: res.code,
    timedOut: res.timedOut,
    output: (res.stdout || '') + '\n' + (res.stderr || ''),
    log,
    logPath,
    pdfPath,
    synctexPath,
    diagnostics,
    engine: effEngine,
    error: res.error || null,
  };
}

module.exports = { compile, detectEngine, parseLog };
