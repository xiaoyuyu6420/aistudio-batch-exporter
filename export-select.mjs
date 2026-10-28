// 按内容类型选择性导出会话（数据源：raw-rpc/*.json 权威原始数据）
// 用法：node export-select.mjs [--user] [--think] [--reply] [--merge]
//   --user  用户消息（带本地时间戳）   --think 思考过程   --reply 模型回复（不含思考）
//   三个都不传 = 全部；--merge 额外合并成单个大文件（喂 AI 语料用）
// 输出：exports/<组合名>/NN - 标题.md + 00 - 索引.md（+ 全量合并.md）
// 解析逻辑与 parse-all.mjs / userscript 对齐（475/475 基准同源）
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const RAW = join(root, 'raw-rpc');

// ---- 参数 ----
const argv = process.argv.slice(2);
if (argv.includes('-h') || argv.includes('--help')) {
  console.log(`用法: node export-select.mjs [--user] [--think] [--reply] [--merge]
  --user   只含用户消息（带本地时间戳）
  --think  只含思考过程（不勾用户时自动带背景问题）
  --reply  只含模型回复正文（不含思考）
  不传任何内容开关 = 三项全要。--merge = 额外输出单个合并大文件。`);
  process.exit(0);
}
const flags = {
  user: argv.includes('--user'),
  think: argv.includes('--think'),
  reply: argv.includes('--reply'),
  merge: argv.includes('--merge'),
};
if (!flags.user && !flags.think && !flags.reply) { flags.user = flags.think = flags.reply = true; }
const combo = [flags.user && 'user', flags.think && 'think', flags.reply && 'reply'].filter(Boolean).join('+') || 'all';
const OUT = join(root, 'exports', combo === 'user+think+reply' ? 'all' : combo);
if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true });

