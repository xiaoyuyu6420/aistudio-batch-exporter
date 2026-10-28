// 公开版自包含测试：合成会话数据 → 渲染/内容过滤/zip 全链路校验（不依赖任何真实导出数据）
// 用法：node test-userscript.cjs
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, 'ai-studio-batch-exporter.user.js'), 'utf8');

// ---- mock 浏览器环境（与真实页面隔离） ----
const mem = {};
const mockWindow = { top: { not: 'self' } };
const mockDocument = {
  head: { appendChild() {} },
  body: { appendChild() {} },
  getElementById: () => null,
  createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
  querySelectorAll: () => [],
  querySelector: () => null,
  addEventListener() {},
};
function XHR() {}
XHR.prototype = { open() {}, send() {}, addEventListener() {} };
const mockSession = {
  getItem: (k) => (k in mem ? mem[k] : null),
  setItem: (k, v) => { mem[k] = String(v); },
  removeItem: (k) => { delete mem[k]; },
};
const fn = new Function('window', 'document', 'XMLHttpRequest', 'sessionStorage', 'location', 'setInterval', 'console', SRC);
fn(mockWindow, mockDocument, XHR, mockSession, { pathname: '/library' }, () => 0, { log() {} });

const ASX = mockWindow.__ASX;
if (!ASX) { console.error('FATAL: __ASX 未暴露'); process.exit(1); }
console.log('模块加载 OK:', Object.keys(ASX).join(', '));

// ---- 合成会话：结构对齐真实 ResolveDriveResource 响应 ----
// raw[0][4][0] = 标题；raw[0][13][0] = turn 数组；turn 关键下标 [0]正文 [8]角色 [16]回复标志 [19]思考标志 [32]时间戳
function turn(text, role, marks = {}) {
  const t = new Array(37).fill(null);
  t[0] = text;
  t[8] = role;
  if (marks.think) t[19] = 1;
  if (marks.resp) t[16] = 1;
  if (marks.ts) t[32] = [String(marks.ts), 0];
  return t;
}
const fixture = (() => {
  const promptArr = new Array(14).fill(null);
  promptArr[4] = ['测试会话'];
  promptArr[13] = [[
    turn('用户的问题：写一首关于秋天的诗', 'user'),
    turn('先想一想：秋天、落叶、意象的选择……', 'model', { think: 1 }),
    turn('《秋》\n\n落叶纷纷，风起时……', 'model', { resp: 1 }),
  ]];
  return [promptArr];
})();
const rawText = JSON.stringify(fixture);

let failed = 0;
function check(name, cond) {
  console.log((cond ? '  ✓ ' : '  ✗ ') + name);
  if (!cond) failed++;
}
const count = (md, re) => (md.match(re) || []).length;

// ---- 测试 1：默认渲染（全选） ----
{
  console.log('测试1 默认渲染（用户+思考+回复）');
  const r = ASX.renderSession('测试会话', rawText);
  check('1 个 USER 段', count(r.md, /^### \*\*USER\*\*$/gm) === 1);
  check('1 个 MODEL 段（思考合入回复）', count(r.md, /^### \*\*MODEL\*\*$/gm) === 1);
  check('思考进 <details> 折叠块', count(r.md, /<summary>/g) === 1);
  check('回复正文在', r.md.includes('《秋》'));
  check('stats 口径 user/think/reply = 1/1/1', r.stats.user === 1 && r.stats.think === 1 && r.stats.reply === 1);
}

// ---- 测试 2：内容过滤（三勾选任意组合） ----
{
  console.log('测试2 内容过滤');
  const u = ASX.renderSession('t', rawText, { user: true, think: false, reply: false });
  check('只要用户：USER 1 段 / MODEL 0 段', count(u.md, /^### \*\*USER\*\*$/gm) === 1 && count(u.md, /^### \*\*MODEL\*\*$/gm) === 0);

  const t = ASX.renderSession('t', rawText, { user: false, think: true, reply: false });
  check('只要思考：MODEL 1 段且含折叠块', count(t.md, /^### \*\*MODEL\*\*$/gm) === 1 && count(t.md, /<summary>/g) === 1);
  check('不带用户时自动附背景问题', t.md.includes('**背景**') && t.md.includes('写一首关于秋天的诗'));
  check('背景模式下不含回复正文', !t.md.includes('《秋》'));

  const rp = ASX.renderSession('t', rawText, { user: false, think: false, reply: true });
  check('只要回复：MODEL 1 段且无折叠块', count(rp.md, /^### \*\*MODEL\*\*$/gm) === 1 && count(rp.md, /<summary>/g) === 0);
  check('回复正文在', rp.md.includes('《秋》'));

  const ur = ASX.renderSession('t', rawText, { user: true, think: false, reply: true });
  check('用户+回复：无折叠、无背景行', count(ur.md, /<summary>/g) === 0 && !ur.md.includes('**背景**'));
}

// ---- 测试 3：zip 合法性（含中文文件名） ----
{
  console.log('测试3 zip 输出');
  const files = [
    { name: '01 - 测试会话.md', data: '# 测试\n\n中文内容\n' },
    { name: '01 - 测试会话/0_1_0.b64', data: 'QUJDRA==' },
  ];
  const zipBytes = ASX.makeZip(files);
  check('PK 魔数开头', zipBytes[0] === 0x50 && zipBytes[1] === 0x4b);
  check('字节数符合预期（>100）', zipBytes.length > 100);
  fs.writeFileSync(path.join(__dirname, '_test_out.zip'), Buffer.from(zipBytes));
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 2 : 0);
