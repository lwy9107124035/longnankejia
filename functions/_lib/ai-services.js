import { readLimited } from './read-limited.js';

// Only the server selects an upstream. A stored credential belongs to exactly one provider.
export const services = new Map([
  ['siliconflow', {
    label: '硅基流动', url: 'https://api.siliconflow.cn/v1/chat/completions',
    models: ['Qwen/Qwen3-30B-A3B-Instruct-2507', 'Qwen/Qwen2.5-7B-Instruct', 'deepseek-ai/DeepSeek-V3.2']
  }],
  ['deepseek', {
    label: 'DeepSeek 官方', url: 'https://api.deepseek.com/chat/completions',
    models: ['deepseek-flash', 'deepseek-v4-pro']
  }],
  ['bailian', {
    label: '阿里云百炼（北京）', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    models: ['qwen-plus', 'qwen-flash']
  }]
]);
const rowKey = 'private-ai:codex:v1';
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytes = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const base64 = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer)));

function preview(env) {
  return env.CF_PAGES_BRANCH === 'codex' || (!env.CF_PAGES_BRANCH && !!env.AI_SETTINGS_MASTER_KEY);
}

async function master(env) {
  const key = bytes(env.AI_SETTINGS_MASTER_KEY);
  if (key.length !== 32) throw new Error('Invalid storage binding');
  return crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function params(iv) {
  return { name: 'AES-GCM', iv, additionalData: encoder.encode(rowKey) };
}

async function readConfig(env) {
  const row = await env.ADMIN_DB.prepare('SELECT value,revision FROM admin_state WHERE key=?').bind(rowKey).first();
  if (!row || row.value === 'null') return { revision: row?.revision || 0, keys: {} };
  const { iv, data } = JSON.parse(row.value);
  const clear = await crypto.subtle.decrypt(params(bytes(iv)), await master(env), bytes(data));
  const config = JSON.parse(decoder.decode(clear));
  if (!services.get(config.provider)?.models.includes(config.model)) throw new Error('Invalid provider settings');
  return { ...config, revision: row.revision };
}

async function writeConfig(env, revision, config) {
  let value = 'null';
  if (config) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt(params(iv), await master(env), encoder.encode(JSON.stringify(config)));
    value = JSON.stringify({ iv: base64(iv), data: base64(sealed) });
  }
  const statement = revision === 0
    ? env.ADMIN_DB.prepare('INSERT OR IGNORE INTO admin_state(key,value,revision) VALUES(?,?,1)').bind(rowKey, value)
    : env.ADMIN_DB.prepare('UPDATE admin_state SET value=?,revision=revision+1 WHERE key=? AND revision=?').bind(value, rowKey, revision);
  return (await statement.run()).meta.changes === 1;
}

function credential(env, config, provider) {
  return config.keys[provider] || (provider === 'siliconflow' ? env.SILICONFLOW_API_KEY : '');
}

export async function resolveService(env, endpoint) {
  const settings = preview(env) && env.ADMIN_DB ? await readConfig(env) : { keys: {} };
  const chat = endpoint === 'chat';
  const provider = chat && settings.provider || 'siliconflow';
  return {
    provider, model: chat ? settings.model : undefined,
    url: services.get(provider).url, key: credential(env, settings, provider)
  };
}

export function chatPayload(provider, parsed, model) {
  const payload = { ...parsed, model: model || parsed.model };
  if (provider === 'siliconflow' && model === 'Qwen/Qwen3-30B-A3B-Instruct-2507' &&
      parsed.messages[0].content.startsWith('你是资料一致性审核员')) payload.model = 'Qwen/Qwen2.5-7B-Instruct';
  const structured = /^(你是资料核对员|你是馆内讲解员|你是资料一致性审核员)/.test(payload.messages[0].content);
  if (provider === 'deepseek') payload.thinking = { type: 'disabled' };
  if (provider === 'bailian' || payload.model === 'deepseek-ai/DeepSeek-V3.2') payload.enable_thinking = false;
  if (structured && payload.model !== 'deepseek-ai/DeepSeek-V3.2') payload.response_format = { type: 'json_object' };
  return payload;
}

