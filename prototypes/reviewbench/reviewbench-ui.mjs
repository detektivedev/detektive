#!/usr/bin/env node
/**
 * Tiny zero-dependency live dashboard for Detektive × ReviewBench runs.
 * Reads run artifacts directly from disk on every request and auto-refreshes.
 *
 * Usage:
 *   node prototypes/reviewbench/reviewbench-ui.mjs [--dir <run-dir>] [--port 4173]
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const BENCH_TEMP_ROOT =
  process.env['DETEKTIVE_BENCH_TMP'] ?? path.join(os.tmpdir(), 'detektive-reviewbench');
const RUNS_ROOT = path.join(BENCH_TEMP_ROOT, 'runs');
const STRATEGIES = [
  'diff-single-pass',
  'context-packed',
  'packed-fact-check',
  'packed-adversarial',
  'invariant-behavioral-adversarial',
  'multi-specialist-global-rerank',
  'agentic-adversarial',
  'agentic-fact-check',
  'agentic-second-look-lenient',
  'rev-engine-upstream',
];
const CRG_VARIANTS = ['detektive', 'crg-seed', 'crg-tools', 'crg-hybrid'];

function parseArgs(argv) {
  let dir = undefined;
  let baselineDir = undefined;
  let port = 4173;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dir' && argv[i + 1]) {
      dir = path.resolve(argv[++i]);
    } else if (argv[i] === '--baseline-dir' && argv[i + 1]) {
      baselineDir = path.resolve(argv[++i]);
    } else if (argv[i] === '--port' && argv[i + 1]) {
      port = Number.parseInt(argv[++i], 10);
    }
  }
  return { dir, baselineDir, port };
}

function listRunDirs() {
  if (!existsSync(RUNS_ROOT)) return [];
  return readdirSync(RUNS_ROOT)
    .map((name) => {
      const full = path.join(RUNS_ROOT, name);
      try {
        const st = statSync(full);
        if (!st.isDirectory()) return null;
        return { name, full, mtimeMs: st.mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function resolveRunDir(requestedDir) {
  if (requestedDir && existsSync(requestedDir)) return requestedDir;
  const runs = listRunDirs();
  // Prefer the most recently modified run that actually has strategy/variant folders
  for (const r of runs) {
    const entries = readdirSync(r.full);
    if (entries.some((e) => STRATEGIES.includes(e) || CRG_VARIANTS.includes(e))) return r.full;
  }
  return runs[0]?.full ?? RUNS_ROOT;
}

function f1(p, r) {
  if (p == null || r == null) return null;
  if (p + r === 0) return 0;
  return (2 * p * r) / (p + r);
}

function safeJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function isBenchmarkRunning() {
  try {
    const { stdout } = await execFileAsync('pgrep', [
      '-af',
      'reviewbench-poc\\.mjs|run-revengine-poc\\.mjs|run-crg-bench\\.mjs',
    ]);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

function readStrategyRow(strategy, sDir, running) {
  if (!existsSync(sDir)) {
    return {
      strategy,
      status: 'pending',
      prs: [],
      cand: 0,
      ver: 0,
      posted: 0,
      calls: 0,
      tools: 0,
      tokens: 0,
      timeMs: 0,
      judge: null,
    };
  }

  const fDir = path.join(sDir, 'findings');
  const mDir = path.join(sDir, 'meta');
  const scDir = path.join(sDir, 'scoring');
  const findingFiles = existsSync(fDir)
    ? readdirSync(fDir)
        .filter((f) => f.endsWith('.json'))
        .sort()
    : [];

  let cand = 0;
  let ver = 0;
  let posted = 0;
  let calls = 0;
  let tools = 0;
  let tokens = 0;
  let timeMs = 0;
  const prs = [];

  for (const file of findingFiles) {
    const data = safeJson(path.join(fDir, file));
    if (!data) continue;
    const meta = safeJson(path.join(mDir, file.replace(/\.json$/, '.meta.json')));
    const pPosted = data.findings?.length ?? 0;
    const pCand = meta?.candidatesGenerated ?? pPosted;
    const pVer = meta?.candidatesKeptByVerifier ?? pPosted;
    const pTokens = data.usage?.total_tokens ?? 0;
    const pTime = data.usage?.time_in_ms ?? 0;
    posted += pPosted;
    cand += pCand;
    ver += pVer;
    calls += meta?.llmCalls ?? 0;
    tools += meta?.toolCalls ?? 0;
    tokens += pTokens;
    timeMs += pTime;
    prs.push({
      key: file.replace(/\.json$/, ''),
      repo: data.pr?.repo?.replace('https://github.com/', '') ?? file,
      prNumber: data.pr?.pr_number,
      posted: pPosted,
      tokens: pTokens,
      timeMs: pTime,
      findings: data.findings ?? [],
    });
  }

  const results = safeJson(path.join(scDir, 'results.json'));
  const details = safeJson(path.join(scDir, 'results.details.json'));
  const checkpoint = safeJson(path.join(scDir, 'results.checkpoint.json'));

  let status = 'running';
  if (results) {
    status = 'done';
  } else if (checkpoint) {
    status = 'judging';
  } else if (!running && findingFiles.length === 0) {
    status = 'stopped';
  }

  const macro = results?.macro?.overall ?? null;
  const micro = results?.micro?.overall ?? null;

  return {
    strategy,
    status,
    prs,
    cand,
    ver,
    posted,
    calls,
    tools,
    tokens,
    timeMs,
    judge: macro
      ? {
          gp: macro.grounded_precision,
          gr: macro.grounded_recall,
          gf1: f1(macro.grounded_precision, macro.grounded_recall),
          ap: macro.augmented_precision,
          ar: macro.augmented_recall,
          af1: f1(macro.augmented_precision, macro.augmented_recall),
          microAf1: f1(micro?.augmented_precision, micro?.augmented_recall),
          novelTp: macro.novel_tp_count ?? 0,
          highR: results?.macro?.by_severity?.high?.grounded_recall ?? null,
          medR: results?.macro?.by_severity?.medium?.grounded_recall ?? null,
          lowR: results?.macro?.by_severity?.low?.grounded_recall ?? null,
          details: details ?? [],
        }
      : null,
  };
}

function collectBaselineRows(baselineDir) {
  if (!baselineDir || !existsSync(baselineDir)) return [];
  // Case 1: baselineDir points directly to a single strategy folder (has findings/)
  if (existsSync(path.join(baselineDir, 'findings'))) {
    return [readStrategyRow(`${path.basename(baselineDir)} (baseline)`, baselineDir, false)];
  }
  // Case 2: baselineDir points to a parent run directory containing strategy subdirs
  const subdirs = readdirSync(baselineDir)
    .filter((name) => {
      if (name.startsWith('.')) return false;
      const full = path.join(baselineDir, name);
      try {
        return (
          statSync(full).isDirectory() && existsSync(path.join(full, 'scoring', 'results.json'))
        );
      } catch {
        return false;
      }
    })
    .sort();
  return subdirs.map((name) =>
    readStrategyRow(`${name} (baseline)`, path.join(baselineDir, name), false),
  );
}

async function collectState(runDir, baselineDir) {
  const running = await isBenchmarkRunning();
  const existingDirs = existsSync(runDir)
    ? readdirSync(runDir).filter((name) => {
        if (name.startsWith('.')) return false;
        try {
          return statSync(path.join(runDir, name)).isDirectory();
        } catch {
          return false;
        }
      })
    : [];
  const isCrgRun =
    path.basename(runDir).startsWith('crg-') ||
    (existingDirs.some((d) => CRG_VARIANTS.includes(d)) &&
      !existingDirs.some((d) => STRATEGIES.includes(d)));
  const crgBaseList =
    baselineDir && !existingDirs.includes('detektive')
      ? CRG_VARIANTS.filter((v) => v !== 'detektive')
      : CRG_VARIANTS;
  const baseList = isCrgRun ? crgBaseList : STRATEGIES;
  const activeStrategies = [
    ...baseList,
    ...existingDirs.filter((d) => !baseList.includes(d)).sort(),
  ];

  const rows = activeStrategies.map((strategy) =>
    readStrategyRow(strategy, path.join(runDir, strategy), running),
  );

  if (baselineDir && path.resolve(baselineDir) !== path.resolve(runDir)) {
    rows.push(...collectBaselineRows(baselineDir));
  }

  return {
    runDir,
    runName: path.basename(runDir),
    availableRuns: listRunDirs().map((r) => ({ name: r.name, full: r.full })),
    running,
    updatedAt: new Date().toISOString(),
    rows,
  };
}

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Detektive × ReviewBench Live Progress</title>
<style>
  :root { color-scheme: dark; --bg: #0d1117; --card: #161b22; --border: #30363d; --text: #e6edf3; --muted: #8b949e; --green: #3fb950; --blue: #58a6ff; --yellow: #d29922; --purple: #bc8cff; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 20px; max-width: 1200px; margin-inline: auto; }
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
  h1 { font-size: 18px; margin: 0; display: flex; align-items: center; gap: 10px; }
  .pill { font-size: 12px; padding: 3px 9px; border-radius: 999px; font-weight: 600; border: 1px solid var(--border); }
  .pill.live { color: var(--green); border-color: rgba(63,185,80,.4); background: rgba(63,185,80,.1); }
  .pill.idle { color: var(--muted); }
  .controls { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--muted); }
  select, button { background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 5px 10px; font-size: 12px; cursor: pointer; }
  button:hover { border-color: var(--blue); }
  .bar-wrap { height: 8px; background: #21262d; border-radius: 99px; overflow: hidden; margin-bottom: 18px; }
  .bar-fill { height: 100%; background: linear-gradient(90deg, var(--blue), var(--green)); transition: width .35s ease; }
  table { width: 100%; border-collapse: collapse; background: var(--card); border: 1px solid var(--border); border-radius: 8px; overflow: hidden; font-size: 13px; }
  th, td { padding: 10px 12px; text-align: left; border-bottom: 1px solid var(--border); }
  th { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); background: #12171e; }
  tr:last-child td { border-bottom: none; }
  tr.best { background: rgba(63,185,80,.07); }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .badge { display: inline-block; font-size: 11px; padding: 2px 7px; border-radius: 999px; font-weight: 600; text-transform: uppercase; }
  .st-done { background: rgba(63,185,80,.15); color: var(--green); }
  .st-running { background: rgba(88,166,255,.15); color: var(--blue); }
  .st-judging { background: rgba(210,153,34,.18); color: var(--yellow); }
  .st-pending { background: rgba(139,148,158,.12); color: var(--muted); }
  .st-stopped { background: rgba(248,81,73,.15); color: #f85149; }
  .score { font-weight: 700; color: var(--text); }
  .sub { color: var(--muted); font-size: 11px; }
  details { margin-top: 16px; background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 10px 14px; }
  summary { cursor: pointer; font-weight: 600; font-size: 13px; }
  .finding { border-left: 2px solid var(--border); padding-left: 10px; margin: 10px 0; font-size: 12px; }
  .finding .loc { color: var(--blue); font-family: ui-monospace, monospace; }
  .verdict-matched_tp { color: var(--green); }
  .verdict-novel_tp { color: var(--purple); }
  .verdict-matched_fp, .verdict-novel_fp { color: #f85149; }
</style>
</head>
<body>
  <header>
    <h1>Detektive × ReviewBench <span id="runPill" class="pill idle">loading</span></h1>
    <div class="controls">
      <select id="runSelect"></select>
      <label><input id="autoRefresh" type="checkbox" checked /> Auto (5s)</label>
      <button id="refreshBtn">Refresh</button>
      <span id="updatedAt" class="sub"></span>
    </div>
  </header>

  <div class="bar-wrap"><div id="progressBar" class="bar-fill" style="width:0%"></div></div>

  <table>
    <thead>
      <tr>
        <th>Strategy</th>
        <th>Status</th>
        <th class="num">PRs</th>
        <th class="num">Cand → Ver → Post</th>
        <th class="num">Grounded P / R / F1</th>
        <th class="num">Augmented P / R / F1</th>
        <th class="num">Calls / Tools</th>
        <th class="num">Tokens</th>
        <th class="num">Time</th>
      </tr>
    </thead>
    <tbody id="tbody"></tbody>
  </table>

  <div id="detailsHost"></div>

<script>
const pct = (v) => v == null ? '—' : (v * 100).toFixed(1) + '%';
const fmtNum = (n) => n ? n.toLocaleString() : '—';
let selectedDir = new URLSearchParams(location.search).get('dir') || '';

async function load() {
  const qs = selectedDir ? '?dir=' + encodeURIComponent(selectedDir) : '';
  const res = await fetch('/api/status' + qs, { cache: 'no-store' });
  const data = await res.json();

  const sel = document.getElementById('runSelect');
  if (sel.options.length !== data.availableRuns.length) {
    sel.innerHTML = data.availableRuns
      .map(r => '<option value="' + r.full + '"' + (r.full === data.runDir ? ' selected' : '') + '>' + r.name + '</option>')
      .join('');
  }

  const pill = document.getElementById('runPill');
  pill.textContent = data.running ? 'LIVE RUNNING' : 'IDLE';
  pill.className = 'pill ' + (data.running ? 'live' : 'idle');

  const doneCount = data.rows.filter(r => r.status === 'done').length;
  const activeFrac = data.rows.reduce((acc, r) => {
    if (r.status === 'done') return acc + 1;
    if (r.status === 'judging') return acc + 0.75;
    if (r.status === 'running') return acc + Math.min(0.6, (r.prs.length * 0.3) + 0.1);
    return acc;
  }, 0);
  document.getElementById('progressBar').style.width = ((activeFrac / Math.max(1, data.rows.length)) * 100).toFixed(1) + '%';
  document.getElementById('updatedAt').textContent = doneCount + '/' + data.rows.length + ' done · ' + new Date(data.updatedAt).toLocaleTimeString();

  const bestAf1 = Math.max(-1, ...data.rows.map(r => r.judge?.af1 ?? -1));

  document.getElementById('tbody').innerHTML = data.rows.map(r => {
    const isBest = r.judge && r.judge.af1 === bestAf1 && bestAf1 > 0;
    const gCell = r.judge
      ? pct(r.judge.gp) + ' / ' + pct(r.judge.gr) + ' / <span class="score">' + pct(r.judge.gf1) + '</span>'
        + '<div class="sub">H:' + pct(r.judge.highR) + ' M:' + pct(r.judge.medR) + ' L:' + pct(r.judge.lowR) + '</div>'
      : '<span class="sub">—</span>';
    const aCell = r.judge
      ? pct(r.judge.ap) + ' / ' + pct(r.judge.ar) + ' / <span class="score">' + pct(r.judge.af1) + '</span>'
      : '<span class="sub">—</span>';
    const funnel = r.prs.length ? (r.cand + ' → ' + r.ver + ' → <b>' + r.posted + '</b>') : '—';
    return '<tr class="' + (isBest ? 'best' : '') + '">'
      + '<td class="mono">' + r.strategy + (isBest ? ' 🏆' : '') + '</td>'
      + '<td><span class="badge st-' + r.status + '">' + r.status + '</span></td>'
      + '<td class="num">' + r.prs.length + '/2</td>'
      + '<td class="num">' + funnel + '</td>'
      + '<td class="num">' + gCell + '</td>'
      + '<td class="num">' + aCell + '</td>'
      + '<td class="num">' + (r.calls || r.tools ? (r.calls + ' / ' + r.tools) : '—') + '</td>'
      + '<td class="num">' + fmtNum(r.tokens) + '</td>'
      + '<td class="num">' + (r.timeMs ? (r.timeMs / 1000).toFixed(1) + 's' : '—') + '</td>'
      + '</tr>';
  }).join('');

  const host = document.getElementById('detailsHost');
  const openSet = new Set([...host.querySelectorAll('details[open]')].map(d => d.dataset.strategy));
  host.innerHTML = data.rows.filter(r => r.prs.length > 0).map(r => {
    const verdictMap = new Map();
    for (const d of (r.judge?.details || [])) {
      const prKey = d.pr?.repo?.replace('https://github.com/', '') + '#' + d.pr?.pr_number;
      for (const cf of (d.candidate_findings || [])) {
        verdictMap.set(prKey + '|' + cf.file + ':' + cf.start_line, cf.status);
      }
    }
    const items = r.prs.map(pr => {
      const prTag = pr.repo + '#' + pr.prNumber;
      const list = pr.findings.map(f => {
        const status = verdictMap.get(prTag + '|' + f.file + ':' + f.start_line);
        const tag = status ? ' <span class="verdict-' + status + '">[' + status + ']</span>' : '';
        const firstLine = String(f.message || '').split('\\n')[0].replace(/</g, '&lt;');
        return '<div class="finding"><div class="loc">' + prTag + ' · ' + f.file + ':' + f.start_line + (f.end_line && f.end_line !== f.start_line ? '-' + f.end_line : '') + tag + '</div><div>' + firstLine + '</div></div>';
      }).join('');
      return list || '<div class="sub">' + prTag + ': 0 findings</div>';
    }).join('');
    return '<details data-strategy="' + r.strategy + '"' + (openSet.has(r.strategy) ? ' open' : '') + '><summary>' + r.strategy + ' — ' + r.posted + ' posted findings</summary>' + items + '</details>';
  }).join('');
}

document.getElementById('refreshBtn').onclick = load;
document.getElementById('runSelect').onchange = (e) => { selectedDir = e.target.value; load(); };
setInterval(() => { if (document.getElementById('autoRefresh').checked) load(); }, 5000);
load();
</script>
</body>
</html>`;

const { dir: initialDir, baselineDir, port } = parseArgs(process.argv.slice(2));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
  if (url.pathname === '/api/status') {
    const requested = url.searchParams.get('dir') || initialDir;
    const runDir = resolveRunDir(requested);
    const state = await collectState(runDir, baselineDir);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify(state));
    return;
  }

  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(HTML);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Detektive × ReviewBench UI running at http://127.0.0.1:${port}`);
});
