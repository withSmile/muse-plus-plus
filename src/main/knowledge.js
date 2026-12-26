// 知识库与群文件检索：把资料切块，按与问题的字词重合度挑选最相关的片段
const fs = require('fs');
const path = require('path');

const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.json', '.csv', '.tsv', '.yaml', '.yml', '.xml',
  '.html', '.htm', '.js', '.ts', '.py', '.srt', '.vtt', '.log', '.ini', '.toml']);

function isTextFile(p) { return TEXT_EXT.has(path.extname(p).toLowerCase()); }

function chunk(text, size = 600) {
  const paras = String(text).split(/\n{2,}/);
  const out = [];
  let buf = '';
  for (const p of paras) {
    if ((buf + '\n\n' + p).length > size && buf) { out.push(buf); buf = ''; }
    if (p.length > size) {
      for (let i = 0; i < p.length; i += size) out.push(p.slice(i, i + size));
    } else buf = buf ? buf + '\n\n' + p : p;
  }
  if (buf) out.push(buf);
  return out;
}

// 中英文通用的特征：中文按二元组，英文按单词
function features(text) {
  const s = String(text).toLowerCase();
  const set = new Set();
  for (const w of s.match(/[a-z0-9_]{2,}/g) || []) set.add(w);
  const han = s.replace(/[^\u4e00-\u9fff]/g, '');
  for (let i = 0; i < han.length - 1; i++) set.add(han.slice(i, i + 2));
  return set;
}

function retrieve(store, groupId, query, maxChars = 2500) {
  const docs = [];
  for (const k of store.data.knowledge[groupId] || []) docs.push({ title: k.title, content: k.content });
  for (const f of store.data.files[groupId] || []) {
    if (isTextFile(f.name) && f.size < 2 * 1024 * 1024) {
      try { docs.push({ title: '文件:' + f.name, content: fs.readFileSync(f.path, 'utf8') }); } catch {}
    }
  }
  if (!docs.length) return '';
  const q = features(query);
  const scored = [];
  for (const d of docs) {
    for (const c of chunk(d.content)) {
      const f = features(c);
      let hit = 0;
      for (const t of q) if (f.has(t)) hit++;
      scored.push({ title: d.title, text: c, score: hit / Math.sqrt(f.size + 1) });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  // 资料很少时直接全部带上；否则只带有命中的片段
  const total = docs.reduce((n, d) => n + d.content.length, 0);
  const picked = total <= maxChars ? scored : scored.filter(s => s.score > 0);
  let out = '';
  for (const s of picked) {
    const piece = `《${s.title}》\n${s.text.trim()}\n`;
    if (out.length + piece.length > maxChars) break;
    out += piece + '\n';
  }
  return out.trim();
}

module.exports = { retrieve, isTextFile };
