#!/usr/bin/env node
// Claude Wrapped: reads your local Claude Code history and builds a
// Wrapped-style story page. Everything stays on this computer.
//
//   node wrapped.mjs [--year 2026] [--name Alex] [--chat <claude.ai export .zip or folder>] [--out <dir>] [--no-open]
//
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { execSync, spawn } from 'node:child_process';
import { scanChatExport } from './chat-export.mjs';
import { standalonePrompt } from './common.mjs';
import { mergeAgg, computeData } from './compute.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(HERE, '..');

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name, def) => { const i = argv.indexOf('--' + name); return i === -1 ? def : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true); };
const YEAR = Number(arg('year', new Date().getFullYear()));
const OPEN = !argv.includes('--no-open');
const CHAT = (v => (v && v !== true ? String(v) : null))(arg('chat', null));
const OUT_DIR = path.resolve(String(arg('out', path.join(os.homedir(), 'claude-wrapped'))));
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const log = (...a) => process.stderr.write(a.join(' ') + '\n');

// ---------- find transcripts ----------
const projectsDir = path.join(CLAUDE_DIR, 'projects');
function walk(dir, out) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.jsonl')) {
      try { const st = fs.statSync(p); if (new Date(st.mtimeMs).getFullYear() >= YEAR) out.push({ p, size: st.size }); } catch {}
    }
  }
  return out;
}
const groups = [];
for (const d of (fs.existsSync(projectsDir) ? fs.readdirSync(projectsDir, { withFileTypes: true }) : [])) {
  if (!d.isDirectory()) continue;
  const files = walk(path.join(projectsDir, d.name), []);
  if (files.length) groups.push({ files, size: files.reduce((a, f) => a + f.size, 0) });
}
// Claude Cowork (desktop app) keeps each local session as Claude Code transcripts under
// <app data>/Claude/local-agent-mode-sessions/**/.claude/projects. Read those too.
const COWORK_ROOTS = [
  path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'local-agent-mode-sessions'),
  path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Claude', 'local-agent-mode-sessions'),
  path.join(os.homedir(), '.config', 'Claude', 'local-agent-mode-sessions'),
];
let coworkFiles = 0;
function findProjectDirs(dir, depth, out) {
  if (depth > 6) return out;
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (!e.isDirectory()) continue;
    const p = path.join(dir, e.name);
    if (e.name === 'projects' && path.basename(dir) === '.claude') out.push(p);
    else if (!['outputs', 'uploads', 'node_modules', '.git'].includes(e.name)) findProjectDirs(p, depth + 1, out);
  }
  return out;
}
if (!argv.includes('--no-cowork')) {
  for (const root of [...new Set(COWORK_ROOTS)]) {
    if (!fs.existsSync(root)) continue;
    for (const pd of findProjectDirs(root, 0, [])) {
      for (const d of fs.readdirSync(pd, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const files = walk(path.join(pd, d.name), []);
        if (files.length) { coworkFiles += files.length; groups.push({ files, size: files.reduce((a, f) => a + f.size, 0) }); }
      }
    }
  }
}
const totalFiles = groups.reduce((a, g) => a + g.files.length, 0);
const totalBytes = groups.reduce((a, g) => a + g.size, 0);
if (totalFiles) log(`סיכום ${YEAR} עם קלוד: קורא ${totalFiles} קובצי סשן (${(totalBytes / 1e9).toFixed(2)} GB)${coworkFiles ? `, מתוכם ${coworkFiles} מ-Cowork` : ''}`);
const noHistory = () => {
  log(`\nלא נמצאו במחשב הזה סשנים של Claude Code משנת ${YEAR}, אז עדיין אין מה לסכם.`);
  log(`עבדו עם Claude Code כמה ימים והריצו שוב. לשנה קודמת: --year ${YEAR - 1}. עובדים בעיקר באפליקציה? ייצאו את הנתונים מ-claude.ai (הגדרות > פרטיות > ייצוא נתונים) והוסיפו --chat עם קובץ ה-ZIP.`);
  process.exit(2);
};
if (!totalFiles && !CHAT) noHistory();

// ---------- scan in parallel (one project folder never splits across workers) ----------
const nWorkers = Math.max(1, Math.min(8, (os.cpus()?.length || 2) - 1, groups.length));
const buckets = Array.from({ length: nWorkers }, () => ({ files: [], size: 0 }));
groups.sort((a, b) => b.size - a.size);
for (const g of groups) { const b = buckets.reduce((m, x) => (x.size < m.size ? x : m)); b.files.push(...g.files.map(f => f.p)); b.size += g.size; }

const t0 = Date.now();
let doneFiles = 0, lastPct = 0;
const wall = new Uint8Array(367 * 1440);
const parts = await Promise.all(buckets.filter(b => b.files.length).map(b => new Promise((resolve, reject) => {
  const w = new Worker(path.join(HERE, 'scan-worker.mjs'), { workerData: { files: b.files, year: YEAR } });
  w.on('message', m => {
    if (m.progress) {
      doneFiles++;
      const pct = Math.floor((doneFiles / totalFiles) * 10) * 10;
      if (pct > lastPct) { lastPct = pct; log(`  ${pct}%`); }
    } else if (m.done) { for (let i = 0; i < wall.length; i++) wall[i] |= m.minuteMap[i]; resolve(m.done); }
  });
  w.on('error', reject);
})));
if (totalFiles) log(`  נסרק תוך ${((Date.now() - t0) / 1000).toFixed(1)} שניות`);

// ---------- merge ----------
const A = parts.reduce(mergeAgg, {});
A.hours ||= new Array(24).fill(0); A.weekdays ||= new Array(7).fill(0);
A.prompts ||= 0; A.sessions ||= []; A.days ||= {}; A.models ||= {};

// ---------- older activity Claude Code keeps outside transcripts ----------
// history.jsonl (typed prompts) and stats-cache.json (/stats daily totals) often reach further back.
const pad = n => (n < 10 ? '0' + n : '' + n);
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const transcriptDays = new Set(Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs));
let extraDays = 0, extraPrompts = 0;
try {
  const lines = fs.readFileSync(path.join(CLAUDE_DIR, 'history.jsonl'), 'utf8').split('\n');
  for (const l of lines) {
    if (!l) continue;
    let o; try { o = JSON.parse(l); } catch { continue; }
    const d = new Date(o.timestamp);
    if (d.getFullYear() !== YEAR) continue;
    const k = dayKey(d);
    if (transcriptDays.has(k)) continue;
    const t = String(o.display || '').trim();
    if (!t) continue;
    const dd = (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, history: true });
    dd.prompts++; A.prompts++; extraPrompts++;
    A.hours[d.getHours()]++; A.weekdays[d.getDay()]++;
    if (standalonePrompt(t) && (!A.firstPrompt || d.getTime() < A.firstPrompt.ts)) A.firstPrompt = { ts: d.getTime(), text: t.replace(/\s+/g, ' ').slice(0, 160), project: o.project ? path.basename(o.project) : null };
  }
} catch {}
try {
  const sc = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, 'stats-cache.json'), 'utf8'));
  for (const a of sc.dailyActivity || []) {
    if (!a.date?.startsWith(String(YEAR)) || transcriptDays.has(a.date)) continue;
    const dd = (A.days[a.date] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, history: true });
    if (!dd.sessions && a.sessionCount) { dd.sessions = a.sessionCount; A.extraSessions = (A.extraSessions || 0) + a.sessionCount; }
    if (!dd.msgs && a.messageCount) dd.msgs = Math.round(a.messageCount / 2);
  }
} catch {}
for (const k of Object.keys(A.days)) if (!transcriptDays.has(k)) extraDays++;
// Claude Code coverage, before chats fill in the rest of the year.
const codeDayKeys = Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs).sort();

