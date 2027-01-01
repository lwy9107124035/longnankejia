/**
 * End-to-end browser test for the 龙南客家非遗数字助手 site.
 *
 * Drives the locally installed Chrome over the DevTools protocol with no external
 * dependencies, because the failure modes that matter here (a texture that 404s after
 * a folder rename, a tab that throws, an avatar image that never decodes) are only
 * visible once the page actually runs.
 *
 *   node tests/run_site_tests.mjs            # headless, writes shots to .cache/test-shots
 *   node tests/run_site_tests.mjs --headed   # watch it run
 *
 * Exits non-zero on the first failing assertion group.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { startSiteServer } from './helpers/site-server.mjs';
import { runSecurityRegression } from './helpers/browser-security.mjs';
import { runCollaborationRegression } from './helpers/browser-collaboration.mjs';
import { createAdminBackend } from './helpers/admin-harness.mjs';
import { migrateRecordStorage } from '../functions/_lib/admin-records.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = path.join(ROOT, '.cache', 'test-shots');
const PORT = 8931;
const CDP_PORT = 9333;
const BASE = process.env.SITE_TEST_URL || `http://127.0.0.1:${PORT}`;
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
// --only=7c,7d,4e 只跑指定小节（反向用例逐个变异时要跑几十遍，整套一遍 4 分钟跑不起）
const ONLY = ((process.argv.find((a) => a.startsWith('--only=')) || '').split('=')[1] || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

const results = [];
let passed = 0;
let failed = 0;

function check(name, ok, detail = '') {
  results.push(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  ok ? passed++ : failed++;
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + detail : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ server */
async function startServer() {
  if (!process.argv.includes('--current-storage')) return startSiteServer({ root: ROOT, port: PORT, base: BASE });
  const backend = createAdminBackend(), images = createAdminBackend({ schema: 'media' });
  backend.env.ADMIN_MEDIA_DB = images.db;
  backend.sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations/admin/0002_content_records.sql'), 'utf8'));
  await migrateRecordStorage(backend.db, { value: structuredClone(globalThis.HeritageContent.defaults), revision: 0 });
  const server = await startSiteServer({ root: ROOT, port: PORT, base: BASE, backend });
  server.on('close', () => images.close()); return server;
}

