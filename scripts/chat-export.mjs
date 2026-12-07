// Claude Wrapped: reads a claude.ai data export (Settings > Privacy > Export data).
// Accepts the downloaded .zip, the unzipped folder, or conversations.json itself.
// Read-only, and nothing leaves the computer.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { scanChatData } from './chat-core.mjs';

// ---------- minimal zip reader (stored and deflate entries, zip64 sizes) ----------
function readZip(file) {
  const buf = fs.readFileSync(file);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip file');
  let count = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16);
  const z64 = eocd - 20;
  if ((cdOff === 0xffffffff || count === 0xffff) && z64 >= 0 && buf.readUInt32LE(z64) === 0x07064b50) {
    const rec = Number(buf.readBigUInt64LE(z64 + 8));
    count = Number(buf.readBigUInt64LE(rec + 32)); cdOff = Number(buf.readBigUInt64LE(rec + 48));
  }
  const entries = new Map();
  for (let i = 0, p = cdOff; i < count && buf.readUInt32LE(p) === 0x02014b50; i++) {
    const method = buf.readUInt16LE(p + 10);
    let csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    let loc = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    for (let x = p + 46 + nlen; x < p + 46 + nlen + xlen;) {
      const id = buf.readUInt16LE(x), sz = buf.readUInt16LE(x + 2); let q = x + 4;
      if (id === 1) {
        if (usize === 0xffffffff) { usize = Number(buf.readBigUInt64LE(q)); q += 8; }
        if (csize === 0xffffffff) { csize = Number(buf.readBigUInt64LE(q)); q += 8; }
        if (loc === 0xffffffff) { loc = Number(buf.readBigUInt64LE(q)); }
      }
      x += 4 + sz;
    }
    entries.set(name, { method, csize, loc });
    p += 46 + nlen + xlen + clen;
  }
  const read = name => {
    const e = entries.get(name); if (!e) return null;
    const start = e.loc + 30 + buf.readUInt16LE(e.loc + 26) + buf.readUInt16LE(e.loc + 28);
    const raw = buf.subarray(start, start + e.csize);
    if (e.method === 0) return raw;
    if (e.method === 8) return zlib.inflateRawSync(raw);
    throw new Error(`unsupported zip compression in ${name}`);
  };
  return { names: [...entries.keys()], read };
}

function findFile(dir, base, depth = 3) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of ents) if (e.isFile() && e.name === base) return path.join(dir, e.name);
  if (depth > 0) for (const e of ents) if (e.isDirectory()) { const f = findFile(path.join(dir, e.name), base, depth - 1); if (f) return f; }
  return null;
}

// Returns { conversations: [...], projects: [...] | null } from a zip, folder, or json path.
export function loadChatExport(input) {
  const p = path.resolve(input);
  if (!fs.existsSync(p)) throw new Error(`can't find ${p}`);
  const parse = (b, what) => { try { return JSON.parse(b.toString('utf8')); } catch (e) { throw new Error(`${what} isn't valid JSON (${e.message})`); } };
  const st = fs.statSync(p);
  if (st.isDirectory()) {
    const c = findFile(p, 'conversations.json');
    if (!c) throw new Error(`no conversations.json inside ${p}`);
    const pj = findFile(path.dirname(c), 'projects.json', 0);
    return { conversations: parse(fs.readFileSync(c), 'conversations.json'), projects: pj ? parse(fs.readFileSync(pj), 'projects.json') : null };
  }
  const head = Buffer.alloc(2); { const fd = fs.openSync(p, 'r'); fs.readSync(fd, head, 0, 2, 0); fs.closeSync(fd); }
  if (/\.zip$/i.test(p) || head.toString('latin1') === 'PK') {
    const z = readZip(p);
    const cn = z.names.find(n => /(^|\/)conversations\.json$/.test(n));
    if (!cn) throw new Error('this zip has no conversations.json. Is it the claude.ai data export?');
    const pn = z.names.find(n => /(^|\/)projects\.json$/.test(n));
    return { conversations: parse(z.read(cn), 'conversations.json'), projects: pn ? parse(z.read(pn), 'projects.json') : null };
  }
  const pj = path.join(path.dirname(p), 'projects.json');
  return { conversations: parse(fs.readFileSync(p), path.basename(p)), projects: fs.existsSync(pj) ? parse(fs.readFileSync(pj), 'projects.json') : null };
}

export function scanChatExport(input, year) { return scanChatData(loadChatExport(input), year); }