// ---------- claude.ai chat export (optional) ----------
let chat = null;
if (CHAT) {
  try {
    const t1 = Date.now();
    const r = scanChatExport(CHAT, YEAR);
    if (!r.chat.conversations) {
      // The file was read but nothing in it was usable: say why instead of building an empty chat slide.
      const sn = r.seen, yrs = Object.keys(sn.years).sort().reverse();
      if (!sn.conversations) log(`\nבקובץ הייצוא אין שיחות.`);
      else if (!sn.inYear && yrs.length) log(`\nבקובץ הייצוא יש ${sn.conversations.toLocaleString()} שיחות, אבל אף אחת משנת ${YEAR}. יש שיחות מ-${yrs.join(', ')}. נסו --year ${yrs[0]}.`);
      else {
        log(`\nThe chat export has ${sn.conversations.toLocaleString()} chats and ${sn.messages.toLocaleString()} messages, but none could be read as your prompts. The export format may have changed.`);
        log(`  chat fields: ${(sn.convKeys || []).join(', ') || 'none'}`);
        log(`  message fields: ${(sn.msgKeys || []).join(', ') || 'none'}`);
      }
      throw new Error('nothing to add from it');
    }
    mergeAgg(A, r.agg);
    for (let i = 0; i < wall.length; i++) wall[i] |= r.minuteMap[i];
    chat = r.chat;
    log(`  קובץ הייצוא: ${chat.conversations.toLocaleString()} שיחות משנת ${YEAR} נקראו תוך ${((Date.now() - t1) / 1000).toFixed(1)} שניות`);
  } catch (e) {
    log(`\nלא הצלחתי לקרוא את קובץ הייצוא: ${e.message}`);
    if (!totalFiles) process.exit(2);
    log('ממשיך רק עם ההיסטוריה של Claude Code.');
  }
}
if (!A.prompts) noHistory();

