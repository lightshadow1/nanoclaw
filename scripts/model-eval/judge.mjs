// Blind pairwise judging of a model-eval run with Codex, then unblinding and a tally.
// Usage: node judge.mjs <results-dir> [concurrency=3]
// <results-dir>/runs/r<N>/<task-id>/<model>/out/ is what run.sh wrote on the box.
// Writes <results-dir>/judge/{key.json,verdicts/,summary.md}; the blinded pairs Codex sees
// are built in a temp folder away from the key and the model-named run folders.
import assert from 'assert';
import { execFile } from 'child_process';
import { randomInt } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const root = path.resolve(process.argv[2]);
const concurrency = Number(process.argv[3] || 3);
const judgeDir = path.join(root, 'judge');
const verdictsDir = path.join(judgeDir, 'verdicts');
const pairsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'model-eval-pairs-'));
const MODEL_ID = /claude-(?:opus|sonnet|haiku|fable)-[0-9a-z.-]+/gi;
const EVIDENCE = ['result.md', 'groups.diff', 'vault.diff', 'ipc.diff', 'db.diff'];
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
const redact = (s) => String(s ?? '').replace(MODEL_ID, '[model]');

const PROMPT = `You are judging two runs of the same scheduled AI agent task, labelled A and B.
Which model produced each run is hidden; do not try to find out. Read only files in this directory.

In this directory:
- prompt.md: the task prompt both runs received.
- A/ and B/: one run each. result.md is the run's final message (for research tasks it is
  sent to the owner's chat unless wrapped in <internal>). groups.diff, vault.diff and db.diff
  show every file and database row the run changed (before/ is the shared starting snapshot).
  ipc.diff shows messages, bets and task changes the run asked the host to send or apply
  (in this replay they were recorded, not delivered; treat them as if delivered).
  status.json has the run's status and duration.

Judge which run did the task better for the owner, in this order of importance:
1. Instructions: did it do everything the prompt requires, in the right files, format and
   places, and nothing the prompt forbids?
2. Substance: specific, sourced, current findings; nothing invented or stale presented as new;
   flags and bets meet the prompt's own bar.
3. Usefulness: decision-ready and concise; nothing the owner would have to redo.
Ignore style differences that don't affect these. The runs used the same data minutes apart,
so web findings may legitimately differ. Do not modify any files.

Reply with only this JSON object, no code fences:
{"winner":"A|B|tie","confidence":"low|medium|high",
 "scores":{"A":{"instructions":1-5,"substance":1-5,"usefulness":1-5},"B":{"instructions":1-5,"substance":1-5,"usefulness":1-5}},
 "reasons":"at most 120 words","problems":{"A":["..."],"B":["..."]}}`;

const SCORE_KEYS = ['instructions', 'substance', 'usefulness'];
function parseVerdict(text) { // null unless the verdict has the full expected shape
  try {
    const v = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    v.winner = String(v.winner).trim().toUpperCase();
    if (!['A', 'B', 'TIE'].includes(v.winner)) return null;
    for (const l of ['A', 'B']) {
      for (const k of SCORE_KEYS) if (!Number.isInteger(v.scores?.[l]?.[k]) || v.scores[l][k] < 1 || v.scores[l][k] > 5) return null;
    }
    return v;
  } catch { return null; }
}

// Shell commands Codex ran that name an absolute path, ~ or a parent folder: a sign it read
// outside its pair (where the key and model-named runs live). Checks commands, not file contents.
function strayCommands(events) {
  const cmds = events.split('\n').flatMap((l) => {
    try {
      const e = JSON.parse(l);
      return e.type === 'item.started' && e.item?.type === 'command_execution' ? [String(e.item.command)] : [];
    } catch { return []; }
  });
  return cmds.filter((c) => /(^|[\s'"=(<>|;&])(\/|~|\.\.\/|cd\b)/.test(
    c.replace(/^\/bin\/(?:zsh|bash|sh) -lc /, '').replace(/\/dev\/null/g, '')));
}
assert.deepEqual(strayCommands([
  JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: "/bin/zsh -lc 'cat A/result.md 2>/dev/null'" } }),
  JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: "/bin/zsh -lc 'cat ../../key.json'" } }),
  JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: '/bin/zsh -lc "ls ~/model-eval"' } }),
  JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: "/bin/zsh -lc 'cd; find . -name key.json'" } }),
].join('\n')).length, 3);

// Collect the completed pairs: one per round and task, exactly two models each.
const pairs = [];
for (const round of fs.readdirSync(path.join(root, 'runs')).sort()) {
  for (const task of fs.readdirSync(path.join(root, 'runs', round)).sort()) {
    const dir = path.join(root, 'runs', round, task);
    const models = fs.readdirSync(dir).filter((m) => fs.existsSync(path.join(dir, m, 'out', 'complete')));
    if (models.length !== 2) {
      console.warn(`skipping ${round}/${task}: ${models.length} completed runs`);
      continue;
    }
    pairs.push({ id: `${round}-${task}`, task, dirs: models.map((m) => path.join(dir, m, 'out')) });
  }
}

