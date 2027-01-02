import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAdminBackend } from './helpers/admin-harness.mjs';
import { startSiteServer } from './helpers/site-server.mjs';

const output = '.cache/ai-admin';
fs.mkdirSync(output, { recursive:true });
const {chromium, webkit} = await import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE ||
  '.cache/browser-check/node_modules/playwright/index.mjs')).href);
const upstream = globalThis.fetch;
const fake = 'synthetic-do-not-send-key';
for (const engine of ['chromium','webkit']) {
  const backend = createAdminBackend();
  backend.env.CF_PAGES_BRANCH = 'codex';
  backend.env.SILICONFLOW_API_KEY = 'synthetic-site-default';
  backend.env.AI_SETTINGS_MASTER_KEY = btoa('2'.repeat(32));
  const server = await startSiteServer({root:process.cwd(),port:0,backend});
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = engine === 'chromium' ? await chromium.launch({headless:true,
    executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe'}) : await webkit.launch();
  const calls = [], errors = [];
  globalThis.fetch = async (url, options) => {
    assert.equal(new URL(url).hostname,'api.deepseek.com');
    calls.push(options.headers.Authorization);
    if (options.headers.Authorization !== 'Bearer '+fake) return new Response('do not forward body',{status:401});
    return Response.json({choices:[{message:{content:'{"ok":true}'}}]});
  };
  try {
    const context = await browser.newContext({viewport:engine === 'chromium' ? {width:1152,height:860} : {width:390,height:844}});
    await context.route('**/js/secrets.js*', route=>route.fulfill({contentType:'application/javascript',body:'window.APP_SECRETS={};'}));
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', error=>errors.push(error.message));
    page.on('dialog', dialog=>dialog.accept());
    await page.goto(base+'/#/chat');
    await page.waitForFunction(()=>window.Store?.getSyncStatus().cloudLoaded);
    await page.evaluate(()=>window.Admin.open());
    await page.locator('#adminPwInput').fill('admin123');
    await page.locator('#adminLoginBtn').click();
    const tab = page.locator('[data-tab="ai"]');
    await tab.click();
    const key = page.locator('#aiServiceSecret'), provider = page.locator('#aiProvider');
    const waitFor = text => page.waitForFunction(text=>document.querySelector('.ai-service [role=status]')?.textContent.includes(text), text);
    await provider.waitFor();
    assert.equal(await provider.inputValue(),'siliconflow');
    assert.equal(await key.inputValue(),'');
    await page.screenshot({path:output+'/admin-'+engine+'.png'});
    await provider.selectOption('deepseek');
    await page.locator('#aiServiceTest').click();
    await waitFor('请先填写');
    assert.equal(calls.length,0);
    await key.fill('synthetic-wrong-key');
    await page.locator('#aiServiceSave').click();
    await waitFor('认证未通过');
    assert.match(await page.locator('.ai-current').textContent(),/硅基流动/);
    await key.fill(fake);
    await page.locator('#aiServiceTest').click();
    await waitFor('连接成功');
    assert.match(await page.locator('.ai-current').textContent(),/硅基流动/);
    await page.locator('#aiServiceSave').click();
    await waitFor('已启用');
    assert.equal(await key.inputValue(),'');
    assert.equal(calls.length,3);
    assert.equal(await page.evaluate(()=>document.querySelector('.ai-service').scrollWidth <= document.querySelector('.ai-service').clientWidth+1),true);
    assert.equal(await page.evaluate(value=>[JSON.stringify(localStorage),JSON.stringify(sessionStorage),
      JSON.stringify(window.Store.exportFullBundle()),document.body.textContent].some(text=>text.includes(value)),fake),false);
    await page.locator('[data-tab="kb"]').click();
    await tab.click();
    await provider.waitFor();
    assert.equal(await provider.inputValue(),'deepseek');
    assert.equal(await key.inputValue(),'');
    await key.fill(fake);
    await provider.selectOption('bailian');
    assert.equal(await key.inputValue(),'');
    await page.locator('#aiServiceReset').click();
    await waitFor('已恢复');
    assert.equal(await provider.inputValue(),'siliconflow');
    assert.equal(await key.inputValue(),'');
    assert.deepEqual(errors,[]);
    console.log(engine,'PASS — admin, connection test, failure rollback, activate, privacy, switching, reset');
  } finally {
    globalThis.fetch=upstream;
    await browser.close();
    await new Promise(resolve=>server.close(resolve));
  }
}