// ---------- name ----------
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
let name = arg('name', null);
if (!name || name === true) {
  try { name = execSync('git config --global user.name', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split(/\s+/)[0]; } catch {}
  if (!name) { try { name = os.userInfo().username; } catch { name = 'You'; } }
  name = cap(String(name));
}
const { data, models, persona } = computeData({ A, wall, chat, YEAR, name, totalFiles, extraDays, codeDayKeys });
const codeFirstDay = data.coverage.codeFirstDay;

// ---------- render ----------
fs.mkdirSync(OUT_DIR, { recursive: true });
const jsonPath = path.join(OUT_DIR, `claude-wrapped-${YEAR}.json`);
fs.writeFileSync(jsonPath, JSON.stringify(data, null, 2));
const tpl = fs.readFileSync(path.join(SKILL, 'assets', 'template.html'), 'utf8');
const html = tpl
  .replace('/*__WRAPPED_DATA__*/null', JSON.stringify(data).replace(/</g, '\\u003c'));
const htmlPath = path.join(OUT_DIR, `claude-wrapped-${YEAR}.html`);
fs.writeFileSync(htmlPath, html);

const t = data.totals;
log('');
log(`מוכן. ${t.prompts.toLocaleString()} פרומפטים, ${t.activeHours.toLocaleString()} שעות, ${t.activeDays} ימים פעילים, מודל מוביל ${models[0]?.name || '-'}.`);
if (chat) log(`אפליקציית קלוד: ${chat.conversations.toLocaleString()} שיחות, ${chat.messages.toLocaleString()} הודעות, ${chat.artifacts} תוצרים.`);
if (data.coverage.partial) log(`שימו לב: ההיסטוריה של Claude Code מתחילה ב-${codeFirstDay}, כי Claude Code מוחק סשנים אחרי 30 יום. כדי לשמור שנה שלמה מוסיפים "cleanupPeriodDays": 400 לקובץ ~/.claude/settings.json`);
console.log(htmlPath);

if (OPEN) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
  } catch {}
}
