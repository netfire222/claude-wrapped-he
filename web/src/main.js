// Claude Wrapped (Hebrew) in the browser: reads the claude.ai export the visitor picks,
// builds the story data on their own device, then swaps this page for the story player.
import { unzipSync, strFromU8 } from 'fflate';
import { scanChatData } from '../../scripts/chat-core.mjs';
import { computeData } from '../../scripts/compute.mjs';
import TEMPLATE from '../../assets/template.html';

const $ = s => document.querySelector(s);
const now = new Date();
// In January people still want last year's story.
const YEAR = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();

function status(text, kind = '') {
  const el = $('#status');
  el.textContent = text;
  el.className = 'status ' + kind;
}

function readJson(u8, what) {
  try { return JSON.parse(strFromU8(u8)); }
  catch { throw new Error(`הקובץ ${what} פגום או לא שלם. נסו להוריד אותו שוב מהמייל.`); }
}

function loadExport(buf, fileName) {
  const u8 = new Uint8Array(buf);
  const isZip = u8[0] === 0x50 && u8[1] === 0x4b;
  if (!isZip) {
    if (!/\.json$/i.test(fileName)) throw new Error('זה לא נראה כמו קובץ הייצוא. צריך את הקובץ conversations-000.zip מהמייל של claude.ai.');
    return { conversations: readJson(u8, fileName), projects: null };
  }
  let files;
  try { files = unzipSync(u8, { filter: f => /(^|\/)(conversations|projects)\.json$/.test(f.name) }); }
  catch { throw new Error('לא הצלחתי לפתוח את קובץ ה-ZIP. ייתכן שההורדה לא הסתיימה, נסו להוריד אותו שוב.'); }
  const names = Object.keys(files);
  const cn = names.find(n => /(^|\/)conversations\.json$/.test(n));
  if (!cn) throw new Error('בקובץ הזה אין שיחות. מתוך הקבצים שבמייל צריך את זה שנקרא conversations-000.zip.');
  const pn = names.find(n => /(^|\/)projects\.json$/.test(n));
  return { conversations: readJson(files[cn], 'conversations.json'), projects: pn ? readJson(files[pn], 'projects.json') : null };
}

async function handle(file) {
  if (!file) return;
  $('#drop').classList.add('busy');
  status('קורא את הקובץ…');
  await new Promise(r => setTimeout(r, 30));
  try {
    const exp = loadExport(await file.arrayBuffer(), file.name);
    status('מחשב את השנה שלך…');
    await new Promise(r => setTimeout(r, 30));
    const r = scanChatData(exp, YEAR);
    if (!r.chat.conversations) {
      const yrs = Object.keys(r.seen.years).sort().reverse();
      throw new Error(yrs.length
        ? `בקובץ אין שיחות משנת ${YEAR}. יש בו שיחות מ-${yrs.join(', ')}.`
        : 'לא מצאתי בקובץ שיחות שאפשר לקרוא.');
    }
    const name = ($('#name').value || '').trim().slice(0, 24) || 'אני';
    const { data } = computeData({ A: r.agg, wall: r.minuteMap, chat: r.chat, YEAR, name });
    data.web = true;
    const html = TEMPLATE.replace('/*__WRAPPED_DATA__*/null', JSON.stringify(data).replace(/</g, '\\u003c'));
    document.open(); document.write(html); document.close();
  } catch (e) {
    $('#drop').classList.remove('busy');
    status(e.message || 'משהו השתבש. נסו שוב.', 'err');
  }
}

const drop = $('#drop'), input = $('#file');
drop.addEventListener('click', () => input.click());
drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
input.addEventListener('change', () => handle(input.files[0]));
['dragenter', 'dragover'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', e => handle(e.dataTransfer.files[0]));
$('#demo').addEventListener('click', e => {
  e.preventDefault();
  const html = TEMPLATE.replace('/*__WRAPPED_DATA__*/null', 'null');
  history.replaceState(null, '', '?demo=1');
  document.open(); document.write(html); document.close();
});
