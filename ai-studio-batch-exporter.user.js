// ==UserScript==
// @name         AI Studio Batch Exporter
// @name:zh-CN   AI Studio 会话批量导出器
// @namespace    local.orange.aistudio
// @version      1.1.1
// @author       xiaoyuyu6420
// @description  Export all your Google AI Studio conversations to Markdown (selective: user messages / thinking / replies), packaged as a single zip.
// @description:zh-CN  批量导出 AI Studio 全部会话为 Markdown，可勾选导出内容（用户消息/思考/回复任意组合），打包成单个 zip。SPA 内点击导航 + 官方 RPC 捕获，不滚动、不渲染页面，百级会话分钟级完成。
// @homepageURL  https://github.com/xiaoyuyu6420/aistudio-batch-exporter
// @supportURL   https://github.com/xiaoyuyu6420/aistudio-batch-exporter/issues
// @license      MIT
// @match        https://aistudio.google.com/*
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==
(function () {
  'use strict';

  /* =====================================================================
   * 模块 1：RPC 捕获（document-start hook）
   * 打开任意会话时，AI Studio 通过 ResolveDriveResource 返回全量对话 JSON。
   * 我们按 promptId 存入内存 Map，并维护一份轻量索引到 sessionStorage。
   * ===================================================================== */
  const STORE = (window.__ASX_STORE = window.__ASX_STORE || new Map());
  const IDX_KEY = '__asx_idx';

  function readIdx() {
    try { return JSON.parse(sessionStorage.getItem(IDX_KEY) || '[]'); } catch (e) { return []; }
  }
  function writeIdx(id, bytes) {
    const idx = readIdx().filter(x => x.id !== id);
    idx.push({ id, bytes, t: Date.now() });
    try { sessionStorage.setItem(IDX_KEY, JSON.stringify(idx.slice(-200))); } catch (e) {}
  }

  function record(rawText) {
    if (!rawText || rawText.length < 200) return;
    const m = rawText.match(/"prompts\/([A-Za-z0-9_-]{20,})"/);
    if (!m) return;
    STORE.set(m[1], rawText);
    writeIdx(m[1], rawText.length);
    console.log('[AI Studio Exporter] captured', m[1], rawText.length, 'chars');
  }

  const oOpen = XMLHttpRequest.prototype.open;
  const oSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__asxu = String(u || ''); return oOpen.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (b) {
    const url = this.__asxu;
    if (url.indexOf('alkalimakersuite') !== -1) {
      this.addEventListener('load', function () { try { record(this.responseText); } catch (e) {} });
    }
    return oSend.apply(this, arguments);
  };
  const oFetch = window.fetch;
  window.fetch = function (input, init) {
    const u = typeof input === 'string' ? input : (input && input.url) || '';
    const p = oFetch.apply(this, arguments);
    if (String(u).indexOf('alkalimakersuite') !== -1) {
      p.then(function (r) { try { r.clone().text().then(record).catch(function () {}); } catch (e) {} }).catch(function () {});
    }
    return p;
  };

  /* =====================================================================
   * 模块 2：对话 JSON → Markdown 解析器
   * 与既有导出方案逐段对齐（475/475 段实测验证）
   * turn 结构：[正文, ..., role在[8], resp标志[16], think标志[19], chunks在[29]]
   * ===================================================================== */
  function isTurn(a) { return Array.isArray(a) && (a.indexOf('user') !== -1 || a.indexOf('model') !== -1); }

  function findHistory(node, depth) {
    depth = depth || 0;
    if (depth > 4 || !Array.isArray(node)) return null;
    for (var k = 0; k < Math.min(5, node.length); k++) if (isTurn(node[k])) return node;
    for (var i = 0; i < node.length; i++) {
      if (Array.isArray(node[i])) { var r = findHistory(node[i], depth + 1); if (r) return r; }
    }
    return null;
  }

  function mainText(turn) {
    var strs = [];
    (function scan(x, d) {
      if (d > 2 || !Array.isArray(x)) return;
      for (var i = 0; i < x.length; i++) {
        var s = x[i];
        if (typeof s === 'string' && s.length > 1 && s !== 'user' && s !== 'model' && s !== 'function') strs.push(s);
        else if (Array.isArray(s)) scan(s, d + 1);
      }
    })(turn.slice(0, 3), 0);
    if (!strs.length) return '';
    return strs.sort(function (a, b) { return b.length - a.length; })[0];
  }

  // 统计 model 输出 chunks 里嵌入的图片（加密 base64 容器）
  function countImages(turn) {
    var n = 0, blobs = [];
    var chunks = turn[29];
    if (Array.isArray(chunks)) {
      chunks.forEach(function (c, ci) {
        if (!Array.isArray(c)) return;
        (function w(x, d) {
          if (typeof x === 'string' && x.length > 1500 && /^[A-Za-z0-9+/]+={0,2}$/.test(x.slice(0, 120))) {
            n++; blobs.push({ chunk: ci, b64: x });
          } else if (Array.isArray(x) && d < 2) x.forEach(function (v) { w(v, d + 1); });
        })(c, 0);
      });
    }
    return { n: n, blobs: blobs };
  }

  // 返回 { md, images: [{path, b64}], stats }
  // opts = { user, think, reply }（均可选，缺省全 true；全 true 时输出与旧版字节级一致）
  function renderSession(title, rawText, opts) {
    if (!opts) opts = { user: true, think: true, reply: true };
    var raw = JSON.parse(rawText);
    var hist = findHistory(raw);
    if (!hist) return { md: '# ' + title + '\n\n（空会话或解析失败）\n', images: [], stats: { turns: 0 } };
    var turns = hist.filter(isTurn);
    var md = '# ' + title + '\n\n';
    var images = [];
    var nUser = 0, nThink = 0, nReply = 0, nImg = 0;
    var pendingThinking = [];
    var lastUser = '';
    function thinkingBlock() {
      var j = pendingThinking.join('\n\n').replace(/\n{3,}/g, '\n\n');
      var ctx = '';
      if (!opts.user && lastUser) {
        var brief = lastUser.replace(/\s+/g, ' ').trim().slice(0, 120);
        ctx = '**背景**：' + brief + (lastUser.length > 120 ? '…' : '') + '\n\n';
      }
      var s = '<details>\n<summary><strong>Thinking</strong></summary>\n\n' + ctx + '> ' + j.replace(/\n/g, '\n> ') + '\n\n</details>\n\n';
      pendingThinking = [];
      return s;
    }
    turns.forEach(function (t, ti) {
      var isUser = t.indexOf('user') !== -1;
      var think = !isUser && t.length > 19 && t[19] === 1;
      var text = mainText(t);
      if (isUser) {
        nUser++;
        if (text) lastUser = text;
        if (opts.user && text) md += '### **USER**\n\n' + text + '\n\n---\n\n';
        pendingThinking = [];
      } else if (think) {
        nThink++;
        if (opts.think && text) pendingThinking.push(text);
      } else {
        nReply++;
        if (!opts.reply && !pendingThinking.length) return;
        md += '### **MODEL**\n\n';
        if (pendingThinking.length) md += thinkingBlock();
        if (opts.reply) {
          if (text) md += text + '\n\n';
          var img = countImages(t);
          if (img.n) {
            nImg += img.n;
            img.blobs.forEach(function (b, bi) {
              var path = 'images/' + ti + '_' + b.chunk + '_' + bi + '.b64';
              images.push({ path: path, text: b.b64 });
            });
            md += '> 🖼 ' + img.n + ' 张生成图（数据见 images/ 目录，官方前端加密存储）\n\n';
          }
        }
        md += '---\n\n';
      }
    });
    if (pendingThinking.length) md += '### **MODEL**\n\n' + thinkingBlock() + '---\n\n';
    return { md: md, images: images, stats: { turns: turns.length, user: nUser, think: nThink, reply: nReply, images: nImg } };
  }

  /* =====================================================================
   * 模块 3：极简 zip（store 模式，无压缩，UTF-8 文件名）
   * ===================================================================== */
  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(buf) {
    var c = 0xFFFFFFFF;
    for (var i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  function dosDateTime(d) {
    var date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    var time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    return { date: date, time: time };
  }
  function makeZip(files) {
    var enc = new TextEncoder();
    var now = dosDateTime(new Date());
    var chunks = [], central = [], offset = 0;
    files.forEach(function (f) {
      var nameB = enc.encode(f.name);
      var data = f.data instanceof Uint8Array ? f.data : enc.encode(f.data);
      var crc = crc32(data);
      var lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034B50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
      lh.setUint16(8, 0, true); lh.setUint16(10, now.time, true); lh.setUint16(12, now.date, true);
      lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true);
      lh.setUint16(26, nameB.length, true);
      chunks.push(new Uint8Array(lh.buffer), nameB, data);
      var ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014B50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true);
      ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true); ch.setUint16(12, now.time, true); ch.setUint16(14, now.date, true);
      ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true);
      ch.setUint16(28, nameB.length, true); ch.setUint32(42, offset, true);
      central.push(new Uint8Array(ch.buffer), nameB);
      offset += 30 + nameB.length + data.length;
    });
    var cdSize = 0;
    central.forEach(function (c) { cdSize += c.length; });
    var end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054B50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
    var all = chunks.concat(central, [new Uint8Array(end.buffer)]);
    var total = all.reduce(function (a, b) { return a + b.length; }, 0);
    var out = new Uint8Array(total), p = 0;
    all.forEach(function (b) { out.set(b, p); p += b.length; });
    return out;
  }

  /* =====================================================================
   * 模块 4：UI 面板 + 批量导出流程
   * ===================================================================== */
  function downloadBlob(data, name) {
    var url = URL.createObjectURL(new Blob([data], { type: 'application/zip' }));
    var a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 3000);
  }
  function safeName(s, i) {
    var clean = (s || 'untitled').replace(/[\\/:*?"<>|#]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'untitled';
    return String(i + 1).padStart(2, '0') + ' - ' + clean + '.md';
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  var UI_CSS = '.asx-panel{position:fixed;bottom:24px;right:24px;z-index:2147483647;background:#1c1d1f;color:#e8eaed;border:1px solid #444;border-radius:10px;font:13px/1.5 system-ui,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.5);min-width:230px;max-width:340px}'
    + '.asx-panel *{box-sizing:border-box}'
    + '.asx-hd{padding:8px 12px;border-bottom:1px solid #333;display:flex;justify-content:space-between;align-items:center;cursor:move;user-select:none}'
    + '.asx-hd b{color:#f9ab00}'
    + '.asx-bd{padding:10px 12px}'
    + '.asx-btn{display:block;width:100%;margin:6px 0;padding:7px 10px;border-radius:6px;border:1px solid #555;background:#2a2b2e;color:#e8eaed;cursor:pointer;font-weight:600}'
    + '.asx-btn:hover{background:#3a3b3e}'
    + '.asx-btn[disabled]{opacity:.45;cursor:not-allowed}'
    + '.asx-row{display:flex;justify-content:space-between;align-items:center;margin:4px 0;font-size:12px}'
    + '.asx-cbs{display:flex;flex-wrap:wrap;gap:2px 12px;margin:6px 0;font-size:12px}'
    + '.asx-cbs label{cursor:pointer;white-space:nowrap}'
    + '.asx-cbs input{accent-color:#f9ab00;vertical-align:-2px;margin-right:3px}'
    + '.asx-bar{height:4px;background:#333;border-radius:2px;margin:8px 0;overflow:hidden}'
    + '.asx-bar i{display:block;height:100%;width:0;background:#f9ab00;transition:width .3s}'
    + '.asx-log{max-height:90px;overflow:auto;font-size:11px;color:#9aa0a6;margin-top:6px;white-space:pre-wrap}'
    + '.asx-min{border:none;background:none;color:#aaa;cursor:pointer;font-size:15px;padding:0 2px}';

  var state = { running: false, abort: false };

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function buildPanel() {
    if (document.getElementById('asx-panel')) return;
    var st = document.createElement('style'); st.textContent = UI_CSS; document.head.appendChild(st);
    var p = el('div', 'asx-panel'); p.id = 'asx-panel';
    var hd = el('div', 'asx-hd');
    var b = el('b', null, '⚡ AI Studio Exporter');
    var minBtn = el('button', 'asx-min', '–'); minBtn.title = '收起';
    hd.appendChild(b); hd.appendChild(minBtn);
    var bd = el('div', 'asx-bd');
    var cur = el('button', 'asx-btn', '导出当前会话 (.md)'); cur.id = 'asx-cur';
    var all = el('button', 'asx-btn', '批量导出全部会话 (.zip)'); all.id = 'asx-all';
    var cbs = el('div', 'asx-cbs');
    function mkCb(id, label) {
      var lb = el('label');
      var cb = el('input'); cb.type = 'checkbox'; cb.checked = true; cb.id = id;
      lb.appendChild(cb); lb.appendChild(document.createTextNode(label));
      return lb;
    }
    cbs.appendChild(mkCb('asx-ck-user', '用户消息'));
    cbs.appendChild(mkCb('asx-ck-think', '思考'));
    cbs.appendChild(mkCb('asx-ck-reply', '回复'));
    var row = el('div', 'asx-row');
    var lb2 = el('label', null, '抓取间隔 '); var num = el('input'); num.id = 'asx-interval'; num.type = 'number'; num.value = '700'; num.min = '0'; num.max = '5000'; num.style.cssText = 'width:48px;background:#222;color:#eee;border:1px solid #555;border-radius:4px';
    lb2.appendChild(num); lb2.appendChild(document.createTextNode(' ms'));
    var iwrap = el('span'); iwrap.id = 'asx-interval-wrap'; iwrap.appendChild(lb2);
    row.appendChild(iwrap);
    var bar = el('div', 'asx-bar'); var barI = el('i'); barI.id = 'asx-prog'; bar.appendChild(barI);
    var lg = el('div', 'asx-log', '就绪。打开会话或去 History 页批量导出。'); lg.id = 'asx-log';
    [cur, all, cbs, row, bar, lg].forEach(function (x) { bd.appendChild(x); });
    p.appendChild(hd); p.appendChild(bd);
    document.body.appendChild(p);

    var collapsed = false;
    minBtn.onclick = function () {
      collapsed = !collapsed;
      bd.style.display = collapsed ? 'none' : '';
      minBtn.textContent = collapsed ? '+' : '–';
    };
    // 拖拽
    var hd = p.querySelector('.asx-hd'), drag = null;
    hd.addEventListener('mousedown', function (e) { drag = { x: e.clientX - p.offsetLeft, y: e.clientY - p.offsetTop }; });
    window.addEventListener('mousemove', function (e) { if (!drag) return; p.style.left = (e.clientX - drag.x) + 'px'; p.style.top = (e.clientY - drag.y) + 'px'; p.style.right = 'auto'; p.style.bottom = 'auto'; });
    window.addEventListener('mouseup', function () { drag = null; });

    p.querySelector('#asx-cur').onclick = exportCurrent;
    p.querySelector('#asx-all').onclick = batchExport;
    updateUiForRoute();
    // SPA 路由变化时刷新按钮状态
    setInterval(updateUiForRoute, 2000);
  }

  function log(msg) {
    var el = document.getElementById('asx-log');
    if (el) { el.textContent += '\n' + msg; el.scrollTop = el.scrollHeight; }
  }
  function setProg(pct) {
    var el = document.getElementById('asx-prog');
    if (el) el.style.width = pct + '%';
  }
  function updateUiForRoute() {
    var cur = document.getElementById('asx-cur');
    if (cur) cur.style.display = /^\/prompts\/[A-Za-z0-9_-]+/.test(location.pathname) ? '' : 'none';
    var all = document.getElementById('asx-all');
    if (all) all.style.display = location.pathname.indexOf('/library') === 0 ? '' : 'none';
    var iw = document.getElementById('asx-interval-wrap');
    if (iw) iw.style.display = location.pathname.indexOf('/library') === 0 ? '' : 'none';
  }

  function currentPromptId() { var m = location.pathname.match(/\/prompts\/([A-Za-z0-9_-]+)/); return m ? m[1] : null; }

  // 读内容勾选（面板未建好时默认全开）
  function getOpts() {
    var g = function (id) { var e = document.getElementById(id); return !e || e.checked !== false; };
    return { user: g('asx-ck-user'), think: g('asx-ck-think'), reply: g('asx-ck-reply') };
  }
  function optsEmpty(o) { return !o.user && !o.think && !o.reply; }

  function exportCurrent() {
    var id = currentPromptId();
    if (!id) return;
    var opts = getOpts();
    if (optsEmpty(opts)) { log('⚠ 至少勾选一项内容（用户消息/思考/回复）'); return; }
    var raw = STORE.get(id);
    if (!raw) { log('⚠ 未捕获到本会话数据。请刷新页面（F5）让脚本抓到，或等脚本加载后重新进入本会话。'); return; }
    var title = id;
    try { title = JSON.parse(raw)[0][4][0] || id; } catch (e) {}
    var r = renderSession(title, raw, opts);
    var files = [{ name: safeName(title, 0), data: r.md }];
    r.images.forEach(function (im) {
      files.push({ name: safeName(title, 0).replace('.md', '') + '/' + im.path, data: im.text });
    });
    downloadBlob(makeZip(files), 'ai-studio-' + id.slice(0, 8) + '.zip');
    log('✓ 已导出：' + title + '（' + r.stats.turns + ' 轮，' + r.stats.images + ' 图）');
  }

  async function batchExport() {
    if (state.running) { state.abort = true; log('中止中…'); return; }
    state.running = true; state.abort = false;
    var btn = document.getElementById('asx-all');
    btn.textContent = '停止并导出已完成部分';
    var interval = parseInt((document.getElementById('asx-interval') || {}).value || '700', 10);
    var opts = getOpts();
    if (optsEmpty(opts)) { log('⚠ 至少勾选一项内容（用户消息/思考/回复）'); state.running = false; btn.textContent = '批量导出全部会话 (.zip)'; return; }

    // 收集链接：滚动列表确保全渲染
    var seen = {};
    var links = [];
    function collect() {
      document.querySelectorAll('a[href^="/prompts/"]').forEach(function (a) {
        var id = a.getAttribute('href').slice(9);
        if (id && !seen[id] && /^[01][A-Za-z0-9_-]{32}$/.test(id)) { seen[id] = 1; links.push({ id: id, title: a.textContent.trim(), el: a }); }
      });
    }
    async function backToLibrary() {
      if (location.pathname.indexOf('/library') === 0) return;
      var back = document.querySelector('a[href="/library"]');
      if (back) back.click(); else { location.href = '/library'; await sleep(2500); }
      await sleep(1500);
    }
    var lastN = -1;
    for (var i = 0; i < 30 && links.length !== lastN; i++) {
      lastN = links.length;
      collect();
      var cont = document.scrollingElement;
      if (cont) cont.scrollTop = cont.scrollHeight;
      var main = document.querySelector('main');
      if (main) main.scrollTop = main.scrollHeight;
      await sleep(400);
    }
    if (!links.length) { log('⚠ 没找到会话链接。请在 History 页使用批量导出。'); state.running = false; return; }
    log('开始批量导出：' + links.length + ' 个会话');

    var files = [], indexRows = [], failed = [];
    for (var n = 0; n < links.length; n++) {
      if (state.abort) { log('已中止。导出已完成部分（' + files.length + ' 个）'); break; }
      var s = links[n];
      setProg(Math.round(n / links.length * 100));
      var a = document.querySelector('a[href="/prompts/' + s.id + '"]');
      if (!a) { failed.push(s.id + ' 链接丢失'); await backToLibrary(); continue; }
      a.click();
      // 等捕获（最多 18s；SPA 缓存已捕获则直接走）
      var got = null;
      for (var w = 0; w < 36; w++) {
        await sleep(500);
        if (STORE.has(s.id)) { got = STORE.get(s.id); break; }
      }
      if (!got) { failed.push(s.id + ' ' + s.title.slice(0, 20) + ' 超时'); log('✗ ' + s.title); await backToLibrary(); continue; }
      try {
        var r = renderSession(s.title, got, opts);
        files.push({ name: safeName(s.title, n), data: r.md });
        r.images.forEach(function (im) { files.push({ name: safeName(s.title, n).replace('.md', '') + '/' + im.path, data: im.text }); });
        indexRows.push('| ' + (n + 1) + ' | ' + s.title + ' | ' + r.stats.turns + ' | ' + r.stats.user + ' | ' + r.stats.think + ' | ' + r.stats.images + ' | ' + safeName(s.title, n) + ' |');
        log('✓ [' + (n + 1) + '/' + links.length + '] ' + s.title.slice(0, 24) + ' ' + r.stats.turns + '轮');
      } catch (e) { failed.push(s.id + ' 解析失败: ' + e.message); }
      if (n < links.length - 1) {
        await backToLibrary();
        await sleep(Math.max(interval, 200));
      }
    }

    var idx = '# AI Studio 会话导出索引\n\n生成：' + new Date().toLocaleString('zh-CN') + '  共 ' + files.filter(f => /\.md$/.test(f.name)).length + ' 个会话。\n\n| # | 标题 | 轮数 | 用户轮 | 思考 | 图 | 文件 |\n|---|------|------|--------|------|----|------|\n' + indexRows.join('\n') + '\n';
    files.unshift({ name: '00 - 索引.md', data: idx });
    if (failed.length) files.push({ name: '99 - 失败清单.txt', data: failed.join('\n') });
    downloadBlob(makeZip(files), 'ai-studio-export-' + new Date().toISOString().slice(0, 10) + '.zip');
    setProg(100);
    log('✅ 完成！zip 已开始下载（' + files.length + ' 个文件）');
    state.running = false;
    btn.textContent = '批量导出全部会话 (.zip)';
  }

  // 启动（SPA 下 body 可能还没就绪）
  function boot() {
    if (document.body) buildPanel();
    else setTimeout(boot, 300);
  }
  if (window === window.top) boot();

  // 暴露核心函数供调试/单测
  window.__ASX = { renderSession: renderSession, makeZip: makeZip, findHistory: findHistory, mainText: mainText, countImages: countImages, STORE: STORE };
})();