function describe(env, settings) {
  return {
    ok: true, revision: settings.revision, provider: settings.provider || '', model: settings.model || '',
    services: [...services].map(([id, service]) => ({
      id, label: service.label, models: service.models,
      source: settings.keys[id] ? 'saved' : credential(env, settings, id) ? 'binding' : 'missing'
    }))
  };
}

async function checkConnection(request, provider, model, key) {
  const payload = chatPayload(provider, {
    messages: [{ role: 'user', content: '只返回这个 JSON 对象，不附加其他内容：{"ok":true}' }],
    max_tokens: 64, temperature: 0
  }, model);
  try {
    const reply = await fetch(services.get(provider).url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      redirect: 'manual', signal: AbortSignal.any([request.signal, AbortSignal.timeout(20000)]),
      body: JSON.stringify(payload)
    });
    if (!reply.ok) {
      await reply.body?.cancel();
      if (reply.status === 401 || reply.status === 403) return '认证未通过，请检查所选服务商的密钥及模型权限。';
      if (reply.status === 429) return '请求受限，请稍后再试。';
      if (reply.status === 402) return '服务商拒绝扣费，请检查账户余额。';
      return '连接失败，请确认模型可用且已开通。';
    }
    const response = JSON.parse(decoder.decode(await readLimited(reply, 65536)));
    const content = response.choices?.[0]?.message?.content;
    try { if (JSON.parse(content).ok === true) return ''; } catch { /* provider reply is untrusted */ }
    return '模型未按约定返回测试结果，请换用其他模型。';
  } catch {
    return '连接超时或响应异常，请稍后重试。';
  }
}

// Called only after server-side session and super-admin checks in admin/sync.
// This row never enters the public content bundle, draft sync, audit trail or export.
export async function manageService(request, env, body, ApiError) {
  const site = new URL(request.url);
  const local = ['localhost', '127.0.0.1'].includes(site.hostname);
  if (!preview(env) || (!local && site.origin !== 'https://codex.longnankejia-dev.pages.dev') ||
      request.headers.get('Origin') !== site.origin) {
    throw new ApiError(403, 'AI_SITE_DENIED', '只能在本预览站管理服务连接。');
  }
  if (!env.AI_SETTINGS_MASTER_KEY) throw new ApiError(503, 'AI_NOT_READY', '服务端尚未配置密钥存储。');
  const settings = await readConfig(env);
  if (body.action === 'ai_service_status') return describe(env, settings);
  const stale = () => new ApiError(409, 'AI_STALE', '其他管理员已更新服务设置，请重新加载后再操作。');
  if (body.revision !== settings.revision) throw stale();
  if (body.action === 'ai_service_reset') {
    if (!env.SILICONFLOW_API_KEY) throw new ApiError(409, 'AI_NO_DEFAULT', '站点尚未设置默认连接。');
    if (!await writeConfig(env, settings.revision, null)) throw stale();
    return describe(env, { revision: settings.revision + 1, keys: {} });
  }
  const { provider, model, secret = '' } = body;
  if (!['ai_service_test', 'ai_service_save'].includes(body.action) ||
      Object.keys(body).some(k => !['action', 'revision', 'provider', 'model', 'secret'].includes(k)) ||
      !services.get(provider)?.models.includes(model) || typeof secret !== 'string' ||
      (secret && !/^[!-~]{12,512}$/.test(secret))) {
    throw new ApiError(400, 'AI_INVALID', '请检查服务商、模型或密钥格式。');
  }
  const key = secret || credential(env, settings, provider);
  if (!key) throw new ApiError(400, 'AI_NEEDS_KEY', '请填写该服务商的密钥。');
  const error = await checkConnection(request, provider, model, key);
  if (error) throw new ApiError(422, 'AI_CHECK_FAILED', error);
  if (body.action === 'ai_service_test') return { ok: true };
  const config = { provider, model, keys: { ...settings.keys } };
  if (secret) config.keys[provider] = secret;
  if (!await writeConfig(env, settings.revision, config)) throw stale();
  return describe(env, { ...config, revision: settings.revision + 1 });
}
