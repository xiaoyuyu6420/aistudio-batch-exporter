// 把 raw-rpc/*.json 转成可读 Markdown（全量格式：USER / MODEL / 可折叠 Thinking）
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const DIR = process.cwd();  // 在含 raw-rpc/ 与 all-sessions.json 的目录下运行
const RAW = join(DIR, 'raw-rpc');
const OUT = join(DIR, 'sessions');
if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true });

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

function quoteBlock(text) {
  return text.replace(/\n/g, '\n> ');
}

function renderSession(title, hist) {
  let md = `# ${title}\n\n`;
  let pendingThinking = [];
  let nUser = 0, nModel = 0, nThink = 0, nEmpty = 0;
  const turns = hist.filter(isTurn);
  for (const t of turns) {
    const isUser = t.includes('user');
    const think = !isUser && t.length > 19 && t[19] === 1;
    const resp = !isUser && t.length > 16 && t[16] === 1;
    const text = mainText(t);
    if (isUser) {
      nUser++;
      if (text) md += `### **USER**\n\n${text}\n\n---\n\n`;
      else nEmpty++;
      pendingThinking = [];
    } else {
      nModel++;
      if (think) {
        nThink++;
        if (text) pendingThinking.push(text);
        // 纯思考轮：等到回复轮一起输出
      } else {
        // 回复轮（resp 标志或旧式无标志）
        md += `### **MODEL**\n\n`;
        if (pendingThinking.length > 0) {
          const joined = pendingThinking.join('\n\n').replace(/\n{3,}/g, '\n\n');
          md += `<details>\n<summary><strong>Thinking</strong></summary>\n\n> ${quoteBlock(joined)}\n\n</details>\n\n`;
          pendingThinking = [];
        }
        if (text) md += `${text}\n\n`;
        md += `---\n\n`;
      }
    }
  }
  // 尾部悬挂的思考轮
  if (pendingThinking.length > 0) {
    const joined = pendingThinking.join('\n\n').replace(/\n{3,}/g, '\n\n');
    md += `### **MODEL**\n\n<details>\n<summary><strong>Thinking</strong></summary>\n\n> ${quoteBlock(joined)}\n\n</details>\n\n---\n\n`;
  }
  return { md, nUser, nModel, nThink, nEmpty: nEmpty + (turns.filter(t => !isTurn(t) && !mainText(t)).length ? 0 : 0) };
}

function safeName(s, i) {
  const clean = (s || 'untitled').replace(/[\\/:*?"<>|#]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'untitled';
  return String(i + 1).padStart(2, '0') + ' - ' + clean;
}

// ---- 主流程 ----
const sessions = JSON.parse(readFileSync(DIR + '/all-sessions.json', 'utf8'));
const index = [];
for (let i = 0; i < sessions.length; i++) {
  const s = sessions[i];
  const file = RAW + '/' + s.id + '.json';
  if (!existsSync(file)) { index.push({ ...s, file: null, error: 'raw missing' }); continue; }
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const hist = findHistory(raw);
  if (!hist) { index.push({ ...s, file: null, error: 'no history' }); continue; }
  const { md, nUser, nModel, nThink } = renderSession(s.title, hist);
  const name = safeName(s.title, i) + '.md';
  writeFileSync(OUT + '/' + name, md, 'utf8');
  index.push({ ...s, file: name, nUser, nModel, nThink, chars: md.length });
}

// 总索引
let idx = `# AI Studio 全部会话导出总索引\n\n导出时间：${new Date().toLocaleString('zh-CN')}  \n共 ${index.length} 个会话。\n\n| # | 标题 | 更新 | 用户轮 | 模型轮 | 思考块 | 字符数 | 文件 |\n|---|------|------|--------|--------|--------|--------|------|\n`;
for (let i = 0; i < index.length; i++) {
  const e = index[i];
  if (!e.file) { idx += `| ${i + 1} | ${e.title} | ${e.updated} | - | - | - | - | ❌ ${e.error} |\n`; continue; }
  idx += `| ${i + 1} | ${e.title} | ${e.updated} | ${e.nUser} | ${e.nModel} | ${e.nThink} | ${e.chars.toLocaleString()} | [${e.file}](sessions/${encodeURIComponent(e.file)}) |\n`;
}
writeFileSync(DIR + '/会话总索引.md', idx, 'utf8');
console.log('done:', index.filter(e => e.file).length, '/', index.length, 'sessions rendered');
console.log('total chars:', index.reduce((a, e) => a + (e.chars || 0), 0).toLocaleString());