// ---- 解析（与 parse-all.mjs 同源逻辑） ----
function isTurn(a) { return Array.isArray(a) && (a.includes('user') || a.includes('model')); }
function findHistory(node, depth = 0) {
  if (depth > 4 || !Array.isArray(node)) return null;
  if (node.slice(0, 5).some(isTurn)) return node;
  for (const c of node) { const r = Array.isArray(c) && findHistory(c, depth + 1); if (r) return r; }
  return null;
}
function mainText(turn) {
  const strs = [];
  (function scan(x, d) {
    if (d > 2 || !Array.isArray(x)) return;
    for (const s of x) {
      if (typeof s === 'string' && s.length > 1 && s !== 'user' && s !== 'model' && s !== 'function') strs.push(s);
      else if (Array.isArray(s)) scan(s, d + 1);
    }
  })(turn.slice(0, 3), 0);
  if (strs.length === 0) return '';
  return strs.sort((a, b) => b.length - a.length)[0];
}
function turnTs(t) {
  const v = Array.isArray(t[32]) ? t[32][0] : (Array.isArray(t[30]) ? t[30][0] : null);
  const sec = Number(v);
  return Number.isFinite(sec) && sec > 0 ? sec : null;
}
const fmtTs = sec => {
  const d = new Date(sec * 1000), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fmtDate = sec => fmtTs(sec).slice(0, 10);
// 生成图计数（只计数不落盘，原件在抓取 zip 的 images/ 里）
function countImages(turn) {
  let n = 0;
  const chunks = turn[29];
  if (!Array.isArray(chunks)) return 0;
  for (const c of chunks) {
    if (!Array.isArray(c)) continue;
    (function w(x, d) {
      if (typeof x === 'string' && x.length > 1500 && /^[A-Za-z0-9+/]+={0,2}$/.test(x.slice(0, 120))) n++;
      else if (Array.isArray(x) && d < 2) x.forEach(v => w(v, d + 1));
    })(c, 0);
  }
  return n;
}
const oneLine = s => s.replace(/\s+/g, ' ').trim();
const bgLine = u => `> **背景问题**：${oneLine(u).slice(0, 120)}${u.length > 120 ? '…' : ''}\n\n`;

// ---- 渲染 ----
// 会话最后更新时间（raw[0][4][4][0] = ["秒", 纳秒]，69/69 有）；turn 级 t[32] 稀疏（约 18%），有则盖、无则省略
function sessionUpdated(raw) {
  try { const v = Number(raw[0][4][4][0][0]); return Number.isFinite(v) && v > 1.6e9 ? v : null; } catch { return null; }
}
function renderSession(title, hist, updatedSec) {
  let md = `# ${title}\n\n`;
  if (updatedSec) md += `> 最后更新：${fmtTs(updatedSec)}\n\n`;
  let pendingThinking = [];
  let pendingThinkTs = null;
  let lastUser = '';
  const n = { user: 0, think: 0, reply: 0 };
  let minTs = null, maxTs = null;
  const seeTs = t => { const s = turnTs(t); if (s) { if (!minTs || s < minTs) minTs = s; if (!maxTs || s > maxTs) maxTs = s; } return s; };

  const emitThinking = (tsSec) => {
    n.think++;
    md += `## 💭 思考${tsSec ? ' · ' + fmtTs(tsSec) : ''}\n\n`;
    if (!flags.user && lastUser) md += bgLine(lastUser);
    md += `${pendingThinking.join('\n\n').replace(/\n{3,}/g, '\n\n')}\n\n`;
    pendingThinking = [];
    pendingThinkTs = null;
  };

  for (const t of hist.filter(isTurn)) {
    const isUser = t.includes('user');
    const think = !isUser && t.length > 19 && t[19] === 1;
    const text = mainText(t);
    if (isUser) {
      if (text) lastUser = text;       // 即使不导出用户，也留作思考背景
      pendingThinking = [];            // 用户重新发话 → 上一轮悬挂思考作废（与基准行为一致）
      pendingThinkTs = null;
      if (flags.user && text) {
        n.user++;
        const sec = seeTs(t);
        md += `## 👤 用户${sec ? ' · ' + fmtTs(sec) : ''}\n\n${text}\n\n`;
      }
    } else if (think) {
      if (flags.think && text) { pendingThinking.push(text); pendingThinkTs = turnTs(t) || pendingThinkTs; }
      else seeTs(t);
    } else {
      if (pendingThinking.length) emitThinking(seeTs(t) || pendingThinkTs);
      else seeTs(t);
      if (flags.reply) {
        n.reply++;
        const sec = turnTs(t);
        md += `## 🤖 回复${sec ? ' · ' + fmtTs(sec) : ''}\n\n`;
        if (text) md += `${text}\n\n`;
        const img = countImages(t);
        if (img) md += `> 🖼 ${img} 张生成图（加密存储，原件见抓取 zip）\n\n`;
      }
    }
  }
  if (pendingThinking.length) emitThinking(pendingThinkTs); // 尾部悬挂思考
  return { md, ...n, range: minTs ? [minTs, maxTs] : null };
}

// ---- 主流程 ----
const sessions = JSON.parse(readFileSync(join(root, 'all-sessions.json'), 'utf8'));
const index = [];
const merged = [];
for (let i = 0; i < sessions.length; i++) {
  const s = sessions[i];
  const file = join(RAW, s.id + '.json');
  if (!existsSync(file)) { index.push({ ...s, file: null, error: 'raw missing' }); continue; }
  const rawObj = JSON.parse(readFileSync(file, 'utf8'));
  const hist = findHistory(rawObj);
  if (!hist) { index.push({ ...s, file: null, error: 'no history' }); continue; }
  const r = renderSession(s.title, hist, sessionUpdated(rawObj));
  const clean = (s.title || 'untitled').replace(/[\\/:*?"<>|#]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'untitled';
  const name = String(i + 1).padStart(2, '0') + ' - ' + clean + '.md';
  writeFileSync(join(OUT, name), r.md, 'utf8');
  if (flags.merge) merged.push(r.md);
  const range = r.range ? `${fmtDate(r.range[0])} ~ ${fmtDate(r.range[1])}` : '-';
  index.push({ ...s, file: name, nUser: r.user, nThink: r.think, nReply: r.reply, chars: r.md.length, range });
}

let idx = `# 选择性导出索引 · ${combo}\n\n生成：${new Date().toLocaleString('zh-CN')}  \n勾选：${flags.user ? '☑' : '☐'}用户 ${flags.think ? '☑' : '☐'}思考 ${flags.reply ? '☑' : '☐'}回复  共 ${index.filter(e => e.file).length} 个会话。\n\n| # | 标题 | 更新 | 时间范围 | 用户 | 思考 | 回复 | 字符数 | 文件 |\n|---|------|------|----------|------|------|------|--------|------|\n`;
for (let i = 0; i < index.length; i++) {
  const e = index[i];
  if (!e.file) { idx += `| ${i + 1} | ${e.title} | ${e.updated} | - | - | - | - | - | ❌ ${e.error} |\n`; continue; }
  idx += `| ${i + 1} | ${e.title} | ${e.updated} | ${e.range} | ${e.nUser} | ${e.nThink} | ${e.nReply} | ${e.chars.toLocaleString()} | [${e.file}](${encodeURIComponent(e.file)}) |\n`;
}
writeFileSync(join(OUT, '00 - 索引.md'), idx, 'utf8');
if (flags.merge) writeFileSync(join(OUT, '全量合并.md'), merged.join('\n\n---\n\n'), 'utf8');

const ok = index.filter(e => e.file);
const tot = k => ok.reduce((a, e) => a + e[k], 0);
console.log(`✅ exports/${combo === 'user+think+reply' ? 'all' : combo}/  ${ok.length}/${index.length} 会话`);
console.log(`   用户消息 ${tot('nUser')} 条 | 思考 ${tot('nThink')} 组 | 回复 ${tot('nReply')} 条 | 共 ${tot('chars').toLocaleString()} 字符${flags.merge ? ' | 已合并全量合并.md' : ''}`);
