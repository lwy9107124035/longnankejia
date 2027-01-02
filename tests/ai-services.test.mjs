import assert from 'node:assert/strict';
import test from 'node:test';
import {createAdminBackend} from './helpers/admin-harness.mjs';
import {onChat, onAudio} from '../functions/_lib/siliconflow.js';
import {resolveService} from '../functions/_lib/ai-services.js';

const origin = 'http://127.0.0.1:8931';
const fake = name => 'synthetic-test-credential-' + name;
const success = () => Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
const provider = { provider: 'deepseek', model: 'deepseek-flash', secret: fake('deepseek') };
const silicon = { provider: 'siliconflow', model: 'Qwen/Qwen3-30B-A3B-Instruct-2507', secret: fake('second') };

async function fixture(t) {
  const site = createAdminBackend();
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; site.close(); });
  site.env.AI_SETTINGS_MASTER_KEY = btoa('1'.repeat(32));
  site.env.SILICONFLOW_API_KEY = fake('site');
  site.env.CF_PAGES_BRANCH = 'codex';
  const {bearer} = (await site.call({ action: 'login', credential: 'admin123', clientId: 'service-test' })).data;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({url, ...options});
    return success();
  };
  const action = (verb, input = {}, login = bearer, source = origin) =>
    site.call({action: 'ai_service_' + verb, ...input}, login, {Origin: source});
  const chat = () => onChat(new Request(origin + '/api/ai/chat/completions', {
    method: 'POST', headers: {Origin: origin, 'Content-Type':'application/json', 'CF-Connecting-IP':'192.0.2.99'},
    body: JSON.stringify({ model: silicon.model, messages:[{role:'system',content:'你是馆内讲解员，请输出 JSON'}] })
  }), {env:site.env});
  return {site, bearer, requests, action, chat};
}

test('service actions require a current same-origin super-admin session on the configured site', async t => {
  const {site, bearer, action, requests} = await fixture(t);
  const token = (await site.call({action:'create_token',name:'测试编辑',days:1},bearer)).data.token;
  const editor = (await site.call({action:'login',credential:token.token,clientId:'test-editor'})).data.bearer;
  for (const verb of ['status','test','save','reset']) {
    assert.equal((await action(verb, provider, '')).status,401);
    assert.equal((await action(verb, provider, editor)).status,403);
    assert.equal((await action(verb, provider, bearer,'https://lwy9107124035.github.io')).status,403);
  }
  site.env.CF_PAGES_BRANCH = 'main';
  assert.equal((await action('status')).status,403);
  assert.equal(requests.length,0);
});

test('testing is non-persistent and failures, unknown hosts, wrong models and stale revisions cannot replace an active key', async t => {
  const {site,requests,action} = await fixture(t);
  const input = {...provider,revision:0};
  const before = (await site.call(null)).data;
  assert.equal((await action('test',input)).status,200);
  assert.equal(requests[0].redirect,'manual');
  assert.equal(requests[0].url,'https://api.deepseek.com/chat/completions');
  assert.equal((await action('status')).data.revision,0);
  for (const extra of [{url:'https://example.invalid'}, {secret:'bad\ninput'}, {secret:''}, {model:'qwen-plus'}, {provider:'__proto__'}]) {
    assert.equal((await action('save',{...input,...extra})).status,400);
  }
  assert.equal(requests.length,1);
  const saved = await action('save',input);
  assert.equal(saved.data.revision,1);
  assert.equal((await action('save',input)).status,409);
  assert.equal((await action('reset',{revision:0})).status,409);
  globalThis.fetch = async () => new Response(fake('sensitive'),{status:401});
  const failed = await action('save',{...silicon,revision:1});
  assert.equal(failed.status,422);
  const status = (await action('status')).data;
  assert.equal(status.provider,'deepseek');
  const publicData = (await site.call(null)).data;
  assert.equal(publicData.revision,before.revision);
  const dbValues = site.sqlite.prepare('SELECT value FROM admin_state').all();
  assert.doesNotMatch(JSON.stringify([dbValues, publicData, status, failed.data, saved.data]),/synthetic-test-credential-/);
  assert.doesNotMatch(JSON.stringify(publicData),/private-ai|deepseek-flash/);
  assert.equal((await resolveService(site.env,'chat')).key,provider.secret);
  site.env.AI_SETTINGS_MASTER_KEY = btoa('2'.repeat(32));
  await assert.rejects(resolveService(site.env,'chat'));
});

test('separate encrypted keys survive provider switches, audio never uses the text provider, and reset restores site defaults', async t => {
  const {site,requests,action,chat} = await fixture(t);
  assert.equal((await action('save',{...silicon,revision:0})).status,200);
  assert.equal((await action('save',{...provider,revision:1})).status,200);
  assert.equal((await chat()).status,200);
  const text = requests.at(-1);
  assert.equal(text.url,'https://api.deepseek.com/chat/completions');
  assert.equal(text.headers.Authorization,'Bearer '+provider.secret);
  assert.equal(JSON.parse(text.body).model,provider.model);
  assert.deepEqual(JSON.parse(text.body).thinking,{type:'disabled'});
  const form = new FormData();
  form.set('file',new Blob(['voice'],{type:'audio/wav'}),'probe.wav');
  form.set('model','Qwen/Qwen3-ASR-1.7B');
  const audio = await onAudio(new Request(origin+'/api/ai/audio/transcriptions',
    {method:'POST',headers:{Origin:origin},body:form}),{env:site.env});
  assert.equal(audio.status,200);
  assert.equal(requests.at(-1).url,'https://api.siliconflow.cn/v1/audio/transcriptions');
  assert.equal(requests.at(-1).headers.Authorization,'Bearer '+silicon.secret);
  assert.equal((await action('save',{revision:2,provider:'bailian',model:'qwen-plus',secret:fake('third')})).status,200);
  assert.equal((await chat()).status,200);
  assert.equal(new URL(requests.at(-1).url).host,'dashscope.aliyuncs.com');
  assert.equal(JSON.parse(requests.at(-1).body).enable_thinking,false);
  assert.equal((await action('save',{revision:3,provider:'deepseek',model:'deepseek-v4-pro'})).status,200);
  assert.equal(requests.at(-1).headers.Authorization,'Bearer '+provider.secret);
  assert.equal((await action('reset',{revision:4})).status,200);
  assert.equal((await resolveService(site.env,'chat')).key,fake('site'));
  assert.equal((await resolveService(site.env,'audio')).key,fake('site'));
  assert.ok((await action('status')).data.services.every(item=>item.source!=='saved'));
});

test('only one concurrent change can commit against the same revision', async t => {
  const {action} = await fixture(t);
  const replies = await Promise.all([provider,silicon].map(item=>action('save',{revision:0,...item})));
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
  assert.equal((await action('status')).data.revision,1);
});
