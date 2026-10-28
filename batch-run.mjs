// 批量导出 AI Studio 会话：SPA 内导航 + RPC 捕获（需浏览器自动化环境接管已登录页面）
// 用法: const { runBatch } = await import('file:///.../batch-run.mjs'); await runBatch(tab, start, end)
import { writeFileSync, readFileSync, appendFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const DIR = process.cwd();  // 在项目目录下运行，产出 raw-rpc/<id>.json
const RAW_DIR = join(DIR, 'raw-rpc');
const LOG = join(DIR, 'batch-log.txt');
if (!existsSync(RAW_DIR)) mkdirSync(RAW_DIR, { recursive: true });

function log(msg) {
  const line = new Date().toISOString().slice(11, 19) + ' ' + msg;
  try { appendFileSync(LOG, line + '\n', 'utf8'); } catch (e) {}
  console.log(line);
}

const HOOK_JS = `(() => {
  window.__cap = [];
  window.__push = function(rec){ window.__cap.push(rec); };
  const oOpen = XMLHttpRequest.prototype.open, oSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function(m, u) { this.__u = String(u||''); return oOpen.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function(b) {
    const url = this.__u;
    this.addEventListener('load', function() {
      try {
        if (url.indexOf('alkalimakersuite') !== -1) {
          window.__push({ via:'xhr', m: (url.split('MakerSuiteService/')[1]||'').split('?')[0], body: typeof b==='string'? b.slice(0,4000):null, len:(this.responseText||'').length, resp:this.responseText||'' });
        }
      } catch(e){}
    });
    return oSend.apply(this, arguments);
  };
  const oFetch = window.fetch;
  window.fetch = function(input, init) {
    const u = typeof input === 'string' ? input : (input && input.url) || '';
    const p = oFetch.apply(this, arguments);
    if (String(u).indexOf('alkalimakersuite') !== -1) {
      let body = init && typeof init.body === 'string' ? init.body.slice(0,4000) : null;
      p.then(r => r.clone().text().then(t => window.__push({ via:'fetch', m:(String(u).split('MakerSuiteService/')[1]||'').split('?')[0], body, len:t.length, resp:t })).catch(()=>{})).catch(()=>{});
    }
    return p;
  };
  return 'hook-ready';
})()`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function loadSessions() {
  return JSON.parse(readFileSync(DIR + '/all-sessions.json', 'utf8'));
}

export async function runBatch(tab, sessions, start, end) {
  const results = [];
  for (let i = start; i < Math.min(end, sessions.length); i++) {
    const s = sessions[i];
    const entry = { i, id: s.id, title: s.title, ok: false };
    try {
      // 1. 确保 hook 活着
      const hookState = await tab.playwright.evaluate(`!!window.__cap`);
      if (!hookState) {
        const cur = await tab.playwright.evaluate(`location.pathname`);
        if (!cur.includes('/library')) {
          await tab.goto('https://aistudio.google.com/library').catch(() => {});
          await sleep(3000);
        }
        await tab.playwright.evaluate(HOOK_JS);
        log('hook re-injected at ' + i);
      }

      // 2. 确保 library 页（SPA 点击 History 链接）
      const path = await tab.playwright.evaluate(`location.pathname`);
      if (!path.includes('/library')) {
        await tab.playwright.evaluate(`(() => { const a = document.querySelector('a[href="/library"]'); if (a) a.click(); return a ? 'nav' : 'no-history-link'; })()`);
        await sleep(2200);
      }

      // 3. 记录捕获前长度，点击目标会话链接
      const before = await tab.playwright.evaluate(`window.__cap.length`);
      await tab.playwright.evaluate(`(() => {
        const a = document.querySelector('a[href="/prompts/${s.id}"]');
        if (!a) return 'no-link';
        a.click();
        return 'clicked';
      })()`);

      // 4. 轮询等待 ResolveDriveResource 捕获
      let captured = null;
      for (let w = 0; w < 40; w++) {
        await sleep(500);
        const got = await tab.playwright.evaluate(`(() => {
          const fresh = (window.__cap||[]).slice(${before});
          const hit = fresh.find(c => c.m === 'ResolveDriveResource' && c.resp && c.resp.indexOf('${s.id}') !== -1);
          return hit ? { len: hit.len, resp: hit.resp } : { pending: fresh.length };
        })()`);
        if (got && got.resp) { captured = got; break; }
      }

      if (captured) {
        // resp 可能超出 evaluate 返回上限（~790KB），从页面侧分块取回
        const meta = await tab.playwright.evaluate(`(function(){ return window.__cap.length; })()`);
        // 找到命中条目的索引
        const hitIdx = await tab.playwright.evaluate(`(function(){
          for (let k = 0; k < window.__cap.length; k++) {
            const c = window.__cap[k];
            if (c.m === 'ResolveDriveResource' && c.resp && c.resp.indexOf('${s.id}') !== -1) return k;
          }
          return -1;
        })()`);
        let full = '';
        if (hitIdx >= 0) {
          const total = await tab.playwright.evaluate(`window.__cap[${hitIdx}].resp.length`);
          const CHUNK = 100000;
          for (let off = 0; off < total; off += CHUNK) {
            const piece = await tab.playwright.evaluate(`window.__cap[${hitIdx}].resp.slice(${off}, ${off + CHUNK})`);
            full += piece;
          }
        }
        writeFileSync(RAW_DIR + '/' + s.id + '.json', full, 'utf8');
        entry.ok = true;
        entry.bytes = full.length;
        log(`[${i}] OK ${s.id} (${full.length} chars) ${s.title.slice(0, 20)}`);
      } else {
        entry.error = 'no capture in 20s';
        log(`[${i}] MISS ${s.id} ${s.title.slice(0, 20)}`);
      }

      // 5. 清空缓冲，SPA 返回 library
      await tab.playwright.evaluate(`window.__cap = []; 'cleared'`).catch(() => {});
      await tab.playwright.evaluate(`(() => { const a = document.querySelector('a[href="/library"]'); if (a) a.click(); return 'back'; })()`).catch(() => {});
      await sleep(1800);
    } catch (e) {
      entry.error = String(e.message || e).slice(0, 200);
      log(`[${i}] ERR ${s.id} ${entry.error}`);
      // 尽力恢复到 library
      try {
        await tab.goto('https://aistudio.google.com/library').catch(() => {});
        await sleep(3500);
        await tab.playwright.evaluate(HOOK_JS);
      } catch (e2) {}
    }
    results.push(entry);
  }
  return results;
}