/* --------------------------------------------------------------------- cdp */
class Page {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = []; }

  static async attach(targetUrl) {
    const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
    const list = await res.json();
    const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && (!targetUrl || t.id === targetUrl));
    if (!page) throw new Error('no debuggable page; is Chrome up?');
    return Page.connect(page.webSocketDebuggerUrl);
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    const p = new Page(ws);
    ws.addEventListener('message', (ev) => p.onMessage(JSON.parse(ev.data)));
    return p;
  }

  onMessage(msg) {
    if (msg.id && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      return;
    }
    this.handlers.forEach((h) => h(msg));
  }

  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    // Chrome 中途没了的话，这个 Promise 永远不该悬着——曾经让整个套件静默挂死二十分钟
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时 90s（Chrome 是否已经退了？）`));
      }, 90000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
    });
  }

  on(handler) { this.handlers.push(handler); }

  async evaluate(expression, awaitPromise = false) {
    const r = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise,
    });
    if (r.exceptionDetails) throw new Error('page threw: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
}

async function launchChrome(headed) {
  // 上一轮残留的实例会占住调试端口，attach() 就会抓到那个旧页面——测试结果看着全绿但不可信
  try {
    const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) throw new Error(`端口 ${CDP_PORT} 上已有 Chrome 在跑（上一轮没退干净），先关掉它再跑`);
  } catch (e) {
    if (/已有 Chrome/.test(e.message)) throw e;
  }
  const profile = path.resolve(os.tmpdir(), 'alan-chrome-profile');
  if (path.dirname(profile) !== path.resolve(os.tmpdir())) throw new Error('invalid test profile path');
  fs.rmSync(profile, { recursive: true, force: true });
  const args = [
    '--remote-debugging-port=' + CDP_PORT,
    '--user-data-dir=' + path.join(os.tmpdir(), 'alan-chrome-profile'),
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--allow-file-access-from-files',
    // 语音输入那节要真的走一遍录音：无头环境给一个假麦克风（发的是嘟嘟音），
    // 并自动同意授权弹窗——被拒那条路径另有断言，用 stub 显式制造。
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    headed ? '' : '--headless=new',
    'about:blank',
  ].filter(Boolean);
  const proc = spawn(CHROME, args, { stdio: 'ignore' });
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (r.ok) return proc;
    } catch { /* not listening yet */ }
    await sleep(250);
  }
  throw new Error('Chrome did not open a debugging port');
}

/** proc.kill() 只发 SIGTERM，Chrome 的整棵子进程树会继续占着端口，所以按 PID 连树一起收。 */
function killChrome(proc) {
  if (!proc || proc.killed) return;
  proc.kill();
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  }
}

/* ------------------------------------------------------------------ helpers */
/** Wait until `fn` (a JS expression returning boolean) is true in the page. */
async function until(page, expr, ms = 6000, label = expr) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try { if (await page.evaluate(`!!(${expr})`)) return true; } catch { /* transient */ }
    await sleep(120);
  }
  return false;
}

async function reloadPage(target) {
  const previous = await target.evaluate('performance.timeOrigin');
  await target.send('Page.reload');
  if (!await until(target, `performance.timeOrigin!==${previous} && document.readyState==='complete' && !!window.Store && !!window.Admin`, 10000)) throw new Error('Reload did not finish.');
}

async function shot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(SHOTS, name + '.png'), Buffer.from(data, 'base64'));
}

/* -------------------------------------------------------------------- suite */
async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const consoleErrors = [];
  const netFailures = [];
  const netRequests = [];
  const pendingRequests = new Map();
  const expectedFailures = new Set();
  const page = await Page.attach();

  page.on((m) => {
    if (m.method === 'Log.entryAdded') {
      const e = m.params.entry;
      if (e.level === 'error' && !expectedFailures.has(e.networkRequestId)) consoleErrors.push(`[${e.source}] ${e.text}`);
    }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      consoleErrors.push('uncaught: ' + (d.exception?.description || d.text).split('\n')[0]);
    }
    if (m.method === 'Network.requestWillBeSent') {
      netRequests.push(m.params.request.url);
      pendingRequests.set(m.params.requestId, m.params.request.url);
      if (m.params.request.url.endsWith('/api/admin/sync') && m.params.request.postData) {
        const body = JSON.parse(m.params.request.postData);
        if (body.action === 'login' && body.credential === 'wrong-password') expectedFailures.add(m.params.requestId);
      }
    }
    if (m.method === 'Network.loadingFailed') {
      // errorText alone can't be filtered by host, and the README promises third-party
      // unreachability doesn't count as a site defect — so carry the URL through.
      const u = pendingRequests.get(m.params.requestId) || '';
      netFailures.push(m.params.errorText + ' ' + (m.params.type || '') + ' ' + u.replace(BASE, ''));
    }
    if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) {
      if (!expectedFailures.has(m.params.requestId)) netFailures.push(m.params.response.status + ' ' + m.params.response.url.replace(BASE, ''));
    }
  });

  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Network.enable');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 900, deviceScaleFactor: 2, mobile: true });

  console.log('\n1. cold load');
  await page.send('Page.navigate', { url: BASE + '/index.html' });
  check('page reaches readyState complete', await until(page, 'document.readyState==="complete"', 8000));
  check('title is the assistant', (await page.evaluate('document.title')).includes('龙南客家非遗数字助手'));

  if (ONLY.length) {
    // 7c / 7d / 4e 各节只依赖冷启动后的 DOM（面板元素一直在文档里），可以单独跑
    await page.evaluate(`document.querySelector('[data-panel="panelDiancang"]').click()`);
    if (ONLY.includes('7')) await sectionDiancang();
    if (ONLY.includes('7c')) await sectionDcFind();
    if (ONLY.includes('7d')) await sectionHometown();
    if (ONLY.includes('answers')) await sectionAnswers();
    if (ONLY.includes('4e')) { await page.evaluate(`document.querySelector('[data-panel="panelChat"]').click()`); await sectionVoice(); }
    if (ONLY.includes('3d')) { await section3dModels(); await sectionCloth(); }
    if (ONLY.includes('8')) await sectionAccess();
    if (ONLY.includes('kepu-crud')) await sectionKepuCrud();
    if (ONLY.includes('content-sync')) await sectionContentSync();
    if (ONLY.includes('security-audit') || ONLY.includes('security-regression')) await runSecurityRegression({ page, Page, BASE, CDP_PORT, ROOT, check, until, reloadPage, shot });
    if (ONLY.includes('collaboration') || ONLY.includes('collaboration-recheck')) await runCollaborationRegression({ page, Page, BASE, CDP_PORT, ROOT, check, until, reloadPage, shot });
    if (ONLY.includes('admin')) await sectionAdminDevices();
    if (ONLY.includes('dialect')) await sectionDialect();
    if (ONLY.includes('rhyme')) await sectionRhyme();
    if (ONLY.includes('dialogue')) await sectionConversation();
    return { passed, failed, results };
  }

  console.log('\n2. 数字人形象 (the swapped avatar)');
  check('hero avatar element exists', await until(page, 'document.querySelector("#avatarWrap img.avatar")'));
  const av = await page.evaluate(`(() => { const i = document.querySelector('#avatarWrap img.avatar');
    return i ? { src: i.getAttribute('src'), ok: i.complete && i.naturalWidth > 0, w: i.naturalWidth, h: i.naturalHeight,
                 box: (() => { const r = i.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })() } : null; })()`);
  check('hero avatar decoded from the new PNG', av && av.ok && av.w === 520, av && JSON.stringify(av));
  check('hero avatar is drawn at a usable size', av && av.box[1] >= 120, av && av.box.join('x'));

  // 三层切片必须严格重合，否则眨眼/口型会画歪
  const layers = await page.evaluate(`(() => {
    const g = (s) => { const e = document.querySelector(s); if (!e) return null;
      const r = e.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
               nat: [e.naturalWidth, e.naturalHeight], op: getComputedStyle(e).opacity,
               anim: getComputedStyle(e).animationName }; };
    return { base: g('.avatar-stage img.avatar'), blink: g('.avatar-blink'), mouth: g('.avatar-mouth') };
  })()`);
  const aligned = ['base', 'blink', 'mouth'].every((k) => layers[k]) &&
    layers.blink.x === layers.base.x && layers.blink.y === layers.base.y &&
    layers.blink.w === layers.base.w && layers.blink.h === layers.base.h &&
    layers.mouth.w === layers.base.w;
  check('眨眼层与口型层和底图完全对齐', aligned,
    aligned ? '' : JSON.stringify(layers));
  check('三层都是同一张 520x912 画布', ['base', 'blink', 'mouth'].every((k) => layers[k].nat.join('x') === '520x912'),
    ['base', 'blink', 'mouth'].map((k) => layers[k].nat.join('x')).join(' '));
  check('待机时口型层不可见', layers.mouth.op === '0', layers.mouth.op);
  check('眨眼动画在跑', layers.blink.anim === 'avatarBlink', layers.blink.anim);
  const talking = await page.evaluate(`(() => {
    const w = document.getElementById('avatarWrap');
    w.classList.add('is-talking');
    const out = {
      stage: getComputedStyle(document.querySelector('.avatar-stage')).animationName,
      mouth: getComputedStyle(document.querySelector('.avatar-mouth')).animationName
    };
    w.classList.remove('is-talking');
    return out;
  })()`);
  check('说话状态切到点头动画', talking.stage === 'avatarTalk', talking.stage);
  check('说话状态口型层开始开合', talking.mouth === 'avatarMouth', talking.mouth);
  await shot(page, '01-hero');

  console.log('\n2b. 3D 资源要等点开视图才加载');
  const heavy = (u) => /vendor\/three\.min\.js|assets\/(?:model-)?textures\//.test(u);
  const earlyHeavy = netRequests.filter(heavy);
  check('首屏一个 3D 资源都不请求', earlyHeavy.length === 0,
    earlyHeavy.slice(0, 2).map((u) => u.split('/').pop()).join(' | '));
  check('未点开时 3D 尚未启动', await page.evaluate(`window.Showcase3D.booted() === false`));

  console.log('\n3. tab navigation');
  for (const [tab, panel] of [['panelChat', 'panelChat'], ['panelHeritage', 'panelHeritage'], ['panel3d', 'panel3d'], ['panelDiancang', 'panelDiancang']]) {
    await page.evaluate(`document.querySelector('[data-panel="${tab}"]').click()`);
    const on = await until(page, `document.getElementById('${panel}').classList.contains('active')`, 3000);
    check('tab 打开 ' + tab, on);
  }
  check('切到 3D 视图后才加载引擎与贴图', await until(page, `window.Showcase3D.booted()`, 25000));
  check('three.js 确实是在这一刻才请求的', netRequests.some(heavy));

  console.log('\n4a. 问答 panel — 本地知识库引擎（确定性路径）');
  // The shipped config points at a live LLM endpoint, so pin the engine to the local
  // knowledge base here; otherwise these assertions measure the provider, not the app.
  await page.evaluate(`localStorage.setItem('nfyj_api_config', JSON.stringify({ mode: 'rules' }))`);
  await page.send('Page.navigate', { url: BASE + '/index.html' });
  await until(page, 'document.readyState==="complete"', 8000);
  await page.evaluate(`document.querySelector('[data-panel="panelChat"]').click()`);
  check('answer status stays pending before the first question',
    await until(page, `document.getElementById('engineStatus').textContent === '回答方式：待提问'`, 4000));
  const chips = await page.evaluate(`[...document.querySelectorAll('.chip')].map(c => c.dataset.q)`);
  check('quick questions present', chips.length >= 4, chips.length + ' chips');
  for (const q of chips) {
    // ask() drops a question while the previous answer is still typing, so wait for idle
    await until(page, `!document.getElementById('sendBtn').disabled`, 15000);
    const before = await page.evaluate(`document.querySelectorAll('.msg-bot').length`);
    const t0 = Date.now();
    await page.evaluate(`[...document.querySelectorAll('.chip')].find(c => c.dataset.q === ${JSON.stringify(q)}).click()`);
    const got = await until(page, `document.querySelectorAll('.msg-bot').length > ${before}
      && [...document.querySelectorAll('.msg-bot .msg-bubble')].some(b => b.textContent.trim().length > 8)`, 12000);
    check('local answer: ' + q, got, Date.now() - t0 + 'ms');
  }
  const beforeFree = await page.evaluate(`document.querySelectorAll('.msg-bot').length`);
  await until(page, `!document.getElementById('sendBtn').disabled`, 15000);
  await page.evaluate(`(() => { const i = document.getElementById('chatInput');
    i.value = '围屋有什么特点？'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await page.evaluate(`document.getElementById('sendBtn').click()`);
  check('input locks while 阿蓝 is answering', await until(page, `document.getElementById('sendBtn').disabled`, 1500));
  check('free-text question gets an answer',
    await until(page, `document.querySelectorAll('.msg-bot').length > ${beforeFree}`, 12000));
  const botAv = await page.evaluate(`(() => { const i = document.querySelector('.msg-bot .msg-avatar img');
    return i ? (i.complete && i.naturalWidth > 0) : false; })()`);
  check('chat bubble shows the new 阿蓝 face', botAv);
  await shot(page, '02-chat');

  // 关键词命中比的是清洗后的原句。之前比的是 2-gram 拼出来的字符串
  // （「你们们在在做什什么…」），明明写在关键词表里的问题也永远匹配不上。
  const kwBefore = await page.evaluate(`document.querySelectorAll('.msg-bot').length`);
  await until(page, `!document.getElementById('sendBtn').disabled`, 15000);
  await page.evaluate(`(() => { const i = document.getElementById('chatInput');
    i.value = '你们在做什么'; i.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('sendBtn').click(); })()`);
  await until(page, `document.querySelectorAll('.msg-bot').length > ${kwBefore}`, 12000);
  // 答复是打字机逐字出来的，读早了只能看到半句
  const kwHit = await until(page, `[...document.querySelectorAll('.msg-bot .msg-bubble')]
    .pop().textContent.indexOf('南昌大学') > -1`, 20000);
  const kwAns = await page.evaluate(
    `[...document.querySelectorAll('.msg-bot .msg-bubble')].pop().textContent`);
  check('写在关键词表里的问题必须命中本地库', kwHit, kwAns.slice(0, 56));

  console.log('\n4b. 问答 panel — 线上大模型（外部依赖，只验证不挂死）');
  await page.evaluate(`localStorage.removeItem('nfyj_api_config')`);
  await page.send('Page.navigate', { url: BASE + '/index.html' });
  await until(page, 'document.readyState==="complete"', 8000);
  await page.evaluate(`document.querySelector('[data-panel="panelChat"]').click()`);
  const apiBefore = await page.evaluate(`document.querySelectorAll('.msg-bot').length`);
  const apiT0 = Date.now();
  await page.evaluate(`document.querySelector('.chip').click()`);
  const apiGot = await until(page, `document.querySelectorAll('.msg-bot').length > ${apiBefore}
    && [...document.querySelectorAll('.msg-bot .msg-bubble')].some(b => b.textContent.trim().length > 8)`, 30000);
  // A slow or unreachable provider must still yield an answer through the local fallback.
  check('api mode still returns an answer', apiGot, Date.now() - apiT0 + 'ms');
  if (!apiGot) console.log('        note: the live endpoint never answered within 30s');

  await sectionAnswers();
  async function sectionAnswers() {
  console.log('\n4c. 接口失败时保留相关原文和重试提示');
  // Block-listing the API host via CDP proved flaky, so drive the failure path
  // directly: reject fetch, then call ApiEngine.ask and inspect what comes back.
  const fb = await page.evaluate(`(async () => {
    const orig = window.fetch;
    window.fetch = () => Promise.reject(new Error('forced failure for test'));
    let out;
    try {
      const e = new window.AnswerEngine.ApiEngine();
      const r = await e.ask('什么是客家蓝染？');
      const bubble = document.createElement('div');
      window.UI.Chat.addSources(bubble, r.sources, r.showExcerpts);
      out = { text: r.text, source: r.source, route: r.route, excerpt: bubble.querySelector('details[open] .msg-source-quote')?.textContent };
    } finally { window.fetch = orig; }
    return out;
  })()`, true);
  check('接口失败时展开可读的馆内原文', /蓝草制取靛蓝/.test(fb.excerpt || '') && /三浸三晒三发酵/.test(fb.excerpt || ''), fb.excerpt);
  check('回落来源标注为本地知识库', fb.source === 'rules', String(fb.source));
  check('未完成的回答提示重试，相关原文与回答分开显示', fb.route==='unanswered' && /重试/.test(fb.text) && !/蓝草|三浸三晒/.test(fb.text));

  console.log('\n4d. 文化问答先生成再审核，证据冲突明确说明');
  const routing = await page.evaluate(`(async () => {
    const orig=window.fetch, calls=[];const e=new AnswerEngine.ApiEngine();
    window.fetch=async(_url,init)=>{
      const messages=JSON.parse(init.body).messages;
      const audit=messages[0].content.startsWith('你是资料一致性审核员');
      calls.push(audit?'audit':'draft');
      const content=JSON.stringify(audit
        ? {checks:[{index:0,supported:true,answersQuestion:true,support:['1.1']}]}
        : messages.at(-1).content.includes('几岁') ? {parts:[],gaps:['现在几岁']}
        : {parts:[{text:'赣南客家蓝染以蓝草制取靛蓝。',evidence:['1.1']}],gaps:[]});
      return {ok:true,json:async()=>({choices:[{message:{content}}]})};
    };
    try {
      const hit=await e.ask('什么是客家蓝染？'),overviewCalls=calls.slice();
      const detail=await e.ask('黄竹英现在几岁？');
      const grounded=e._fallback.rank('织带和竹编的工具有什么区别？');
      const unknown=e._fallback.rank('潮汕工夫茶的冲泡步骤是什么');
      window.fetch=()=>Promise.reject(new Error('forced failure'));
      const weak=await e.ask('潮汕工夫茶的冲泡步骤是什么');
      return {hit,overviewCalls,detail,calls,topics:grounded.subjects,context:grounded.chunks.map(c=>c.text).join(' '),unknown:!!unknown.hit,weak};
    } finally {window.fetch=orig;}
  })()`,true);
  check('文化概述经过生成和独立来源审核',routing.overviewCalls.join()==='draft,audit' && routing.hit.evidenceChecked && routing.hit.source==='api'
    && routing.hit.sources.some(s=>s.quote?.includes('蓝草制取靛蓝')));
  check('具体问题调用模型，空草稿不送审',routing.calls.join()==='draft,audit,draft');
  check('访谈年龄记录矛盾时说明原因，保留出处',routing.detail.route==='uncovered-detail' && /黄竹英年龄存在不同表述.*不能/.test(routing.detail.text)
    && !/岁时|[0-9]+岁|带尺/.test(routing.detail.text) && routing.detail.sources.some(s=>s.quote?.includes('不同表述')));
  check('两方工具资料都参与检索',routing.topics.length===2&&/带尺/.test(routing.context)&&/度篾齿/.test(routing.context));
  check('馆外问题不误命中',!routing.unknown);
  check('接口失败明确资料缺口',routing.weak.fallback&&routing.weak.route==='uncovered'&&/没有覆盖/.test(routing.weak.text));
  check('缺少证据时不编造相关事实',!/染架|堂屋|蓝染|竹编/.test(routing.weak.text));
  }
  await sectionConversation();

  async function sectionConversation() {
    console.log('\n4d2. 日常交流与补充问题的界面分流');
    await page.evaluate(`document.querySelector('[data-panel="panelChat"]').click()`);
    for(const [question,status,expected] of [['嗯。','日常交流','好的'],['请问','请补充问题','补充完整'],['你是','馆内资料','我是「阿蓝」']]){
      await until(page,`!document.getElementById('sendBtn').disabled`,20000);
      const count=await page.evaluate(`document.querySelectorAll('.msg-bot').length`);
      await page.evaluate(`(()=>{const i=document.getElementById('chatInput');i.value=${JSON.stringify(question)};i.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('sendBtn').click();})()`);
      check('正常回应 '+question,await until(page,`document.querySelectorAll('.msg-bot').length>${count} && !document.getElementById('sendBtn').disabled && [...document.querySelectorAll('.msg-bot .msg-bubble')].pop().textContent.includes(${JSON.stringify(expected)})`,20000));
      check('回应状态不误报资料未覆盖 '+question,await page.evaluate(`document.getElementById('engineStatus').textContent===${JSON.stringify('回答方式：'+status)} && !/核实|资料不足/.test([...document.querySelectorAll('.msg-bot .msg-bubble')].pop().textContent)`));
      check('日常交流不附加展品视频 '+question,await page.evaluate(`![...document.querySelectorAll('.msg-bot')].pop().querySelector('.msg-video-chip')`));
    }
    await shot(page,'conversation-routing');
  }

  async function sectionVoice() {
  console.log('\n4e. 问答框的语音输入');
  await page.evaluate(`document.querySelector('[data-panel="panelChat"]').click()`);
  if (!await until(page, `!document.getElementById('sendBtn').disabled`, 20000))
    throw new Error('previous chat response did not finish before the voice-input test');
  const vb = await page.evaluate(`(() => { const b = document.getElementById('micBtn');
    const svg = b && b.querySelector('svg');
    return { present: !!b, label: b ? b.getAttribute('aria-label') : '',
             pressed: b ? b.getAttribute('aria-pressed') : '', inBar: !!(b && b.closest('.input-bar')),
             hasIcon: !!svg, disabled: b ? b.disabled : null,
             unavailable: window.VoiceInput.unavailable(),
             cfg: window.APP_CONFIG.ai.asr }; })()`);
  check('输入条里有麦克风按钮（图标 + 无障碍标签）',
    vb.present && vb.inBar && vb.hasIcon && /语音输入/.test(vb.label || ''), JSON.stringify(vb).slice(0, 90));
  check('可用性判断与置灰一致',
    (vb.unavailable ? vb.disabled : !vb.disabled), JSON.stringify({ u: vb.unavailable, d: vb.disabled }));
  check('语音走国内可直连的 ASR，不用谷歌那套',
    /siliconflow/.test(vb.cfg.url) && /ASR|SenseVoice/i.test(vb.cfg.model),
    vb.cfg.url + ' · ' + vb.cfg.model);
  // 直接把模块源码读回来查：Chrome 自带的识别要把音频发到谷歌服务器，
  // 馆内网络连不通，一旦有人"顺手加回去"这条会红。
  const srcText = await page.evaluate(`fetch('js/voice-input.js').then((r) => r.text())`, true);
  // 模块头注释里就写着"为什么不用 webkitSpeechRecognition"，所以判的是有没有实例化它
  // 头注释里就写着「为什么不用 webkitSpeechRecognition」，所以判的是代码里有没有：
  // 先把块注释和行注释剥掉，别名（var SR = window.SpeechRecognition; new SR()）也躲不过。
  // 先剥掉注释行再判：模块头注释里写着「为什么不用 webkitSpeechRecognition」，
  // 那是在解释不用它，不是用了它；而别名 var SR = window.SpeechRecognition 是代码行，
  // 剥不掉，所以这条能抓到把谷歌那套接回来的改动。
  const codeOnly = srcText.split('\n').filter((l) => {
    const t = l.trim();
    return !(t.indexOf('\/\/') === 0 || t.indexOf('*') === 0
      || t.indexOf('\/*') === 0);
  }).join('\n');
  check('语音模块不依赖谷歌那套 webkitSpeechRecognition',
    !/SpeechRecognition/.test(codeOnly) && /new MediaRecorder/.test(codeOnly),
    '注释之外仍出现 ' + (/SpeechRecognition/.test(codeOnly) ? 'SpeechRecognition' : '无')
      + ' / ' + (/new MediaRecorder/.test(codeOnly) ? '有 MediaRecorder' : '没有 MediaRecorder'));
  // 把上传换成可控替身：状态机每条分支都要能单独验，不能靠真服务的脸色
  await page.evaluate(`(() => {
    window.__calls = [];
    window.__origFetch = window.fetch;
    window.__originalAi = window.Store.getEffectiveAi;
    window.__directAsr = true;
    window.Store.getEffectiveAi = function () {
      const ai = window.__originalAi();
      return { ...ai, api: { ...ai.api, apiKey: window.__directAsr ? 'sk-test-only' : '' } };
    };
    window.__origGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.__reply = { status: 200, body: { text: '龙南围屋有什么特点' } };
    window.fetch = function (url, opt) {
      window.__calls.push({ url: String(url), method: opt && opt.method,
        auth: opt && opt.headers && (opt.headers.Authorization || opt.headers.authorization || ''),
        body: opt && opt.body, model: opt?.body?.get?.('model') });
      if (window.__throttleOnce) {
        window.__throttleOnce = false;
        return Promise.resolve({ ok: false, status: 429 });
      }
      if (window.__reply.status !== 200) {
        return Promise.resolve({ ok: false, status: window.__reply.status,
          text: function () { return Promise.resolve('boom'); } });
      }
      return Promise.resolve({ ok: true, status: 200,
        json: function () { return Promise.resolve(window.__reply.body); } });
    };
  })()`);
  const press = () => page.evaluate(`document.getElementById('micBtn').click()`);
  const micState = () => page.evaluate(`(() => ({ state: window.VoiceInput.state(),
    pressed: document.getElementById('micBtn').getAttribute('aria-pressed'),
    hint: document.getElementById('micHint').textContent,
    value: document.getElementById('chatInput').value,
    disabled: document.getElementById('micBtn').disabled }))()`);

  // 按第一次只是"开始请求麦克风"，getUserMedia 回来之后才真的在录；
  // 不等它就按第二次，录到的是 0 字节，测的就不是同一条路径了。
  // 整套跑下来前面已经聊过几句，只能比“有没有多出新的气泡”，不能要求历史为空
  const msgBefore = await page.evaluate(`document.querySelectorAll('.msg-user, .msg-bot').length`);
  const arm = () => page.evaluate(`(() => { document.getElementById('chatInput').value = '';
    document.getElementById('micBtn').click(); return true; })()`);
  const waitCapture = () => until(page, `window.VoiceInput.capturing()`, 6000);
  await arm();
  check('按下后真的开始采集麦克风', await waitCapture());
  await sleep(400);
  const listening = await micState();
  check('点一下进入"正在听"，按钮标成按下态',
    listening.state === 'listening' && listening.pressed === 'true' && /正在听/.test(listening.hint),
    JSON.stringify(listening));
  await press();
  const ok = await until(page, `window.VoiceInput.state() === 'idle'`, 12000);
  const done = await micState();
  const up = await page.evaluate(`window.__calls.map((c) => ({ url: c.url, method: String(c.method),
    hasAuth: /^Bearer sk-/.test(c.auth || ''), isForm: !!(c.body && c.body.get) }))`);
  check('再点一下结束并把文字填进输入框',
    ok && done.value === '龙南围屋有什么特点' && done.state === 'idle', JSON.stringify(done));
  check('上传确实打到了 ASR 接口（POST + Bearer + 录音）',
    up.length === 1 && /transcriptions/.test(up[0].url) && up[0].method === 'POST'
      && up[0].hasAuth && up[0].isForm, JSON.stringify(up));
  const formFields = await page.evaluate(`(() => {
    const b = window.__calls[0] && window.__calls[0].body;
    if (!b || !b.get) return null;
    return { model: b.get('model'), lang: b.get('language'),
             file: b.get('file') && b.get('file').size > 0 ? '有' : '空' }; })()`);
  check('表单带 model / language / 非空音频', !!formFields && !!formFields.model && formFields.file === '有',
    JSON.stringify(formFields));
  check('转写完成不自动发送（说错了观众能改）', await page.evaluate(
    `document.querySelectorAll('.msg-user, .msg-bot').length === ${msgBefore}
      && !document.getElementById('sendBtn').disabled`));

  // 服务返回空 → 明说"没听清"
  await page.evaluate(`(() => { document.getElementById('chatInput').value = '';
    window.__reply = { status: 200, body: { text: '' } }; })()`);
  await arm(); await waitCapture(); await sleep(300); await press();
  const empty = await until(page, `window.VoiceInput.state() === 'idle'
    && /没听清/.test(document.getElementById('micHint').textContent)`, 12000);
  check('识别为空时如实说没听清', empty, JSON.stringify(await micState()));

  // 上一轮没听清，不能顺手把观众已经打好的字清掉
  // 这条不能用 arm()：arm 会把输入框清空，那就等于自己把要保护的东西擦掉了
  await page.evaluate(`document.getElementById('chatInput').value = '留着的话'`);
  await press(); await waitCapture(); await sleep(300); await press();
  await until(page, `window.VoiceInput.state() === 'idle'`, 12000);
  check('识别失败不动已输入的文字', await page.evaluate(
    `document.getElementById('chatInput').value === '留着的话'`));

  // 服务 500 → 说明原因并回到可点状态，不能卡在转写
  await page.evaluate(`(() => { window.__reply = { status: 500, body: {} }; })()`);
  await arm(); await waitCapture(); await sleep(300); await press();
  const err = await until(page, `window.VoiceInput.state() === 'idle'
    && /语音识别服务报错/.test(document.getElementById('micHint').textContent)`, 12000);
  const errState = await micState();
  check('服务报错时说明原因并回到可点状态', err && !errState.disabled, JSON.stringify(errState));

  await page.evaluate(`window.__calls = []; window.__throttleOnce = true;
    window.__reply = { status: 200, body: { text: '龙南围屋' } }`);
  await arm(); await waitCapture(); await sleep(300); await press();
  await until(page, `window.VoiceInput.state() === 'idle'`, 12000);
  check('直连限流后用同一段录音切换一次备用识别', await page.evaluate(`
    window.__calls.map(c => c.model).join() === 'Qwen/Qwen3-ASR-1.7B,FunAudioLLM/SenseVoiceSmall'
      && window.__calls[0].body.get('file') === window.__calls[1].body.get('file')
      && document.getElementById('chatInput').value === '龙南围屋'`));
  await page.evaluate(`window.__calls = []; window.__directAsr = false;
    window.__reply = { status: 429, body: {} }; document.getElementById('chatInput').value = '保留文字'`);
  await press(); await waitCapture(); await sleep(300); await press();
  await until(page, `window.VoiceInput.state() === 'idle'`, 12000);
  const busy = await micState();
  check('使用网站代理时前端不重复上传录音', await page.evaluate(`window.__calls.length === 1 &&
    !window.__calls[0].auth && window.__calls[0].url === window.APP_CONFIG.ai.asr.proxyUrl`));
  check('识别限流后保留文字并可重试，提示不包含接口报文', !busy.disabled && busy.value==='保留文字' &&
    /繁忙.*稍后再试/.test(busy.hint) && !/HTTP|error|boom|[{}]/.test(busy.hint), JSON.stringify(busy));
  await page.evaluate(`window.__reply = { status: 200, body: { text: '龙南围屋' } };
    document.getElementById('micRetry')?.click()`);
  await until(page, `window.VoiceInput.state() === 'idle'`, 12000);
  check('重试无需再录音，转写接在原有文字后，成功后移除重试入口', await page.evaluate(`(async () => {
    if (window.__calls.length !== 2 || document.getElementById('micRetry') ||
        document.getElementById('chatInput').value !== '保留文字，龙南围屋') return false;
    const [a, b] = await Promise.all(window.__calls.map(c => c.body.get('file').arrayBuffer()));
    const other = new Uint8Array(b);
    return a.byteLength && a.byteLength === b.byteLength && new Uint8Array(a).every((v,i) => v === other[i]);
  })()`, true));
  await page.evaluate(`window.__reply = { status: 429, body: {} };`);
  await arm(); await waitCapture(); await sleep(300); await press();
  await until(page, `window.VoiceInput.state() === 'idle'`, 12000);
  check('切出问答后不能再重试上一段录音', await page.evaluate(`(() => {
    const offered = !!document.getElementById('micRetry');
    window.App.switchPanel('panelHeritage'); window.App.switchPanel('panelChat');
    return offered && !document.getElementById('micRetry');
  })()`));

  await arm(); await waitCapture(); await sleep(300); await press();
  await until(page, `window.VoiceInput.state() === 'idle'`, 12000);
  check('可以立即清除暂存的录音', await page.evaluate(`(() => {
    const clear = document.querySelector('#micRetry + button');
    if (!clear) return false;
    clear.click();
    return !document.getElementById('micRetry') && !document.getElementById('micHint').textContent;
  })()`));

  // 麦克风被拒 → 说清是被拒，且文字输入照常
  await page.evaluate(`navigator.mediaDevices.getUserMedia = () => Promise.reject(
      Object.assign(new Error('denied'), { name: 'NotAllowedError' }));`);
  await arm();
  const denied = await until(page, `window.VoiceInput.state() === 'idle'
    && /权限被拒绝/.test(document.getElementById('micHint').textContent)`, 6000);
  check('麦克风被拒时给出具体原因', denied, JSON.stringify(await micState()));
  check('被拒之后文字输入仍可用', await page.evaluate(
    `!document.getElementById('chatInput').disabled && !document.getElementById('sendBtn').disabled`));
  await page.evaluate(`navigator.mediaDevices.getUserMedia = window.__origGum;`);

  // 说到超时自动收：把上限压到 900ms
  await page.evaluate(`(() => { document.getElementById('chatInput').value = '';
    window.__reply = { status: 200, body: { text: '自动收尾' } };
    window.APP_CONFIG.ai.asr.maxMs = 900; })()`);
  await arm(); await waitCapture();
  const autoStopped = await until(page, `window.VoiceInput.state() !== 'listening'`, 8000);
  const auto = await until(page, `document.getElementById('chatInput').value === '自动收尾'`, 15000);
  check('说到最长时限自动停止并转写', autoStopped && auto, JSON.stringify(await micState()));
  await page.evaluate(`window.APP_CONFIG.ai.asr.maxMs = 20000;`);

  // 真链路（不 stub fetch）：假麦克风录的是嘟嘟音，识别结果可能为空——
  // 但无论哪条分支都必须留下可读的状态，绝不允许静默。实测这个接口要等 24～58 秒，
  // 所以中途还要看一眼"已等 N 秒"的计数在走，否则用户面对的就是一个卡死的页面。
  // 轮询放在 Node 侧：整段塞进一次 awaitPromise 的 evaluate 会撞上 30 秒的调用超时。
  await page.evaluate(`(() => { window.fetch = window.__origFetch; window.Store.getEffectiveAi = window.__originalAi;
    document.getElementById('chatInput').value = '';
    document.getElementById('micBtn').click(); return 1; })()`);
  await sleep(700);
  await page.evaluate(`document.getElementById('micBtn').click(); 1`);
  await sleep(1200);
  const midway = await page.evaluate(`document.getElementById('micHint').textContent`);
  const tLive = Date.now();
  const settled = await until(page, `window.VoiceInput.state() === 'idle'`, 100000);
  const tookSec = Math.round((Date.now() - tLive) / 100) / 10;
  const live = await page.evaluate(`(() => ({ state: window.VoiceInput.state(),
    hint: document.getElementById('micHint').textContent,
    value: document.getElementById('chatInput').value }))()`);
  check('等待期间如实报出已等秒数',
    !/转写/.test(midway) || /已等/.test(midway), midway);
  check('真实上传要么出字、要么说明原因（不许静默）',
    settled && live.state === 'idle' && (live.value.length > 0 || live.hint.length > 0),
    JSON.stringify(live));
  // 换模型的理由是延迟：同一句音频，SenseVoiceSmall 40.7～97.4 秒，Qwen3-ASR 0.7～12 秒。
  // 25 秒是留了余量的门槛，谁把模型换回去这条就会红。
  check('真链路一轮在 25 秒内结束', settled && tookSec <= 25, tookSec + ' 秒');
  // 没配语音服务时不能让人对着一个坏掉的按钮空按：要说清楚为什么。
  // 同时清掉本地密钥与服务端代理地址，才是真正的未配置状态。
  const noKey = await page.evaluate(`(() => {
    const keepS = window.APP_SECRETS.apiKey, keepC = window.APP_CONFIG.ai.api.apiKey;
    const keepP = window.APP_CONFIG.ai.asr.proxyUrl;
    window.APP_SECRETS.apiKey = ''; window.APP_CONFIG.ai.api.apiKey = '';
    window.APP_CONFIG.ai.asr.proxyUrl = '';
    const why = window.VoiceInput.unavailable();
    document.getElementById('micBtn').click();
    const out = { hint: document.getElementById('micHint').textContent,
                  state: window.VoiceInput.state(), why: why };
    window.APP_SECRETS.apiKey = keepS; window.APP_CONFIG.ai.api.apiKey = keepC;
    window.APP_CONFIG.ai.asr.proxyUrl = keepP;
    return out;
  })()`);
  check('没配语音服务时不开始录音并说明原因',
    noKey.state === 'idle' && /没有配置语音识别服务/.test(noKey.why) && /没有配置语音识别服务/.test(noKey.hint),
    JSON.stringify(noKey));

await page.evaluate(`(() => { window.fetch = window.__origFetch;
    document.getElementById('chatInput').value = ''; })()`);
  }

  await sectionVoice();

  console.log('\n5. 科普 panel');
  await page.evaluate(`document.querySelector('[data-panel="panelHeritage"]').click()`);
  check('heritage cards rendered', await until(page, `document.querySelectorAll('#heritageGrid .h-card').length > 0`));
  const n = await page.evaluate(`document.querySelectorAll('#heritageGrid .h-card').length`);
  check('at least 4 heritage cards', n >= 4, n + ' cards');
  check('科普模块扩到 12 类', n >= 12, n + ' cards');
  const cq = await page.evaluate(`(() => {
    const list = window.UI.Heritage.list();
    const strip = (h) => { const d = document.createElement('div'); d.innerHTML = h; return (d.textContent || '').trim().length; };
    const lens = list.map(c => ({ name: c.name, len: strip(c.detail) }));
    return {
      total: list.length,
      words: lens.reduce((n, x) => n + x.len, 0),
      thin: lens.filter(x => x.len < 110).map(x => x.name + '(' + x.len + ')'),
      noAsk: list.filter(c => !c.ask || !String(c.ask).trim()).map(c => c.name),
      junk: list.filter(c => /hhh|5135[0-9]|[0-9]{6}/.test(String(c.detail).slice(0, 400))).map(c => c.name),
      dupIds: list.length - new Set(list.map(c => c.id)).size,
      catless: list.filter(c => !c.tag || c.tag.indexOf(' · ') === -1).map(c => c.name)
    };
  })()`);
  check('每张科普卡正文都不少于 110 字', cq.thin.length === 0, cq.thin.join('、') || '最薄一张也达标');
  check('科普正文总量不少于 2000 字', cq.words >= 2000, cq.words + ' 字 / ' + cq.total + ' 张');
  check('每张卡都带「问问阿蓝」触发问题', cq.noAsk.length === 0, cq.noAsk.join('、'));
  check('科普正文没有页码残渣', cq.junk.length === 0, cq.junk.join('、'));
  check('科普卡 id 不重复', cq.dupIds === 0, '重复 ' + cq.dupIds);
  check('每张卡都标了分类', cq.catless.length === 0, cq.catless.join('、'));
  await page.evaluate(`document.querySelector('#heritageGrid .h-card').click()`);
  check('detail modal opens', await until(page, `!document.getElementById('detailModal').hidden`));
  const askStyle = await page.evaluate(`(() => {
    const b = document.getElementById('askMoreBtn'), cs = getComputedStyle(b);
    return { bg: cs.backgroundColor, cursor: cs.cursor, h: Math.round(b.getBoundingClientRect().height) };
  })()`);
  check('「问问阿蓝」渲染成按钮而不是纯文本',
    askStyle.bg !== 'rgba(0, 0, 0, 0)' && askStyle.cursor === 'pointer' && askStyle.h > 30,
    JSON.stringify(askStyle));
  await page.evaluate(`document.getElementById('detailClose').click()`);
  check('detail modal closes', await until(page, `document.getElementById('detailModal').hidden`));

  // 回归：以前只调 ask()，回答打在隐藏面板里，看起来像点了没反应
  await until(page, `!document.getElementById('sendBtn').disabled`, 30000);  // 等上一条打完字
  await page.evaluate(`document.querySelector('#heritageGrid .h-card').click()`);
  await until(page, `!document.getElementById('detailModal').hidden`);
  const botBefore = await page.evaluate(`document.querySelectorAll('.msg-bot').length`);
  await page.evaluate(`document.getElementById('askMoreBtn').click()`);
  check('点「问问阿蓝」自动跳到问答面板',
    await until(page, `document.querySelector('.tab-panel.active').id === 'panelChat'`));
  check('跳转后提问确实发出（气泡已建）',
    await until(page, `document.querySelectorAll('.msg-bot').length > ${botBefore}`, 5000));

  console.log('\n6. 3D panel (the de-watermarked models)');
  await page.evaluate(`document.querySelector('[data-panel="panel3d"]').click()`);
  check('webgl canvas created', await until(page, `document.querySelector('#c3dViewport canvas')`, 15000));
  const items = await page.evaluate(`[...document.querySelectorAll('#c3dList .c3d-item')].length`);
  check('十二件有原图依据的模型全部登记',items===12,items+' items');
  const isTexture = (u) => /assets\/(?:model-)?textures\//.test(u);
  const texReqBefore = netRequests.filter(isTexture).length;
  for (let i = 0; i < items; i++) {
    await page.evaluate(`document.querySelectorAll('#c3dList .c3d-item')[${i}].click()`);
    await sleep(900);
    const selected = await page.evaluate(`(() => {
      const item = Showcase3D.items()[${i}];
      return {label:document.getElementById('c3dName').textContent,
        expected:item.name+' · '+item.subtitle,id:item.id,current:Showcase3D.debugState().modelId,
        rendered:!!Showcase3D.debugModel()};
    })()`);
    check('model ' + (i + 1) + ' renders: ' + selected.label,
      selected.rendered && selected.label===selected.expected && selected.id===selected.current);
    await shot(page, '03-model-' + i);
  }
  const texReqAfter = netRequests.filter(isTexture).length;
  const tex200 = netFailures.filter(isTexture);
  check('all texture maps loaded without error', tex200.length === 0, tex200.join('; '));
  // All source-photograph textures are loaded at boot, without new loads on model switches.
  check('切换模型复用已加载的实物纹样贴图', texReqAfter === texReqBefore,
    texReqAfter - texReqBefore + ' extra image requests');
  const meshStats = await page.evaluate(`(() => {
    const out = {};
    window.Showcase3D.items().map(x=>x.id).forEach(function (id) {
      window.Showcase3D.show(id);
      let meshes = 0, tris = 0;
      const m = window.Showcase3D.debugModel();
      if (m) m.traverse(function (o) { if (o.isMesh && o.geometry) { meshes++;
        tris += (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) / 3; } });
      out[id] = { meshes: meshes, tris: Math.round(tris) };
    });
    return out;
  })()`);
  Object.keys(meshStats).forEach(function (id) {
    const s = meshStats[id];
    check('模型 ' + id + ' 有实际几何体', s && s.meshes >= 2 && s.tris > 200, JSON.stringify(s));
  });
  // 蓝染布曾经挂了两块布，从正面看重影成两条。抽成小节是为了反向用例只跑这一节。
  async function sectionCloth() {
    await page.evaluate(`document.querySelector('[data-panel="panel3d"]').click()`);
    if (!await until(page, `window.Showcase3D.booted()`, 25000)) {
      check('蓝染布只挂一块布', false, '3D 引擎没起来，数不了布面');
      return;
    }
    const n = await page.evaluate(`(() => {
      window.Showcase3D.show('landye');
      let cloths = 0;
      const m = window.Showcase3D.debugModel();
      // 板蓝根的叶子也是 PlaneGeometry，用幅宽把布和叶子分开
      if (m) m.traverse(function (o) {
        const p = o.isMesh && o.geometry && o.geometry.type === 'PlaneGeometry' ? o.geometry.parameters : null;
        if (p && p.width > 0.5) cloths++;
      });
      return cloths;
    })()`);
    check('蓝染布只挂一块布', n === 1, n + ' 块布面');
  }
  await sectionCloth();
  // Project actual vertices, including every instance; bounding-box corners contain empty space.
  const framing = await page.evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const out = {};
    for (const it of window.Showcase3D.items()) {
      window.Showcase3D.show(it.id);
      await wait(1600);
      const m = window.Showcase3D.debugModel(), cam = window.Showcase3D.debugCamera();
      let top = -Infinity, bottom = Infinity;
      for (let s = 0; s < 12; s++) {
        m.updateMatrixWorld(true);
        cam.updateMatrixWorld(true);
        m.traverse(function (o) {
          if (!o.isMesh || !o.geometry || !o.geometry.attributes.position) return;
          const positions = o.geometry.attributes.position;
          const matrix = new THREE.Matrix4(), vertex = new THREE.Vector3();
          const instances = o.isInstancedMesh ? o.count : 1;
          for (let k = 0; k < instances; k++) {
            if (o.isInstancedMesh) {
              o.getMatrixAt(k, matrix);
              matrix.premultiply(o.matrixWorld);
            } else {
              matrix.copy(o.matrixWorld);
            }
            for (let i = 0; i < positions.count; i++) {
              vertex.fromBufferAttribute(positions, i).applyMatrix4(matrix).project(cam);
              top = Math.max(top, vertex.y);
              bottom = Math.min(bottom, vertex.y);
            }
          }
        });
        await wait(160);
      }
      out[it.name] = [Number(top.toFixed(2)), Number(bottom.toFixed(2))];
    }
    return out;
  })()`, true);
  Object.keys(framing).forEach(function (name) {
    const tb = framing[name];
    check('取景完整：' + name, tb[0] < 0.95 && tb[1] > -0.95, 'top=' + tb[0] + ' bottom=' + tb[1]);
  });

  console.log('\n6b. 自动旋转失控回归');
  check('Showcase3D 暴露了只读调试状态', await until(page, `!!window.Showcase3D.debugState`));
  await sleep(6000);   // 让自动旋转先累加一段
  const spun = await page.evaluate(`window.Showcase3D.debugState()`);
  check('久转后角度仍收敛在 ±π 内',
    Math.abs(spun.targetRotY) <= Math.PI + 1e-6 && Math.abs(spun.rotY) <= Math.PI + 1e-6,
    'target=' + spun.targetRotY.toFixed(3) + ' rot=' + spun.rotY.toFixed(3));
  // 修复前：切模型时 rotY 要从几十弧度绕回去，单帧能跳 0.5 以上
  const maxStep = await page.evaluate(`(async () => {
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    document.querySelectorAll('#c3dList .c3d-item')[2].click();
    let prev = window.Showcase3D.debugState().rotY, max = 0;
    for (let i = 0; i < 30; i++) {
      await frame();
      const now = window.Showcase3D.debugState().rotY;
      max = Math.max(max, Math.abs(now - prev));
      prev = now;
    }
    return max;
  })()`, true);
  check('切换模型不会一帧暴转', maxStep < 0.25, 'max Δ/帧 = ' + maxStep.toFixed(4));

  async function section3dModels() {
    await page.evaluate(`document.querySelector('[data-panel="panel3d"]').click()`);
    check('WebGL 场景完成初始化', await until(page, `window.Showcase3D.booted()`, 25000));
    const modelIds = await page.evaluate(`window.Showcase3D.items().map(function (item) { return item.id; })`);
    check('十二件器物模型均有展示入口', modelIds.length === 12, modelIds.join(', '));
    for (let i = 0; i < modelIds.length; i++) {
      const id = modelIds[i];
      await page.evaluate(`document.querySelectorAll('#c3dList .c3d-item')[${i}].click()`);
      await sleep(900);
      const state = await page.evaluate(`(() => {
        const model = window.Showcase3D.debugModel();
        let meshes = 0, triangles = 0;
        if (model) model.traverse(function (o) {
          if (o.isMesh && o.geometry) {
            meshes++;
            triangles += (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) / 3;
          }
        });
        return { title: document.getElementById('c3dName').textContent, meshes: meshes, triangles: Math.round(triangles) };
      })()`);
      check('模型 ' + id + ' 有可渲染几何体', state.title.trim().length > 0 && state.meshes >= 2 && state.triangles > 200,
        JSON.stringify(state));
      await shot(page, '03-model-review-' + id);
    }
  }

  await sectionDiancang();
  async function sectionDiancang() {
  console.log('\n7. 典藏 panel');
  await page.evaluate(`document.querySelector('[data-panel="panelDiancang"]').click()`);
  check('chapter tabs rendered', await until(page, `document.querySelectorAll('#dcTabs .dc-tab').length > 0`));
  const dcItems = await page.evaluate(`document.querySelectorAll('#dcContent .dc-item-card').length`);
  check('first chapter renders its exhibits', dcItems >= 1, dcItems + ' items');
  await page.evaluate(`document.querySelectorAll('#dcTabs .dc-tab')[3].click()`);
  const dcBig = await page.evaluate(`document.querySelectorAll('#dcContent .dc-item-card').length`);
  check('chapter switch loads a larger chapter', dcBig > 5, dcBig + ' items');
  await page.evaluate(`document.querySelector('#dcContent .dc-item-card')?.click()`);
  check('exhibit detail opens', await until(page, `!document.getElementById('dcDetailMask').hidden`));
  const imgOk = await until(page, `(() => { const i = document.querySelector('#dcDetailBody img');
    return i && i.complete && i.naturalWidth > 0; })()`, 6000);
  check('exhibit PDF page image decodes', imgOk);
  const detailText = await page.evaluate(`(() => {
    const nameEl = document.querySelector('#dcDetailBody .dc-detail-name');
    const d = document.querySelector('#dcDetailBody .dc-detail-desc');
    const nm = nameEl ? nameEl.textContent : '';
    const it = window.DIANCANG.chapters.flatMap(c => c.items).find(i => i.name === nm);
    return { name: nm, shown: d ? d.textContent.length : 0,
             book: it ? (it.text || '').length : 0, preview: it ? it.desc.length : 0 };
  })()`);
  check('详情展示《文化典藏》原文全文而非摘要',
    detailText.book > 120 && detailText.shown === detailText.book,
    JSON.stringify(detailText));
  // 用仍然引用书页的展品核对 PDF 页序，科普配图有自己的来源。
  const cited = await page.evaluate(`(() => {
    const it = window.DIANCANG.chapters.flatMap(c => c.items)
      .find(i => i.sheet && i.page && i.sheet !== i.page && !i.image && !i.science && !i.imageCrop);
    document.getElementById('dcDetailClose').click();
    window.Diancang.openItem(it.id);
    return { page: it.page, sheet: it.sheet, src: document.querySelector('#dcDetailBody img').getAttribute('src'),
      caption: document.querySelector('#dcDetailBody .dc-detail-cite').textContent };
  })()`);
  check('配图用的是 PDF 页序而不是印刷页码', cited.src === 'assets/pdf-imgs/page-' + String(cited.sheet).padStart(2, '0') + '.jpg', cited.src);
  check('详情标注了书内印刷页码供引用', cited.caption.includes('第 ' + cited.page + ' 页'), cited.caption);
  await shot(page, '04-diancang');
  await page.evaluate(`document.getElementById('dcDetailClose').click()`);
  check('exhibit detail closes', await until(page, `document.getElementById('dcDetailMask').hidden`));
  await page.evaluate(`document.getElementById('dcPrefaceBtn').click()`);
  check('前言 opens', await until(page, `!document.getElementById('dcDetailMask').hidden`));
  await page.evaluate(`document.getElementById('dcDetailClose').click()`);

  console.log('\n7b. 客家话讲解视频弹层');
  // pick a real video exhibit from the data so the test does not depend on item order
  const vid = await page.evaluate(`(() => {
    const ch = window.DIANCANG.chapters.findIndex(c => c.items.some(i => i.videoUrl));
    const item = window.DIANCANG.chapters[ch].items.find(i => i.videoUrl);
    return { ch, idx: window.DIANCANG.chapters[ch].items.indexOf(item), name: item.name };
  })()`);
  check('典藏数据里有带视频的展品', vid.ch >= 0, 'chapter ' + vid.ch + ' / ' + vid.name);
  await page.evaluate(`document.querySelectorAll('#dcTabs .dc-tab')[${vid.ch}].click()`);
  await page.evaluate(`document.querySelectorAll('#dcContent .dc-item-card')[${vid.idx}].click()`);
  check('展品详情给出播放按钮', await until(page, `!!document.getElementById('dcPlayBtn')`, 5000));
  await page.evaluate(`document.getElementById('dcPlayBtn').click()`);
  check('视频弹层打开并挂上 iframe',
    await until(page, `!document.getElementById('videoMask').hidden && document.querySelector('#videoFrame iframe')`));
  const iframeSrc = await page.evaluate(`(document.querySelector('#videoFrame iframe')||{}).src||''`);
  check('iframe 指向典藏登记的二维码地址', /hlcode\.pro/.test(iframeSrc), iframeSrc.slice(0, 48));
  await shot(page, '05-video');
  await page.evaluate(`document.getElementById('videoClose').click()`);
  check('视频弹层关闭', await until(page, `document.getElementById('videoMask').hidden`));
  await page.evaluate(`document.getElementById('dcDetailClose').click()`);
  check('回到典藏列表', await until(page, `document.getElementById('dcDetailMask').hidden`));

  }

  async function sectionDcFind() {
  console.log('\n7c. 典藏检索：输入关键词就定位到讲它的展品');
  // 检索挂在典藏而不是方言库：观众打的词很可能压根没有录音，但正文一定在这本书里。
  await page.evaluate(`document.querySelector('[data-panel="panelDiancang"]').click();
    document.querySelector('#dcTabs [data-id="ch6"]').click()`);
  const products = await page.evaluate(`(async () => {
    const images = [...document.querySelectorAll('#dcItemsGrid img')];
    await Promise.all(images.map(img => { img.loading = 'eager'; return img.decode(); }));
    return images.length === 10 && images.every(img => img.naturalWidth && getComputedStyle(img).objectFit === 'contain');
  })()`, true);
  check('文创十组产品的缩略图都能完整显示', products);
  await page.evaluate(`document.getElementById('dcTabs').scrollIntoView({block:'start',behavior:'instant'});
    window.scrollBy(0, -document.querySelector('.header').offsetHeight - 8)`);
  await shot(page, '04-creative');
  await page.evaluate(`document.querySelectorAll('#dcItemsGrid button')[2].click()`);
  check('织带详情展示四张实物图片', await until(page, `(() => {
    const photos = [...document.querySelectorAll('#dcDetailBody .dc-gallery img')];
    return photos.length === 4 && photos.every(img => img.complete && img.naturalWidth);
  })()`));
  await shot(page, '04-ribbons');
  await page.evaluate(`document.getElementById('dcDetailClose').click();
    document.querySelector('#dcTabs [data-id="ch4"]').click();
    window.Diancang.openItem('龙南芋羹')`);
  check('芋羹只展示菜品照片和专家修订正文', await until(page, `(() => {
    const body = document.getElementById('dcDetailBody'), photo = body.querySelector('img');
    return photo.complete && photo.naturalWidth && getComputedStyle(photo).objectFit === 'cover'
      && photo.clientHeight < photo.clientWidth * 0.6 && /盐.*青菜/.test(body.textContent)
      && !/豆类|糖|甜/.test(body.textContent) && !body.querySelector('#dcPlayBtn');
  })()`));
  await shot(page, '04-taro');
  await page.evaluate(`document.getElementById('dcDetailClose').click();
    document.getElementById('dcItemsGrid').querySelectorAll('img').forEach(img => { img.loading = 'eager'; })`);
  check('美食展品的配图全部加载', await until(page, `[...document.querySelectorAll('#dcItemsGrid img')].every(img => img.complete && img.naturalWidth)`));
  await shot(page, '04-food');
  await page.evaluate(`
    document.getElementById('dcQuery').value='灰水粄'; document.getElementById('dcFindBtn').click()`);
  check('新增展品检索不显示空页码', await page.evaluate(`(() => {
    const label = document.querySelector('#dcFindList .dc-find-sub');
    return label && label.textContent.includes('常味道') && !label.textContent.includes('页');
  })()`));
  await page.evaluate(`document.getElementById('dcQuery').value=''; document.getElementById('dcFindBtn').click()`);
  const s1 = await page.evaluate(`(() => {
    const r = window.Diancang.search('灰水粄');
    return { n: r.length, top: r[0] && r[0].item.name, sent: r[0] && r[0].sentence };
  })()`);
  check('打展品全名，第一条就是它本身', s1.n >= 1 && s1.top === '灰水粄', JSON.stringify(s1).slice(0, 70));
  check('每条命中带回到底是哪句话说了它', !!s1.sent && s1.sent.indexOf('灰水粄') > -1,
    String(s1.sent).slice(0, 34));
  // 只验"第一条是谁"太依赖数据顺序；名字命中比正文顺带提到高多少分才是这件事的关键
  const g1 = await page.evaluate(`(() => {
    const r = window.Diancang.search('豆腐');
    const byName = r.filter((x) => x.item.name.indexOf('豆腐') > -1);
    const bodyOnly = r.filter((x) => x.item.name.indexOf('豆腐') === -1);
    return { names: byName.length, others: bodyOnly.length,
             topIsName: !!byName.length && r[0].item.name === byName[0].item.name,
             gap: byName.length && bodyOnly.length ? +(byName[0].score - bodyOnly[0].score).toFixed(1) : null };
  })()`);
  check('展品名命中的分数远高于正文顺带提到', g1.topIsName && g1.gap !== null && g1.gap >= 20,
    JSON.stringify(g1));
  const s2 = await page.evaluate(`(() => {
    const r = window.Diancang.search('豆腐');
    return { n: r.length, scores: r.map((x) => Math.round(x.score * 100) / 100) };
  })()`);
  const sorted = s2.scores.every((v, i) => i === 0 || v <= s2.scores[i - 1]);
  check('「豆腐」跨条目命中且按分数降序', s2.n >= 3 && sorted, JSON.stringify(s2.scores));
  const s3 = await page.evaluate(`(() => {
    const r = window.Diancang.search('客家');
    return { n: r.length, noAudio: r.filter((x) => !x.item.videoUrl).length };
  })()`);
  check('检索不限音频：没录音的展品一样查得到', s3.n >= 20 && s3.noAudio >= 10,
    s3.n + ' 件命中，其中 ' + s3.noAudio + ' 件无原声');
  const s4 = await page.evaluate(`(() => { const r = window.Diancang.search('量子计算');
    return { n: r.length, top: r[0] ? r[0].item.name : '' }; })()`);
  check('正文里真没有的词就是 0 条，不硬凑相近字', s4.n === 0, JSON.stringify(s4));
  // 走一遍真实交互：填框 → 点按钮 → 列表 → 点进详情
  await page.evaluate(`(() => { document.getElementById('dcQuery').value = '豆腐';
    document.getElementById('dcFindBtn').click(); })()`);
  const f = await page.evaluate(`(() => {
    const rows = [...document.querySelectorAll('#dcFindList .dc-find-item')];
    return { rows: rows.length, hint: document.getElementById('dcFindHint').textContent,
             marks: [...document.querySelectorAll('#dcFindList mark')].map((m) => m.textContent),
             audio: rows.filter((b) => b.textContent.indexOf('🔊') > -1).length,
             first: rows[0] ? rows[0].querySelector('.dc-find-name').textContent : '' };
  })()`);
  check('点「检索」渲染出命中列表', f.rows >= 3, f.rows + ' 行');
  check('提示里的条数与实际列表对得上', f.hint.indexOf('命中 ' + f.rows + ' 件') > -1, f.hint.slice(0, 44));
  check('命中的词在句子里被标记出来', f.marks.length >= 1 && f.marks.every((m) => m === '豆腐'),
    f.marks.slice(0, 3).join('/'));
  check('有原声的条目标了🔊', f.audio >= 1, f.audio + ' 条有原声');
  // 先把详情弹层清干净：不清的话"打开的正是列表里那条"会拿上一次的内容蒙混过关
  await page.evaluate(`(() => { document.getElementById('dcDetailMask').hidden = true;
    document.getElementById('dcDetailBody').innerHTML = ''; })()`);
  const firstName = f.first.replace(' 🔊', '');
  await page.evaluate(`document.querySelector('#dcFindList .dc-find-item').click()`);
  check('点一条结果翻到那件展品的详情', await until(page, `!document.getElementById('dcDetailMask').hidden`));
  const opened = await page.evaluate(
    `(document.querySelector('#dcDetailBody .dc-detail-name')||{}).textContent || ''`);
  check('打开的正是列表里点的那一条', firstName === opened.replace(' 🔊', ''), opened + ' vs ' + firstName);
  await page.evaluate(`document.getElementById('dcDetailClose').click()`);
  // 键盘回车与空输入：先清空，否则上一次的结果会让"回车触发"这条白过
  await page.evaluate(`(() => { const i = document.getElementById('dcQuery'); i.value = '';
    document.getElementById('dcFindBtn').click(); })()`);
  await page.evaluate(`(() => { const i = document.getElementById('dcQuery'); i.value = '捶鱼';
    i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  check('回车等同点按钮', await until(page,
    `document.getElementById('dcFindHint').textContent.indexOf('命中') > -1
       && document.querySelectorAll('#dcFindList .dc-find-item').length >= 1`, 4000));
  await page.evaluate(`(() => { const i = document.getElementById('dcQuery'); i.value = '';
    document.getElementById('dcFindBtn').click(); })()`);
  const fEmpty = await page.evaluate(`({ hint: document.getElementById('dcFindHint').textContent,
    rows: document.querySelectorAll('#dcFindList .dc-find-item').length })`);
  check('清空输入不留下半截结果', fEmpty.rows === 0 && fEmpty.hint === '', JSON.stringify(fEmpty));
  await page.evaluate(`(() => { const i = document.getElementById('dcQuery'); i.value = '量子计算';
    document.getElementById('dcFindBtn').click(); })()`);
  const fMiss = await page.evaluate(`({ hint: document.getElementById('dcFindHint').textContent,
    rows: document.querySelectorAll('#dcFindList .dc-find-item').length })`);
  check('查不到时说明缺口并给出下一步', fMiss.rows === 0 && /换个说法|两个字/.test(fMiss.hint),
    fMiss.hint.slice(0, 46));
  await page.evaluate(`(() => { document.getElementById('dcQuery').value = '';
    document.getElementById('dcFindBtn').click(); })()`);
  }
  await sectionDcFind();

  async function sectionHometown() {
  console.log('\n7d. 家乡：点地图上的地点，看书里怎么讲它');
  // SVG 的 <g> 没有 HTMLElement 那个 .click()，只能派发真实事件——顺带也验证了监听器本身
  await page.evaluate(`window.tapPlace = (i) => {
    document.querySelector('#hmMap .hm-place[data-i="' + i + '"]')
      .dispatchEvent(new MouseEvent('click', { bubbles: true })); };`);
  await page.evaluate(`document.querySelector('[data-panel="panelHometown"]').click()`);
  check('Tab 顺序是 典藏 → 家乡 → 方言', await page.evaluate(
    `(() => { const n = [...document.querySelectorAll('.main-tab')].map((b) => b.dataset.panel);
       return n.indexOf('panelDiancang') + 1 === n.indexOf('panelHometown')
         && n.indexOf('panelHometown') + 1 === n.indexOf('viewDialect'); })()`));
  check('点家乡 Tab 会写进地址栏', await until(page, `location.hash === '#/hometown'`),
    await page.evaluate(`location.hash`));
  check('家乡面板成为当前视图', await until(page,
    `document.querySelector('.tab-panel.active').id === 'panelHometown'`));

  const hm = await page.evaluate(`(() => {
    const land = document.querySelector('#hmMap .hm-land');
    const d = land ? land.getAttribute('d') : '';
    const spots = [...document.querySelectorAll('#hmMap .hm-place')].map((g) => {
      const c = g.querySelector('circle'), t = g.querySelector('text');
      return { i: +g.getAttribute('data-i'), name: t.textContent.replace(/[0-9]+$/, ''),
               x: +c.getAttribute('cx'), y: +c.getAttribute('cy'),
               lx: +t.getAttribute('x'), ly: +t.getAttribute('y'),
               badge: +(((t.querySelector('.hm-badge') || {}).textContent || '').match(/[0-9]+/) || [0])[0],
               aria: g.getAttribute('aria-label') || '' };
    });
    return { vertices: (d.match(/L/g) || []).length + 1, spots,
             places: window.Hometown.places().length,
             lead: document.getElementById('hmText').textContent };
  })()`);
  check('地图渲染成真实边界而不是示意图', hm.vertices >= 80, hm.vertices + ' 个顶点');
  check('数据里有几个地点就画几个点', hm.spots.length === hm.places && hm.places >= 6,
    hm.spots.length + ' / ' + hm.places);
  // 样式没加载时 SVG 会退回默认涂黑，县界变成一团黑影——这个回归真的上线过一次，
  // 而当时 193 项断言全绿：没有人检查计算样式。下面这几项就是补这一课。
  const styled = await page.evaluate(`(() => {
    const q = (sel) => document.querySelector(sel);
    const cs = (el, p) => (el ? getComputedStyle(el).getPropertyValue(p) : '');
    const box = q('#hmMap svg') ? q('#hmMap svg').getBoundingClientRect() : { width: 0, height: 0 };
    return { fill: cs(q('#hmMap .hm-land'), 'fill'), stroke: cs(q('#hmMap .hm-land'), 'stroke'),
             site: cs(q('#hmMap .hm-dot.hm-kind-site'), 'fill'),
             town: cs(q('#hmMap .hm-dot.hm-kind-town'), 'fill'),
             halo: cs(q('#hmMap .hm-label'), 'paint-order'),
             cursor: cs(q('#hmMap .hm-place'), 'cursor'),
             mapBg: cs(document.getElementById('hmMap'), 'background-color'),
             w: Math.round(box.width), h: Math.round(box.height) };
  })()`);
  check('县界有填充色而不是 SVG 默认的黑',
    !!styled.fill && styled.fill !== 'rgb(0, 0, 0)' && /240, 246, 243/.test(styled.fill), styled.fill);
  check('县界描边用主色', /47, 93, 80/.test(styled.stroke), styled.stroke);
  check('乡镇和重点资源使用不同配色',
    [styled.town, styled.site].every((c) => c && c !== 'rgb(0, 0, 0)')
      && styled.site !== styled.town, [styled.town, styled.site].join(' / '));
  const filters = await page.evaluate(`(() => {
    const show = kind => {
      document.querySelector('#hmMap [data-kind="' + kind + '"]').click();
      return [...document.querySelectorAll('#hmMap .hm-place-link:not([hidden]) span')].map(el => el.textContent);
    };
    return { towns: show('town'), sites: show('site'), all: show('all') };
  })()`);
  await page.evaluate(`document.getElementById('hmMap').scrollIntoView({block:'start',behavior:'instant'});
    window.scrollBy(0, -document.querySelector('.header').offsetHeight - 8)`);
  await until(page, `getComputedStyle(document.getElementById('panelHometown')).opacity==='1'`);
  await shot(page, '09-townships');
  check('龙南镇只出现在乡镇和全部，重点资源仍为八处',
    filters.towns.length === 14 && filters.towns.includes('龙南镇') && filters.sites.length === 8
      && !filters.sites.includes('龙南镇') && filters.all.length === 22);
  check('地名标签带描边底色，压在线上也读得清', /stroke/.test(styled.halo), styled.halo || '无');
  check('点位显示为可点（cursor: pointer）', styled.cursor === 'pointer', styled.cursor);
  check('地图容器有自己的底色', styled.mapBg && styled.mapBg !== 'rgba(0, 0, 0, 0)', styled.mapBg);
  check('地图按容器宽度铺开', styled.w > 200 && styled.h > 200, styled.w + 'x' + styled.h);

  const outside = await page.evaluate(`(() => { const d = window.HOMETOWN, b = d.bbox;
    return d.places.filter((p) => p.lon < b[0] || p.lon > b[2] || p.lat < b[1] || p.lat > b[3]).length; })()`);
  check('每个点位都落在龙南市范围内', outside === 0, outside + ' 个点跑出县界');
  const off = hm.spots.filter((s) => s.ly < 6 || s.ly > 700);
  check('地名标签没有跑出画布', off.length === 0, off.map((s) => s.name).join('、'));
  // 标签压字是这种"名字直接标在点上"的地图最容易翻车的地方，按坐标实测
  const clash = [];
  for (let i = 0; i < hm.spots.length; i++) {
    for (let j = i + 1; j < hm.spots.length; j++) {
      const a = hm.spots[i], b = hm.spots[j];
      if (Math.abs(a.lx - b.lx) < a.name.length * 12 + 6 && Math.abs(a.ly - b.ly) < 10) {
        clash.push(a.name + '/' + b.name);
      }
    }
  }
  check('地名标签互不重叠', clash.length === 0, clash.slice(0, 3).join('、'));
  check('未点选时先交代底图与坐标来源',
    /国家基础地理信息中心/.test(hm.lead) && /2026/.test(hm.lead), hm.lead.slice(-56));
  // 地图上的点必须都有出处：角标为 0 的点等于让观众白点一次
  const noSrc = hm.spots.filter((s) => !(s.badge >= 1));
  check('每个地点的角标都 ≥1（不画没有出处的点）', noSrc.length === 0,
    noSrc.map((s) => s.name + '=' + s.badge).join('、'));
  // 龙南镇只该拿到"龙南镇"三个字全名的出处；一旦放宽到两字撞词，它会变成 29 处
  const looseGuard = await page.evaluate(`(() => {
    const p = window.Hometown.places().find((x) => x.name === '龙南镇');
    return { hits: window.Hometown.exhibitsFor('龙南镇').length,
      anyCounty: window.Diancang.search('龙南').length };
  })()`);
  check('地名关联按字面全名或通名严格取', looseGuard.hits <= 5 && looseGuard.anyCounty > 20,
    JSON.stringify(looseGuard));
  check('角标数字与真实出处数一致', await page.evaluate(`(() => {
    const spots = [...document.querySelectorAll('#hmMap .hm-place')];
    return spots.every((g) => {
      const p = window.Hometown.places()[+g.getAttribute('data-i')];
      const shown = +((g.querySelector('.hm-badge') || {}).textContent || '0');
      return shown === window.Hometown.exhibitsFor(p.name).length;
    }); })()`), '角标与 exhibitsFor 对不上');

  const placeIdx = 0;
  const targetPlace = await page.evaluate(`window.Hometown.places()[${placeIdx}]`);
  await page.evaluate(`tapPlace(${placeIdx})`);
  const rich = await page.evaluate(`(() => { const t = document.getElementById('hmText');
    const quotes = [...t.querySelectorAll('.hm-quote')];
    return { name: (t.querySelector('.hm-name') || {}).textContent || '',
             geo: (t.querySelector('.hm-geo') || {}).textContent || '',
             quotes: quotes.length,
             tags: t.querySelectorAll('.hm-tag').length,
             focusBtn: !!t.querySelector('.hm-focus-btn'),
             desc: (t.querySelector('.hm-desc-text') || {}).textContent || '',
             rawText: t.textContent || '' }; })()`);
  check('点地点后标题就是那个地名', rich.name === targetPlace.name, rich.name + ' vs ' + targetPlace.name);
  check('地点坐标如实写出', /[0-9]{2}\.[0-9]{4}°N/.test(rich.geo), rich.geo.slice(0, 40));
  check('地点详情展示典藏收录或文化风貌介绍', rich.quotes >= 1 || rich.desc.length > 20, rich.rawText.slice(0, 50));
  check('地点包含核心亮点标签与聚焦按钮', rich.tags >= 1 && rich.focusBtn);

  const tfBefore = await page.evaluate(`document.querySelector('.hm-world').getAttribute('transform')`);
  await page.evaluate(`document.querySelector('#hmText .hm-focus-btn').click()`);
  await sleep(150);
  const tfAfter = await page.evaluate(`document.querySelector('.hm-world').getAttribute('transform')`);
  check('点击视野聚焦放大此地响应并放大地图', tfAfter !== tfBefore && /scale\([2-5]\./.test(tfAfter), tfAfter);

  await page.evaluate(`(() => {
    // 用 data-i 选，不能用 DOM 下标：点是按 y 排过序再画的，两个编号不是一回事
    const g = document.querySelector('#hmMap .hm-place[data-i="${placeIdx}"]');
    g.focus();
    g.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  })()`);
  check('键盘回车也能选中地点', await until(page,
    `document.getElementById('hmText').textContent.indexOf('${targetPlace.name}') === 0`));
  const otherPlace = await page.evaluate(`window.Hometown.places()[1].name`);
  await page.evaluate(`(() => { tapPlace(1); tapPlace(${placeIdx}); })()`);
  check('连点两个地点留下的是后点那个', await until(page,
    `document.getElementById('hmText').textContent.indexOf('${targetPlace.name}') === 0
       && document.getElementById('hmText').textContent.indexOf('${otherPlace}') !== 0`));
  check('家乡面板里没有查读音入口', await page.evaluate(
    `!document.getElementById('prQuery') && !document.getElementById('prOut') && !window.Pron`));
  await page.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 720, deviceScaleFactor: 2, mobile: true });
  check('手机宽度下地图不撑破版面', await until(page,
    `document.documentElement.scrollWidth <= window.innerWidth + 1
       && document.querySelector('#hmMap svg').getBoundingClientRect().width > 200`),
    await page.evaluate(`document.documentElement.scrollWidth + '/' + window.innerWidth`));
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await shot(page, '09-hometown');
  }
  await sectionHometown();

  console.log('\n8. 访问地址面板（入口扫码 + 地址性质如实说明）');
  await sectionAccess();

  // 抽成小节是为了反向用例只跑这一节（--only=8）
  async function sectionAccess() {
    await page.evaluate(`document.getElementById('accessBtn').click()`);
    check('访问地址面板打开', await until(page, `!document.getElementById('accessModal').hidden`));
    const addr = await page.evaluate(`(() => { const a = document.querySelector('#addrRow a.addr-link');
      return a ? { href: a.href } : null; })()`);
    check('地址以可点链接直接呈现', !!addr && /^http/.test(addr.href), addr && addr.href);
    // 面板只留入口本身：讲解链接（方言模块列着）、手填地址的编辑框（开发期脚手架）、
    // 两句解释性提示（地址性质与展板永久地址）都不该在这里。
    const left = await page.evaluate(`document.querySelectorAll('#addrLinkList, .addr-item,'
      + ' #addrPublicInput, .addr-url-row, #addrModeHint, #addrCanonical').length`);
    check('面板只留入口本身：码、地址、复制按钮', left === 0, left + ' 个已删掉的元素又回来了');
    // 站点入口码：馆内观众扫它进页面。之前这里断言的是「不得有二维码」，方向反了。
    const qr = await page.evaluate(`(() => {
      const c = document.querySelector('#addrQr canvas');
      if (!c || !c.width) return { present: false };
      const px = (cv) => cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
      const a = px(c);
      let black = 0;
      for (let i = 0; i < a.length; i += 4) { if (a[i] < 128) black++; }
      // 用同一个编码器按面板展示的地址重画一张逐像素比对，证明屏上这张码的内容
      // 就是给用户看的那条链接。取 getAttribute 而不是 .href：DOM 属性会把
      // https://host 规范化成 https://host/，多出的尾斜杠会让两张码对不上。
      const shown = (document.querySelector('#addrRow a.addr-link') || {}).getAttribute('href') || '';
      const ref = document.createElement('canvas');
      const okRef = shown ? window.QR.render(shown, ref, 4) : false;
      let same = false;
      if (okRef && ref.width === c.width && ref.height === c.height) {
        const b = px(ref);
        same = a.length === b.length;
        for (let i = 0; same && i < a.length; i += 4) same = a[i] === b[i];
      }
      return { present: true, w: c.width, ratio: +(black / (c.width * c.height)).toFixed(3),
               matchesUrl: same, shown: shown };
    })()`);
    check('入口二维码已渲染', qr.present, JSON.stringify(qr));
    check('入口码尺寸足够扫读', qr.present && qr.w >= 140, qr.w + 'px');
    check('码面非空白（黑白模块比例合理）', !!qr.present && qr.ratio > 0.15 && qr.ratio < 0.85,
      'black ratio=' + qr.ratio);
    check('码内容与面板展示的地址一致', !!qr.matchesUrl, qr.shown);
    // 导出 PNG 供 decode_entry_qr.py 用 OpenCV 独立解码——自证一致只能说明
    // 「屏上是这个 URL 的编码」，解码通过才能说明观众的手机真扫得出来
    const dataUrl = await page.evaluate(`(() => {
      const c = document.querySelector('#addrQr canvas');
      return c ? c.toDataURL('image/png') : '';
    })()`);
    if (dataUrl.startsWith('data:image/png')) {
      fs.mkdirSync(SHOTS, { recursive: true });
      fs.writeFileSync(path.join(SHOTS, 'entry-qr.png'),
        Buffer.from(dataUrl.split(',')[1], 'base64'));
    }
    await shot(page, '06-access');
    await page.evaluate(`document.getElementById('addrClose').click()`);
    check('面板关闭', await until(page, `document.getElementById('accessModal').hidden`));
  }

  console.log('\n8b. 管理面板：登录、改知识库、刷新后是否还在');
  await page.evaluate(`document.getElementById('adminEntry').click()`);
  check('管理入口打开', await until(page, `!document.getElementById('adminMask').hidden`));
  check('未登录时先要密码', await until(page, `!!document.getElementById('adminLoginBtn')`));
  await page.evaluate(`document.getElementById('adminPwInput').value='wrong-password'`);
  await page.evaluate(`document.getElementById('adminLoginBtn').click()`);
  check('错误密码被拒绝', await until(page, `document.getElementById('adminPwError').textContent.length > 0`));
  await page.evaluate(`document.getElementById('adminPwInput').value='admin123'`);
  await page.evaluate(`document.getElementById('adminLoginBtn').click()`);
  check('正确密码进入主面板', await until(page, `!!document.getElementById('kbAddBtn')`));
  const kbBefore = await page.evaluate(`window.Store.getEntries().length`);
  await page.evaluate(`document.getElementById('kbAddBtn').click()`);
  await until(page, `!!document.getElementById('kbTitle')`);
  await page.evaluate(`(() => {
    const set = (id, v) => { const e = document.getElementById(id); e.value = v;
      e.dispatchEvent(new Event('input', { bubbles: true })); };
    set('kbTitle', '自动化测试条目'); set('kbKeywords', '测试关键词甲, 测试关键词乙');
    set('kbAnswer', '这是端到端测试写入的条目。');
  })()`);
  await page.evaluate(`document.getElementById('kbSaveBtn').click()`);
  check('新增条目写进知识库', await until(page, `window.Store.getEntries().length === ${kbBefore + 1}`));
  await page.evaluate(`document.getElementById('adminMask').click()`);
  await page.send('Page.navigate', { url: BASE + '/index.html' });
  await until(page, 'document.readyState==="complete"', 8000);
  check('刷新后条目仍在（localStorage 持久化）',
    await until(page, `window.Store.getEntries().length === ${kbBefore + 1}`, 5000));
  check('测试条目能被问答引擎命中', await page.evaluate(
    `window.Store.getEntries().some(e => e.title === '自动化测试条目')`));

  // 验证科普管理面板：点击「新增科普卡片」正常唤起表单并保存
  await page.evaluate(`document.getElementById('adminEntry').click()`);
  await until(page, `!document.getElementById('adminMask').hidden`);
  await page.evaluate(`document.querySelector('.admin-tab[data-tab="kepu"]').click()`);
  check('切换至科普管理面板', await until(page, `!!document.getElementById('kepuAddBtn')`));
  const kepuBefore = await page.evaluate(`window.Store.getHeritageCards().length`);
  await page.evaluate(`document.getElementById('kepuAddBtn').click()`);
  check('点击新增科普卡片唤起表单', await until(page, `document.getElementById('kepuForm').style.display !== 'none' && !!document.getElementById('kpName')`));
  await page.evaluate(`(() => {
    const set = (id, v) => { const e = document.getElementById(id); if (e) { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); } };
    set('kpName', '测试客家竹艺'); set('kpTag', '传统技艺 · 测试');
    set('kpDetail', '这是自动化测试新增的科普介绍。');
  })()`);
  await page.evaluate(`document.getElementById('kpSaveBtn').click()`);
  check('新增科普卡片写入持久化', await until(page, `window.Store.getHeritageCards().length === ${kepuBefore + 1}`));
  await page.evaluate(`document.getElementById('adminMask').click()`);

  await sectionKepuCrud();
  await sectionContentSync();
  await sectionAdminDevices();

  async function sectionKepuCrud() {
    if (BASE !== `http://127.0.0.1:${PORT}`) throw new Error('Card mutation tests must use the isolated local test server.');
    console.log('\n8b2. 科普卡片新增、编辑和删除的显示数量');
    await page.evaluate(`window.Admin.open()`);
    await until(page, `!!document.getElementById('adminLoginBtn') || !!document.querySelector('[data-tab="kepu"]')`);
    if (await page.evaluate(`!!document.getElementById('adminLoginBtn')`)) {
      await page.evaluate(`document.getElementById('adminPwInput').value='admin123'; document.getElementById('adminLoginBtn').click()`);
      if (!await until(page, `!!document.querySelector('[data-tab="kepu"]')`)) throw new Error('Local administrator login failed.');
    }
    await page.evaluate(`window.confirm=()=>true; document.querySelector('[data-tab="kepu"]').click()`);
    const backup = await page.evaluate(`window.Store.exportFullBundle()`);
    const baseCount = await page.evaluate(`window.Heritage.list().length`);
    const names = ['西昌围·重复核验', '关西围·重复核验'];
    const ids = [];
    const count = id => page.evaluate(`document.querySelectorAll(${JSON.stringify('[data-del-kepu="' + id + '"]')}).length`);
    const savedCount = id => page.evaluate(`window.Store.getHeritageCards().filter(c=>c.id===${JSON.stringify(id)}).length`);
    async function openKepu() {
      await page.evaluate(`window.Admin.open()`);
      await until(page, `!!document.querySelector('[data-tab="kepu"]')`);
      await page.evaluate(`document.querySelector('[data-tab="kepu"]').click()`);
    }
    try {
      for (const name of names) {
        await page.evaluate(`document.getElementById('kepuAddBtn').click(); document.getElementById('kpName').value=${JSON.stringify(name)}; document.getElementById('kpDetail').value='新增与删除重复反馈核验'; document.getElementById('kpSaveBtn').click()`);
        if (!await until(page, `document.getElementById('kepuForm').style.display==='none'`)) throw new Error('Card save did not finish.');
        const id = await page.evaluate(`window.Store.getHeritageCards().find(c=>c.name===${JSON.stringify(name)}).id`);
        ids.push(id);
        const actual = { saved: await savedCount(id), listed: await count(id) };
        check('每次新增只保存并显示一条：' + name, actual.saved === 1 && actual.listed === 1, JSON.stringify(actual));
      }
      check('科普后台总数与游客端一致', await page.evaluate(`document.querySelectorAll('#kepuList [data-del-kepu]').length === window.Heritage.list().length`));
      const customExpected = await page.evaluate(`window.Store.getHeritageCards().length`);
      check('自定义卡片统计没有翻倍', await page.evaluate(`Number(document.querySelectorAll('#adminBody .admin-stat-val')[1].textContent)===${customExpected}`));
      await shot(page, await count(ids[0]) === 1 ? 'kepu-single-after' : 'kepu-duplicate-before');
      await page.evaluate(`(async()=>!!(await window.Store.syncWithCloud()))()`, true);
      check('云端每个新增 ID 只有一条', await page.evaluate(`(async()=>{const d=await(await fetch('/api/admin/sync')).json();return ${JSON.stringify(ids)}.every(id=>d.kepuCustom.filter(c=>c.id===id).length===1)})()`, true));
      await reloadPage(page);
      await openKepu();
      check('刷新后每个新增 ID 仍只显示一条', (await count(ids[0])) === 1 && (await count(ids[1])) === 1);
      await page.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 2, mobile: true });
      check('360px 手机界面也只显示一条', (await count(ids[0])) === 1 && (await count(ids[1])) === 1);
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
      await page.evaluate(`document.querySelector(${JSON.stringify('[data-edit-kepu="' + ids[0] + '"]')}).click()`);
      check('编辑表单等待完整正文读取后打开', await until(page, `!!document.getElementById('kpDetail')`));
      check('四级非遗紧跟全部，每栏含数量，后台与前台一致', await page.evaluate(`(() => {
        const opts = [...document.getElementById('kpCategory').options].slice(1);
        const pills = [...document.querySelectorAll('#heritageCatPills [data-cat]')];
        return opts.map(o => o.value).join() === 'national,provincial,municipal,county,arch,folk'
          && pills.map(p => p.dataset.cat).join() === 'all,' + opts.map(o => o.value).join()
          && opts.map(o => o.text).join() === '国家级非遗,省级非遗,市级非遗,县级非遗,建筑聚落,客家童谣'
          && pills.every(p => p.querySelector('.h-pill-count').textContent === String(window.Heritage.list().filter(c => p.dataset.cat === 'all' || c.category === p.dataset.cat).length));
      })()`));
      await page.evaluate(`document.getElementById('kpCategory').value='county';
        document.getElementById('kpDetail').value='编辑只更新当前卡片'; document.getElementById('kpSaveBtn').click()`);
      await until(page, `document.getElementById('kepuForm').style.display==='none'`);
      check('编辑不增添副本，另一条不受影响', (await count(ids[0])) === 1 && await page.evaluate(`window.Store.getHeritageCards().find(c=>c.id===${JSON.stringify(ids[0])}).detail==='编辑只更新当前卡片' && window.Store.getHeritageCards().find(c=>c.id===${JSON.stringify(ids[1])}).detail==='新增与删除重复反馈核验'`));
      await page.evaluate(`document.querySelector('#heritageCatPills [data-cat="county"]').click()`);
      check('手动归入县级非遗后游客端只列出该卡片', await until(page, `
        document.querySelectorAll('#heritageGrid .h-card').length===1 &&
        document.querySelector('[data-cat="county"] .h-pill-count').textContent==='1' &&
        document.querySelector('#heritageGrid .h-name').textContent===${JSON.stringify(names[0])}`));
      await page.evaluate(`document.querySelector('#heritageCatPills [data-cat="all"]').click()`);
      await page.evaluate(`window.confirm=()=>true; document.querySelector(${JSON.stringify('[data-del-kepu="' + ids[0] + '"]')}).click()`);
      const deleted = { saved: await savedCount(ids[0]), listed: await count(ids[0]), otherSaved: await savedCount(ids[1]), otherListed: await count(ids[1]) };
      check('删除只移除选中的一条，保留另一条', deleted.saved === 0 && deleted.listed === 0 && deleted.otherSaved === 1 && deleted.otherListed === 1, JSON.stringify(deleted));
      await page.evaluate(`document.querySelector(${JSON.stringify('[data-del-kepu="' + ids[1] + '"]')}).click(); window.Store.syncWithCloud()`, true);
      check('删除两条后恢复原有卡片数量', await page.evaluate(`window.Heritage.list().length===${baseCount} && document.querySelectorAll('#kepuList [data-del-kepu]').length===${baseCount}`));
      await reloadPage(page); await openKepu();
      check('删除后刷新不会重新出现', (await count(ids[0])) === 0 && (await count(ids[1])) === 0);
      await page.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 900, deviceScaleFactor: 2, mobile: true });
      await page.evaluate(`window.Admin.close(); document.querySelector('[data-panel="panelHeritage"]').click()`);
      await until(page, `document.getElementById('heritageCatPills').clientWidth > 0 &&
        getComputedStyle(document.getElementById('panelHeritage')).opacity==='1'`);
      await page.evaluate(`document.querySelector('#heritageCatPills [data-cat="county"]').click()`);
      check('手机横滑分类栏可以完整显示县级非遗', await until(page, `(() => {
        const pills = document.getElementById('heritageCatPills');
        const last = pills.querySelector('[data-cat="county"]').getBoundingClientRect();
        return pills.scrollLeft > 0 && last.right <= pills.getBoundingClientRect().right + 1;
      })()`));
      await shot(page, '02-heritage-levels');
      await page.evaluate(`document.querySelector('#heritageCatPills [data-cat="all"]').click()`);
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    } finally {
      await page.evaluate(`window.Store.importFullBundle(${JSON.stringify(backup)}); window.Store.syncWithCloud()`, true);
      await page.evaluate(`window.Admin.close()`);
    }
  }

  async function sectionContentSync() {
    if (BASE !== `http://127.0.0.1:${PORT}`) throw new Error('Content tests require the isolated local backend.');
    console.log('\n8b3. 大批量带图上传、游客同步、离线恢复与普通正文换行');
    await page.evaluate(`window.Admin.open()`);
    await until(page, `!!document.getElementById('adminLoginBtn') || !!document.querySelector('[data-tab="kepu"]')`);
    if (await page.evaluate(`!!document.getElementById('adminLoginBtn')`)) {
      await page.evaluate(`document.getElementById('adminPwInput').value='admin123'; document.getElementById('adminLoginBtn').click()`);
      await until(page, `!!document.querySelector('[data-tab="kepu"]')`);
    }
    await page.evaluate(`(async()=>!!(await window.Store.syncWithCloud()))()`, true);
    const backup = await page.evaluate(`window.Store.exportFullBundle()`);
    const originalCount = await page.evaluate(`window.Store.getHeritageCards([]).length`);
    const browserInfo = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
    const browser = await Page.connect(browserInfo.webSocketDebuggerUrl);
    const { browserContextId } = await browser.send('Target.createBrowserContext');
    let phone;
    try {
      await page.evaluate(`document.querySelector('[data-tab="kepu"]').click(); document.getElementById('kepuAddBtn').click(); document.getElementById('kpName').value='普通正文与上传验证'; document.getElementById('kpDetail').value='第一段第一行\\n第一段第二行\\n\\n第二段：蓝染与竹编。'`);
      await page.evaluate(`(async()=>{const blob=await(await fetch('assets/model-references/landye-237.jpg')).blob();const transfer=new DataTransfer();transfer.items.add(new File([blob],'blue-dye.jpg',{type:'image/jpeg'}));const input=document.getElementById('kpImageFile');input.files=transfer.files;input.dispatchEvent(new Event('change'));})()`, true);
      check('实际选择本地图片后完成压缩且没有提示函数异常', await until(page, `document.getElementById('kpImage').value.startsWith('data:image/jpeg;') && document.getElementById('adminToast')?.textContent.includes('图片已读取并优化')`));
      await page.evaluate(`window.__realFetch=window.fetch; window.fetch=(u,o)=>String(u).includes('/api/admin/sync')?Promise.reject(new Error('offline test')):window.__realFetch(u,o); document.getElementById('kpSaveBtn').click()`);
      check('上传失败保留表单并明确提示尚未成功', await until(page, `!document.getElementById('kpSaveBtn').disabled && window.Store.getSyncStatus().pending && document.getElementById('adminToast')?.textContent.includes('草稿已保留') && document.getElementById('kepuForm').style.display!=='none'`));
      await page.evaluate(`window.fetch=window.__realFetch; document.getElementById('kpSaveBtn').click()`);
      check('重试由服务器确认后关闭表单且没有重复新增', await until(page, `document.getElementById('kepuForm').style.display==='none' && window.Store.getSyncStatus().status==='saved' && window.Store.getHeritageCards([]).filter(c=>c.name==='普通正文与上传验证').length===1`));
      await page.evaluate(`document.querySelector('[data-preview-kepu]').click()`);
      check('后台游客预览保留普通回车和空行分段', await page.evaluate(`(()=>{const cards=[...document.querySelectorAll('.admin-kepu-card')];const el=cards.find(c=>c.textContent.includes('普通正文与上传验证')).querySelector('.heritage-detail');return el.querySelectorAll('p').length===2&&el.querySelectorAll('br').length===1})()`));
      check('原有 HTML 正文保持兼容', await page.evaluate(`window.UI.formatHeritageDetail('<p>原有第一段</p><p>原有第二段</p>')==='<p>原有第一段</p><p>原有第二段</p>' && window.UI.formatHeritageDetail('温度 < 30℃').includes('&lt;')`));
      // Avoid tracing multi-megabyte image bodies over CDP; verify upload state and fresh-device reads instead.
      await page.send('Network.disable');
      const uploaded = await page.evaluate(`(async()=>{const c=document.createElement('canvas');c.width=c.height=320;const ctx=c.getContext('2d');const image=ctx.createImageData(320,320);for(let i=0;i<image.data.length;i+=4){image.data[i]=Math.random()*255;image.data[i+1]=Math.random()*255;image.data[i+2]=Math.random()*255;image.data[i+3]=255}ctx.putImageData(image,0,0);const photo=c.toDataURL('image/jpeg',0.9);for(let i=0;i<60;i++)window.Store.addHeritageCard({id:'large-card-'+i,name:'带图馆藏批量'+i,category:'craft',detail:'第一行\\n第二行',imageUrl:photo});window.__batchSaved=null;window.__batchUpload=window.Store.flushPending().then(saved=>window.__batchSaved=saved);return {bytes:photo.length*60};})()`, true);
      const batchFinished = await until(page, `window.__batchSaved!==null`, 20000);
      uploaded.saved = batchFinished && await page.evaluate(`window.__batchSaved`);
      check('60 条实际可解码图片超过旧 2MB 上限仍完整上传', uploaded.saved && uploaded.bytes > 2000000, JSON.stringify(uploaded));
      await reloadPage(page);
      await page.evaluate(`(async()=>!!(await window.Store.syncWithCloud()))()`, true);
      check('大容量 IndexedDB 缓存刷新后完整恢复', await page.evaluate(`window.Store.getHeritageCards([]).length===${originalCount + 61}`));
      const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
      phone = await Page.attach(targetId);
      await phone.send('Page.enable'); await phone.send('Runtime.enable');
      await phone.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 2, mobile: true });
      const { identifier } = await phone.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('nfyj_kepu_custom', JSON.stringify([{id:'legacy-draft',name:'旧手机尚未上传的资料'}]));` });
      await phone.send('Page.navigate', { url: BASE + '/index.html#/heritage' });
      await until(phone, `!!window.Store && !!window.Admin`);
      await phone.evaluate(`(async()=>!!(await window.Store.syncWithCloud()))()`, true);
      check('全新手机无需登录，旧草稿也不阻止显示全部云端馆藏', await phone.evaluate(`window.Store.getSession()===null && window.Store.getHeritageCards([]).length===${originalCount + 61} && Number(document.getElementById('hPillAll').textContent)===window.Heritage.list().length`), JSON.stringify(await phone.evaluate(`({count:window.Store.getHeritageCards([]).length,all:document.getElementById('hPillAll').textContent,status:window.Store.getSyncStatus(),session:window.Store.getSession()?.role,legacy:window.Store.getHeritageCards([]).some(c=>c.id==='legacy-draft')})`)));
      check('游客读取云端时仍能导出原手机未上传资料', await phone.evaluate(`JSON.parse(window.Store.exportFullBundle()).cloudDraft.kepuCustom.some(c=>c.id==='legacy-draft')`));
      await phone.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      await phone.evaluate(`document.querySelector('.h-card.is-custom .h-name').closest('button').click()`);
      const openPlainCard = `(()=>{window.Admin.close();document.querySelectorAll('.h-card').forEach(b=>{if(b.querySelector('.h-name').textContent==='普通正文与上传验证')b.click()})})()`;
      await phone.evaluate(openPlainCard);
      check('手机游客详情自动换行分段且没有横向溢出', await phone.evaluate(`document.getElementById('detailBody').querySelectorAll('p').length===2 && document.getElementById('detailBody').querySelectorAll('br').length===1 && document.documentElement.scrollWidth<=window.innerWidth+1`));
      await shot(phone, 'content-sync-phone-paragraphs');
      await phone.evaluate(`(async()=>{const r=await window.Store.verifyLogin('admin123');window.Store.saveSession(r);return !!(await window.Store.syncWithCloud())})()`, true);
      check('登录后自动合并旧手机独立新增，云端原内容不丢失', await phone.evaluate(`window.Store.getHeritageCards([]).length===${originalCount + 62} && window.Store.getHeritageCards([]).some(c=>c.id==='legacy-draft')`), JSON.stringify(await phone.evaluate(`({count:window.Store.getHeritageCards([]).length,all:document.getElementById('hPillAll').textContent,status:window.Store.getSyncStatus(),session:window.Store.getSession()?.role,legacy:window.Store.getHeritageCards([]).some(c=>c.id==='legacy-draft')})`)));
      await page.evaluate(`window.Store.addHeritageCard({id:'desktop-extra',name:'另一台设备独立新增'}); window.Store.flushPending()`, true);
      const offlineScript = `window.__onlineFetch=window.fetch;window.fetch=(u,o)=>String(u).includes('/api/admin/sync')?Promise.reject(new Error('offline test')):window.__onlineFetch(u,o);`;
      const offline = await phone.send('Page.addScriptToEvaluateOnNewDocument', { source: offlineScript });
      await phone.evaluate(offlineScript);
      await phone.evaluate(`window.Store.addHeritageCard({id:'offline-draft',name:'手机断网时未完成的上传'}); window.Store.flushPending()`, true);
      await reloadPage(phone);
      await phone.evaluate(`(async()=>!!(await window.Store.syncWithCloud()))()`, true);
      check('断网接口下刷新仍能从 IndexedDB 恢复未上传草稿', await phone.evaluate(`window.Store.getHeritageCards([]).some(c=>c.id==='offline-draft') && window.Store.getSyncStatus().status==='error'`));
      check('游客页面明确提示联网失败而不是静默只显示内置条目', await phone.evaluate(`!document.getElementById('heritageSyncNotice').hidden && document.getElementById('heritageSyncLabel').textContent.includes('离线内容')`));
      await phone.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: offline.identifier });
      await phone.evaluate(`window.fetch=window.__onlineFetch; (async()=>!!(await window.Store.syncWithCloud()))()`, true);
      check('联网后合并双方新增，所有旧内容及草稿均保留', await phone.evaluate(`window.Store.getHeritageCards([]).length===${originalCount + 64} && window.Store.getHeritageCards([]).some(c=>c.id==='desktop-extra') && window.Store.getHeritageCards([]).some(c=>c.id==='offline-draft')`), JSON.stringify(await phone.evaluate(`({count:window.Store.getHeritageCards([]).length,all:document.getElementById('hPillAll').textContent,status:window.Store.getSyncStatus(),session:window.Store.getSession()?.role,legacy:window.Store.getHeritageCards([]).some(c=>c.id==='legacy-draft')})`)));
      await page.evaluate(`(async()=>!!(await window.Store.syncWithCloud()))()`, true);
      await page.evaluate(`window.Store.deleteHeritageCard('large-card-0'); window.Store.flushPending()`, true);
      await phone.evaluate(`window.Store.logout();`, true);
      await phone.evaluate(`(async()=>!!(await window.Store.syncWithCloud()))()`, true);
      check('删除只影响指定条目，游客手机与电脑数量一致', await phone.evaluate(`window.Store.getHeritageCards([]).length===${originalCount + 63} && !window.Store.getHeritageCards([]).some(c=>c.id==='large-card-0') && window.Store.getHeritageCards([]).some(c=>c.id==='large-card-1')`), JSON.stringify(await phone.evaluate(`({count:window.Store.getHeritageCards([]).length,all:document.getElementById('hPillAll').textContent,status:window.Store.getSyncStatus(),session:window.Store.getSession()?.role,legacy:window.Store.getHeritageCards([]).some(c=>c.id==='legacy-draft')})`)));
    } finally {
      phone?.ws.close();
      await browser.send('Target.disposeBrowserContext', { browserContextId }); browser.ws.close();
      await page.evaluate(`window.Store.importFullBundle(${JSON.stringify(backup)}); window.Store.flushPending()`, true);
      await page.evaluate(`window.Admin.close()`);
      await page.send('Network.enable');
    }
  }

  async function sectionAdminDevices() {
    if (BASE !== `http://127.0.0.1:${PORT}`) throw new Error('Administrator mutation tests must use the isolated local test server.');
    console.log('\n8b. 独立电脑/手机的管理员登录与持久化');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.send('Page.navigate', { url: BASE + '/index.html#admin-auth=super' });
    await until(page, `!!window.Admin && !!window.Store`);
    await page.evaluate(`window.Store.clearSession(); window.Admin.open(); window.__alerts=[]; window.alert=(text)=>window.__alerts.push(text)`);
    check('URL 免密参数不能赋予管理员身份', await page.evaluate(`!window.Store.getSession() && !!document.getElementById('adminLoginBtn')`));
    async function uiLogin(target, password) {
      if (!(await until(target, "!!document.getElementById('adminPwInput')"))) return false;
      await target.evaluate(`document.getElementById('adminPwInput').value=${JSON.stringify(password)}; document.getElementById('adminLoginBtn').click()`);
      return until(target, `!!document.getElementById('adminHeaderLogoutBtn')`, 8000);
    }
    check('电脑端由真实接口登录管理员', await uiLogin(page, 'admin123'));
    const adminStyle = await page.evaluate(`(()=>{let e=document.getElementById('adminPanel');return {className:e.className,maxWidth:getComputedStyle(e).maxWidth}})()`);
    check('电脑管理面板使用 960px 工作区', adminStyle.maxWidth === '960px', JSON.stringify(adminStyle));
    await page.evaluate(`document.querySelector('[data-tab="sys"]').click(); document.getElementById('newPw1').value='DeviceCheck2026!'; document.getElementById('newPw2').value='DeviceCheck2026!'; document.getElementById('pwSaveBtn').click()`);
    check('改密在服务器确认之后才提示成功', await until(page, `window.__alerts.some(t=>t.includes('主密码已在云端修改'))`));
    await shot(page, 'admin-desktop');
    const version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
    const browser = await Page.connect(version.webSocketDebuggerUrl);
    const { browserContextId } = await browser.send('Target.createBrowserContext');
    let phone;
    const phoneErrors = [];
    try {
      const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
      phone = await Page.attach(targetId);
      phone.on(m => { if (m.method === 'Runtime.exceptionThrown') phoneErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); });
      await phone.send('Page.enable'); await phone.send('Runtime.enable'); await phone.send('Network.enable');
      await phone.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 2, mobile: true });
      await phone.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1' });
      await phone.send('Page.navigate', { url: BASE + '/index.html' });
      await until(phone, `!!window.Admin && !!window.Store`);
      check('新手机没有共享电脑的本地会话', await phone.evaluate(`window.Store.getSession() === null && !localStorage.getItem('nfyj_admin_pw')`));
      await phone.evaluate(`window.Admin.open()`);
      check('手机本机存储就绪后显示登录表单', await until(phone, "!!document.getElementById('adminPwInput')"));
      await phone.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      await phone.evaluate(`document.getElementById('adminPwInput').value='DeviceCheck2026!'; document.getElementById('adminLoginBtn').click()`);
      check('断网显示网络错误而非密码错误', await until(phone, `document.getElementById('adminPwError').textContent.includes('连接失败')`));
      check('网络错误不清空已输入的密码', await phone.evaluate(`document.getElementById('adminPwInput').value==='DeviceCheck2026!'`));
      await phone.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      check('手机连接恢复后用电脑修改的新密码登录', await uiLogin(phone, 'DeviceCheck2026!'));
      check('手机管理员面板在 360px 内显示', await phone.evaluate(`document.documentElement.scrollWidth <= window.innerWidth + 1`));
      check('手机顶部按钮保持完整文字并换行布局', await phone.evaluate(`getComputedStyle(document.getElementById('adminHeaderSyncBtn')).whiteSpace==='nowrap' && getComputedStyle(document.querySelector('.admin-header')).flexWrap==='wrap'`));
      const added = await page.evaluate(`(async()=>{const entry=window.Store.addEntry({title:'跨端浏览器验证',answer:'同一服务器持久化'});await window.Store.syncWithCloud();return entry.id})()`, true);
      await phone.evaluate(`(async()=>!!(await window.Store.syncWithCloud()))()`, true);
      check('电脑录入的内容同步到全新手机', await phone.evaluate(`window.Store.getEntries().some(e=>e.id===${JSON.stringify(added)})`));
      await reloadPage(phone);
      check('手机刷新保留自己的服务器会话', await phone.evaluate(`window.Store.getSession()?.role==='super_admin'`));
      await phone.evaluate(`window.Admin.open()`); await until(phone, `!!document.getElementById('adminCloudStatus')`);
      await shot(phone, 'admin-phone');
      await phone.evaluate(`window.Store.logout()`, true);
      check('手机退出不影响电脑会话', await page.evaluate(`(async()=>!!(await window.Store.syncWithCloud())?.session)()`, true));
      await phone.evaluate(`window.Admin.open()`);
      await phone.evaluate(`document.getElementById('adminPwInput').value='admin123'; document.getElementById('adminLoginBtn').click()`);
      check('改密后旧默认密码确实被拒绝', await until(phone, `document.getElementById('adminPwError').textContent.includes('密码错误或邀请令牌无效')`));
      check('手机端无未捕获脚本异常', phoneErrors.length === 0, phoneErrors.join(' | '));
    } finally {
      phone?.ws.close();
      await browser.send('Target.disposeBrowserContext', { browserContextId }); browser.ws.close();
    }
  }

  console.log('\n9. 布局');
  await page.evaluate(`localStorage.removeItem('nfyj_kb_custom'); localStorage.removeItem('nfyj_kepu_custom');`);
  await page.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 640, deviceScaleFactor: 2, mobile: true });
  await page.evaluate(`document.querySelector('[data-panel="panelChat"]').click()`);
  const fits = await page.evaluate(`document.documentElement.scrollWidth <= window.innerWidth + 1`);
  check('no horizontal overflow at 360px', fits);
  const heroVisible = await page.evaluate(`(() => { const r = document.querySelector('#avatarWrap img.avatar').getBoundingClientRect();
    return r.width > 40 && r.height > 80 && r.right <= window.innerWidth + 1; })()`);
  check('avatar still on-canvas at 360px', heroVisible);
  await shot(page, '07-mobile');

  await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await until(page, `document.querySelector('#avatarWrap img.avatar')`);
  const desk = await page.evaluate(`(() => { const r = document.querySelector('#avatarWrap img.avatar').getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), overflow: document.documentElement.scrollWidth > window.innerWidth + 1 }; })()`);
  check('no horizontal overflow at 1280px', !desk.overflow);
  check('avatar keeps its aspect ratio on desktop', Math.abs(desk.w / desk.h - 520 / 912) < 0.06,
    desk.w + 'x' + desk.h);
  await shot(page, '08-desktop');

  console.log('\n9b. 连续切换 Tab');
  const tabOrder = [];
  for (let i = 0; i < 6; i++) {
    const k = i % 4;
    tabOrder.push(await page.evaluate(`document.querySelectorAll('.main-tab')[${k}].dataset.panel`));
    await page.evaluate(`document.querySelectorAll('.main-tab')[${k}].click()`);
  }
  const last = tabOrder[tabOrder.length - 1];
  const active = await page.evaluate(`document.querySelector('.tab-panel.active').id`);
  check('连点后停在正确的面板', active === last, active + ' (expected ' + last + ')');
  check('连点后页面仍可交互', await until(page, `document.querySelector('#${last} .dc-tab, #${last} .h-card, #${last} .msg, #${last} .c3d-item')`));

  await sectionDialect();
  async function sectionDialect() {
  console.log('\n9b2. 路由与方言语音库');
  await page.evaluate(`document.querySelector('[data-panel="viewDialect"]').click()`);
  check('点方言 Tab 会写进地址栏',
    await until(page, `location.hash === '#/dialect'`), await page.evaluate(`location.hash`));
  check('方言面板成为当前视图',
    await until(page, `document.querySelector('.tab-panel.active').id === 'viewDialect'`));
  const dlCount = await page.evaluate(`document.querySelectorAll('#dlTracks .dl-track').length`);
  const dataVids = await page.evaluate(`window.Diancang.videoExhibits().length`);
  check('语音库列出全部真实讲解条目', dlCount === dataVids && dlCount >= 11, dlCount + ' / ' + dataVids);
  await page.evaluate(`document.querySelectorAll('#dlTracks .dl-track')[0].click()`);
  check('点一条后正在播放区更新', await until(page,
    `document.getElementById('dlNowName').textContent === window.Diancang.videoExhibits()[0].item.name`));
  check('点一条后挂出讲解页并可在新窗口打开', await until(page,
    `(() => {
      const link = document.querySelector('#dlFrame a.media-source-link[target="_blank"]');
      const frame = document.querySelector('#dlFrame iframe[src]');
      return link && frame && link.href === frame.src && link.href === window.Diancang.videoExhibits()[0].item.videoUrl;
    })()`));
  check('当前曲目在列表里高亮', await until(page,
    `!!document.querySelector('#dlTracks .dl-track.is-active')`));

  // 检索已经搬到典藏（7c）；方言面板这里只做「字 → 读音」，三层来源分别标注
  check('语音库导出条数与典藏登记一致',
    await page.evaluate(`window.Dialect.count()`) === dataVids,
    await page.evaluate(`window.Dialect.count()`) + ' / ' + dataVids);
  check('方言面板不再自带一套视频检索', await page.evaluate(
    `!document.getElementById('dlQuery') && !document.getElementById('dlSentence')`));

  }

  async function sectionRhyme() {
    console.log('\n9b2a. 月光光真实音频播放');
    await page.evaluate(`document.querySelector('[data-panel="viewDialect"]').click()`);
    check('童谣使用页面内控件，不暴露原生音频或下载入口', await page.evaluate(`!!document.getElementById('rhymePlay') && !document.querySelector('.dl-rhyme-card audio, .dl-rhyme-card video, .dl-rhyme-card [download]')`));
    const resource = await page.evaluate(`fetch('assets/audio/yueguangguang.bin').then(async r=>({ok:r.ok,type:r.headers.get('content-type'),size:(await r.arrayBuffer()).byteLength}))`, true);
    check('录音二进制资源完整，未返回HTML或音视频类型', resource.ok && !/html|audio|video/.test(resource.type) && resource.size>100000, JSON.stringify(resource));
    check('唱词列表从字幕同一数据源加载完整续唱和释义',await until(page,`document.querySelectorAll('#rhymeLyrics .dl-rhyme-item').length===14 && [...document.querySelectorAll('#rhymeLyrics .dl-rhyme-item')].every(row=>row.querySelector('.dl-rhyme-mandarin').textContent.length>8)`));
    check('页面唱词逐句等于字幕索引，时间段全部有效',await page.evaluate(`fetch('assets/audio/yueguangguang-captions.json').then(r=>r.json()).then(data=>{
      const rows=[...document.querySelectorAll('#rhymeLyrics .dl-rhyme-dialect')].map(row=>row.textContent);
      return JSON.stringify(rows)===JSON.stringify(data.lines.map(line=>line.text)) && data.cues.every(cue=>Number.isInteger(cue.line) && rows[cue.line] && cue.start<cue.end && cue.end<=data.duration);
    })`,true));
    check('唱词对照民间传唱整理与全部8句国际音标',await page.evaluate(`/讨妇娘/.test(document.querySelector('.dl-rhyme-card').textContent) && /鲤嫲/.test(document.querySelector('.dl-rhyme-card').textContent) && /种韭菜/.test(document.querySelector('.dl-rhyme-card').textContent) && /一口塘/.test(document.querySelector('.dl-rhyme-card').textContent) && /长嘅/.test(document.querySelector('.dl-rhyme-card').textContent) && document.querySelectorAll('#rhymeLyrics .dl-rhyme-ipa').length===8`));
    await page.send('Runtime.evaluate', {
      expression: `document.getElementById('rhymePlay').click()`, userGesture:true,
    });
    check('Web Audio解码录音且播放进度实际前进', await until(page, `document.getElementById('rhymePlay').getAttribute('aria-pressed')==='true' && +document.getElementById('rhymeSeek').value>0.5 && +document.getElementById('rhymeSeek').max>30`,15000));
    check('录音在广告语开始之前结束，保留完整童谣收尾',await page.evaluate(`Math.abs(+document.getElementById('rhymeSeek').max-78.4)<0.05`));
    check('前奏字幕保持空白，不提前显示歌词且不出现非歌词表述',await until(page,`document.getElementById('rhymeSubtitle').textContent===''`));
    check('字幕全程不包含前奏/间奏/尾声/播放结束等非歌词文字',await page.evaluate(`!/(前奏|间奏|尾声|播放结束)/.test(document.getElementById('rhymeSubtitle').textContent)`));
    await page.evaluate(`document.getElementById('rhymePlay').click()`);
    const pausedAt=await page.evaluate(`+document.getElementById('rhymeSeek').value`);
    await sleep(400);
    check('童谣暂停后进度保持',await page.evaluate(`document.getElementById('rhymePlay').getAttribute('aria-pressed')==='false' && Math.abs(+document.getElementById('rhymeSeek').value-${pausedAt})<0.05`));
    for(const [second,lyric,activeIdx] of [
      [4.3,'月光光，秀才郎。', 0],
      [6.6,'骑白马，过莲塘。', 1],
      [9.8,'莲塘背，栽韭菜。', 2],
      [22.2,'短的拿来做学堂。', 7],
      [26.8,'月光光，秀才郎。', 0],
      [38.0,'结亲家。', 3],
      [42.8,'亲家门前一眼塘，', 4],
      [58.1,'做个学堂四四方，', 8],
      [60.8,'两个姐妹拜月光。', 9],
      [64.3,'拜得月光。', 10],
      [67.2,'马又走，马又走，', 11],
      [71.2,'追的马来天又光。', 12],
      [74.5,'天又光。', 13]
    ]){
      await page.evaluate(`(()=>{const s=document.getElementById('rhymeSeek');s.value=${second};s.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      check('拖动至 '+second+' 秒显示该段实际唱词',await until(page,`document.getElementById('rhymeSubtitle').textContent===${JSON.stringify(lyric)}`));
      check('该段字幕高亮对应唱词条目 '+second+' 秒',await page.evaluate(`document.querySelectorAll('#rhymeLyrics [aria-current="true"]').length===1 && document.querySelectorAll('#rhymeLyrics .dl-rhyme-item')[${activeIdx}].getAttribute('aria-current')==='true'`));
    }
    await page.evaluate(`document.getElementById('rhymeCaptionToggle').click()`);
    check('字幕可关闭，不改变暂停位置',await page.evaluate(`document.getElementById('rhymeSubtitle').hidden && +document.getElementById('rhymeSeek').value===74.5`));
    await page.evaluate(`document.getElementById('rhymeCaptionToggle').click()`);
    check('重新显示字幕保留当前句',await page.evaluate(`!document.getElementById('rhymeSubtitle').hidden && document.getElementById('rhymeSubtitle').textContent==='天又光。'`));
    await page.evaluate(`(()=>{const s=document.getElementById('rhymeSeek');s.value=10;s.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    check('暂停状态可拖动到指定时间',await until(page,`+document.getElementById('rhymeSeek').value===10 && document.getElementById('rhymeTime').textContent.startsWith('0:10 /')`));
    await page.send('Runtime.evaluate',{expression:`document.getElementById('rhymePlay').click()`,userGesture:true});
    check('从指定时间继续播放',await until(page,`+document.getElementById('rhymeSeek').value>10.5 && document.getElementById('rhymePlay').getAttribute('aria-pressed')==='true'`,5000));
    check('播放跨过歌词间隔自动切换下一句',await until(page,`+document.getElementById('rhymeSeek').value>=11.5 && document.getElementById('rhymeSubtitle').textContent==='韭菜花，结亲家。'`,5000));
    await page.evaluate(`(()=>{const s=document.getElementById('rhymeSeek');s.value=20;s.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    check('播放中拖动进度仍继续播放',await until(page,`+document.getElementById('rhymeSeek').value>20.5 && document.getElementById('rhymePlay').getAttribute('aria-pressed')==='true'`,5000));
    check('播放中跳转后字幕同步更新',await page.evaluate(`document.getElementById('rhymeSubtitle').textContent==='长的拿来伴酒食，'`));
    await page.evaluate(`document.getElementById('rhymePlay').click()`);
    await shot(page,'rhyme-playback');
    await page.evaluate(`(()=>{const s=document.getElementById('rhymeSeek');s.value=+s.max-0.25;s.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await page.send('Runtime.evaluate',{expression:`document.getElementById('rhymePlay').click()`,userGesture:true});
    check('录音结束后播放器回到可重播状态',await until(page,`document.getElementById('rhymePlay').getAttribute('aria-pressed')==='false' && /播放结束/.test(document.getElementById('rhymeAudioStatus').textContent)`,5000));
    check('播放结束字幕清空，不出现播放结束等非歌词字样',await page.evaluate(`document.getElementById('rhymeSubtitle').textContent===''`));
    check('播放结束清除唱词高亮',await page.evaluate(`!document.querySelector('#rhymeLyrics [aria-current="true"]')`));
    await page.evaluate(`(()=>{const s=document.getElementById('rhymeSeek');s.value=9.8;s.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    check('结束后拖回正文恢复暂停提示与对应唱词',await page.evaluate(`document.getElementById('rhymeAudioStatus').textContent.startsWith('已暂停') && document.getElementById('rhymeSubtitle').textContent==='莲塘背，栽韭菜。' && document.querySelectorAll('#rhymeLyrics .dl-rhyme-item')[2].getAttribute('aria-current')==='true'`));
    await page.evaluate(`(()=>{const s=document.getElementById('rhymeSeek');s.value=s.max;s.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await page.send('Runtime.evaluate',{expression:`document.getElementById('rhymePlay').click()`,userGesture:true});
    check('结束后重播从头开始',await until(page,`document.getElementById('rhymePlay').getAttribute('aria-pressed')==='true' && +document.getElementById('rhymeSeek').value>0 && +document.getElementById('rhymeSeek').value<5`,5000));
    check('重播时字幕恢复空白不提前显示歌词',await page.evaluate(`document.getElementById('rhymeSubtitle').textContent===''`));
    await page.evaluate(`document.getElementById('rhymePlay').click()`);
  }
  await sectionRhyme();


  // 深链：直接带 hash 打开，应落到对应视图（分享链接的前提）
  await page.send('Page.navigate', { url: BASE + '/index.html#/diancang' });
  await until(page, 'document.readyState==="complete"', 8000);
  check('深链 #/diancang 直达典藏视图', await until(page,
    `document.querySelector('.tab-panel.active').id === 'panelDiancang'`, 6000));
  await page.send('Page.navigate', { url: BASE + '/index.html#/nonsense-route' });
  await until(page, 'document.readyState==="complete"', 8000);
  check('未知 hash 回落问答而不是白屏', await until(page,
    `document.querySelector('.tab-panel.active').id === 'panelChat'`, 6000));

  console.log('\n9b3. 回答里带出客家话原声讲解');
  await page.evaluate(`localStorage.setItem('nfyj_api_config', JSON.stringify({ mode: 'rules' }))`);
  // 强制一次真正的重新加载：导航到同一个 URL 只是换 hash，页面状态（包括上一条
  // 还没答完的问题）会一路带过来，那样读到的"最新气泡"可能根本不是本次问的。
  await page.send('Page.navigate', { url: BASE + '/index.html?fresh=' + Date.now() + '#/chat' });
  await until(page, 'document.readyState==="complete"', 8000);
  await until(page, `!!document.getElementById('chatInput')`, 6000);
  await until(page, `document.querySelectorAll('.msg-bot').length === 0`, 6000);
  // 问的就是「采茶戏」，它有客家话讲解，理应在答复下面给出入口。
  // 数卡片必须只数最新那条气泡：气泡会累积，数整个页面等于把上一条答对的也算数。
  const lastChips = `(${`[...document.querySelectorAll('.msg-bot')].pop()
    ? [...[...document.querySelectorAll('.msg-bot')].pop().querySelectorAll('.msg-video-chip')].map(b => b.textContent)
    : []`})`;
  await until(page, `!document.getElementById('sendBtn').disabled`, 20000);
  const userBefore = await page.evaluate(`document.querySelectorAll('.msg-user').length`);
  await page.evaluate(`(() => { const i = document.getElementById('chatInput');
    i.value = '采茶戏是什么？'; i.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('sendBtn').click(); })()`);
  // 先确认这条问题真的发出去了（busy 时点击会被吞掉），再等答复与卡片
  const sent = await until(page, `document.querySelectorAll('.msg-user').length > ${userBefore}`, 8000);
  await until(page, `[...document.querySelectorAll('.msg-bot')].pop()
    && [...document.querySelectorAll('.msg-bot')].pop().innerText.trim().length > 6`, 25000);
  const chipAppeared = await until(page, `${lastChips}.length > 0`, 30000);
  const seenChips = await page.evaluate(lastChips);
  const seenLast = await page.evaluate(`(() => { const b = [...document.querySelectorAll('.msg-bot')].pop();
    return b ? b.innerText.replace(/\\s+/g, ' ').slice(0, 30) : '(没有气泡)'; })()`);
  const seenStatus = await page.evaluate(`document.getElementById('engineStatus').innerText`);
  check('答案下方挂出原声讲解入口',
    sent && chipAppeared && /采茶戏/.test(seenChips.join('')),
    JSON.stringify({ sent: sent, chips: seenChips, last: seenLast, status: seenStatus }));
  const clicked = await page.evaluate(`(() => { const b = [...document.querySelectorAll('.msg-bot')].pop();
    const c = b && b.querySelector('.msg-video-chip'); if (c) { c.click(); return true; } return false; })()`);
  check('点讲解入口打开视频弹层',
    clicked && await until(page, `!document.getElementById('videoMask').hidden`),
    clicked ? '' : '最新气泡里没有可点的卡片');
  await page.evaluate(`document.getElementById('videoClose').click()`);

  // 挂卡只认"问题或答案里真的点了那件展品"。以前表里有 '戏' '唱' '调' '汤' 这类
  // 单字触发词，自我介绍和兜底答复里沾一个字就挂一段别人的讲解。
  const strict = await page.evaluate(`(() => {
    const d = window.Diancang;
    const intro = '我是「阿蓝」，龙南客家非遗数字助手的虚拟讲解员。我们是南昌大学的实践团队，'
      + '围绕蓝染、竹编、客家织带和采茶戏等客家非遗做数字化保护与传播。';
    const names = (a) => a.map((x) => x.name);
    return {
      intro: names(d.findRelatedVideos('你们在做什么', intro)),
      song: names(d.findRelatedVideos('客家童谣是什么？', '客家童谣里常唱到采茶戏的调子')),
      snack: names(d.findRelatedVideos('龙南有什么好吃的', '仙水冻是客家消暑小吃')),
      removed: names(d.findRelatedVideos('三及第、黄元米果、龙南芋羹')),
      none: names(d.findRelatedVideos('围屋长什么样', '围屋是中轴对称的城堡式建筑'))
    };
  })()`);
  check('自我介绍里不挂视频', strict.intro.length === 0, JSON.stringify(strict.intro));
  check('挂出来的都是答复真点过名的展品',
    strict.song.indexOf('采茶戏') > -1 && strict.snack.indexOf('仙水冻') > -1 && strict.removed.length === 0
    && strict.none.length === 0, JSON.stringify(strict));

  // 兜底答复走的是 attachVideos 里 result.fallback 那一行守卫。这里不配断言：
  // 兜底文案里本来就不含任何有讲解视频的展品名，去掉守卫也不会有卡冒出来，
  // 断言写了也不会红——那种"永远通过"的检查比没有更糟。守卫留着，防的是
  // 以后有人把兜底文案改成点名展品的样子。

  console.log('\n10. console / network hygiene');
  // 第三方方言视频页、线上大模型、萌典都只是被内嵌/调用，其可达性不算本站缺陷。
  // 萌典尤其要注意：查不到的词它就是按设计返回 404，这不是本站的子资源挂了。
  const EXT = /favicon|ERR_CONNECTION_RESET|DevTools|hlcode\.pro|siliconflow|moedict\.tw|ERR_ABORTED\s+Media/i;
  const realErrors = consoleErrors.filter((e) => !EXT.test(e));
  const realNet = netFailures.filter((f) => !EXT.test(f));
  check('no uncaught page errors', realErrors.length === 0, realErrors.slice(0, 5).join(' | '));
  check('no failed subresource requests', realNet.length === 0, realNet.slice(0, 5).join(' | '));

  return { passed, failed, results };
}

/* ------------------------------------------------------------------ driver */
let chrome, server;
try {
  server = await startServer();
  chrome = await launchChrome(process.argv.includes('--headed'));
  const out = await run();
  console.log('\n──────────────────────────────');
  console.log(`${out.passed} passed, ${out.failed} failed`);
  console.log('screenshots → ' + SHOTS);
  process.exitCode = out.failed ? 1 : 0;
} catch (err) {
  console.error('\nRUNNER ERROR:', err.message);
  process.exitCode = 2;
} finally {
  killChrome(chrome);
  server?.close();
}