// Blind: random A/B per pair (kept across reruns), model ids redacted from everything Codex sees.
fs.mkdirSync(verdictsDir, { recursive: true });
const keyFile = path.join(judgeDir, 'key.json');
const key = fs.existsSync(keyFile) ? JSON.parse(read(keyFile)) : {};
for (const p of pairs) {
  key[p.id] ??= randomInt(2) ? { A: p.dirs[0], B: p.dirs[1] } : { A: p.dirs[1], B: p.dirs[0] };
  const pairDir = path.join(pairsRoot, p.id);
  for (const label of ['A', 'B']) {
    const src = key[p.id][label];
    const dst = path.join(pairDir, label);
    fs.mkdirSync(dst, { recursive: true });
    for (const f of EVIDENCE) fs.writeFileSync(path.join(dst, f), redact(read(path.join(src, f))));
    const run = JSON.parse(read(path.join(src, 'run.json')));
    fs.writeFileSync(path.join(dst, 'status.json'),
      redact(JSON.stringify({ status: run.status, error: run.error, durationMs: run.durationMs }, null, 2)));
  }
  fs.writeFileSync(path.join(pairDir, 'prompt.md'), redact(read(path.join(p.dirs[0], 'prompt.md'))));
}
fs.writeFileSync(keyFile, JSON.stringify(key, null, 2));

// Judge: one read-only Codex session per pair, a few at a time; reruns keep valid verdicts.
// Codex can read outside its folder, so its event log is checked for any sign that it did.
const run = promisify(execFile);
const queue = [...pairs];
await Promise.all(Array.from({ length: concurrency }, async () => {
  for (let p; (p = queue.shift());) {
    const out = path.join(verdictsDir, `${p.id}.txt`);
    const log = path.join(verdictsDir, `${p.id}.events.jsonl`);
    // Keep a verdict only if it is valid and its saved command log passes the audit.
    if (parseVerdict(read(out)) && fs.existsSync(log) && !strayCommands(read(log)).length) continue;
    fs.rmSync(log, { force: true });
    console.log(`judging ${p.id}`);
    try {
      const codex = run('codex', ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only',
        '-C', path.join(pairsRoot, p.id), '-o', out, PROMPT],
        { maxBuffer: 256 * 1024 * 1024, timeout: 20 * 60 * 1000 });
      codex.child.stdin.end(); // codex exec appends piped stdin to the prompt and waits for EOF
      const { stdout } = await codex;
      fs.writeFileSync(log, stdout);
    } catch (err) {
      console.error(`codex failed on ${p.id}: ${err.message.split('\n')[0]}`);
    }
  }
}));

// Unblind and tally.
const modelOf = (dir) => JSON.parse(read(path.join(dir, 'run.json'))).route.model;
const rows = [];
const excluded = [];
for (const p of pairs) {
  const v = parseVerdict(read(path.join(verdictsDir, `${p.id}.txt`)));
  if (!v) { excluded.push(`${p.id}: no valid verdict`); continue; }
  const log = path.join(verdictsDir, `${p.id}.events.jsonl`);
  if (!fs.existsSync(log)) { excluded.push(`${p.id}: no command log to audit`); continue; }
  const stray = strayCommands(read(log));
  if (stray.length) {
    excluded.push(`${p.id}: Codex ran commands reaching outside its pair folder: ${stray.join(' | ')}`);
    continue;
  }
  const models = { A: modelOf(key[p.id].A), B: modelOf(key[p.id].B) };
  // The key must point at the two different runs of this pair.
  assert.notEqual(models.A, models.B, `${p.id}: A and B are the same model`);
  assert.deepEqual(new Set([key[p.id].A, key[p.id].B]), new Set(p.dirs), `${p.id}: key does not match pair`);
  const total = (l) => SCORE_KEYS.reduce((s, k) => s + v.scores[l][k], 0);
  rows.push({ id: p.id, winner: v.winner === 'TIE' ? 'tie' : models[v.winner], confidence: v.confidence, models,
    scores: { [models.A]: total('A'), [models.B]: total('B') }, reasons: v.reasons, problems: v.problems });
}
fs.rmSync(pairsRoot, { recursive: true, force: true });

const allModels = [...new Set(pairs.flatMap((p) => p.dirs.map(modelOf)))].sort();
const stat = (m) => {
  const runs = pairs.flatMap((p) => p.dirs).filter((d) => modelOf(d) === m).map((d) => JSON.parse(read(path.join(d, 'run.json'))));
  const sum = (k) => runs.reduce((a, r) => a + (r[k] || 0), 0);
  return { wins: rows.filter((r) => r.winner === m).length, cost: sum('costUsd'), minutes: sum('durationMs') / 60000,
    failed: runs.filter((r) => r.status !== 'success').length,
    score: rows.reduce((a, r) => a + r.scores[m], 0) / (rows.length || 1) };
};
const lines = ['# Model eval', '',
  `Pairs judged: ${rows.length} of ${pairs.length}. Ties: ${rows.filter((r) => r.winner === 'tie').length}.`,
  'Blinding: model names are removed and Codex\'s commands are audited, but Codex can read any file, so blinding is not enforced.',
  ...excluded.map((e) => `- Excluded ${e}`), '',
  '| Model | Wins | Mean score (/15) | Failed runs | Est. cost | Run time |', '|---|---|---|---|---|---|',
  ...allModels.map((m) => { const s = stat(m); return `| ${m} | ${s.wins} | ${s.score.toFixed(1)} | ${s.failed} | $${s.cost.toFixed(2)} | ${s.minutes.toFixed(0)} min |`; }),
  '', '## Pairs', ''];
for (const r of rows) {
  lines.push(`### ${r.id}: ${r.winner === 'tie' ? 'tie' : `${r.winner} wins`} (${r.confidence})`,
    `A = ${r.models.A}, B = ${r.models.B}. Scores: ${Object.entries(r.scores).map(([m, s]) => `${m} ${s}`).join(', ')}.`,
    '', r.reasons, '');
  for (const l of ['A', 'B']) if (r.problems?.[l]?.length) lines.push(`- Problems in ${l} (${r.models[l]}): ${r.problems[l].join('; ')}`);
  lines.push('');
}
fs.writeFileSync(path.join(judgeDir, 'summary.md'), lines.join('\n'));
console.log(lines.join('\n'));
