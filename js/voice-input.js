/**
 * 问答输入框的语音输入：按一下说话，再按一下把话变成文字填进输入框。
 *
 * 为什么不用浏览器自带的 webkitSpeechRecognition：Chrome 那套识别是把音频发到
 * 谷歌服务器再返回结果的，馆里（以及国内多数网络）根本连不上，点了只会转圈到超时。
 * 这里走国内可直连的 ASR 接口（硅基流动 Qwen3-ASR，繁忙时备用 SenseVoice），
 * 录音用 MediaRecorder，全程只依赖"能访问 api.siliconflow.cn"这一件事。
 *
 * 三条硬要求：
 *  1. 不静默失败——麦克风被拒、设备没有麦克风、服务没回应，都要在按钮下面写清楚原因；
 *  2. 转出来的字只是**填进输入框**，不自动发送，观众可以说错了能改；
 *  3. 服务不可用时文字输入照常可用，按钮置灰而不是消失（消失会让人以为坏了）。
 */
(function () {
  'use strict';

  var btn, hint, input;
  var rec = null, stream = null, chunks = [], state = 'idle', timer = null, seq = 0;
  var tick = null;
  var retryClip = null, expiryTimer = null, discardThrough = 0;

  function aiCfg() {
    if (window.Store && window.Store.getEffectiveAi) return window.Store.getEffectiveAi();
    return (window.APP_CONFIG && window.APP_CONFIG.ai) || {};
  }
  function cfg() {
    var a = aiCfg().asr || {};
    return {
      url: a.url || 'https://api.siliconflow.cn/v1/audio/transcriptions',
      proxyUrl: a.proxyUrl || '',
      model: a.model || 'FunAudioLLM/SenseVoiceSmall',
      language: a.language || 'zh',
      maxMs: a.maxMs || 20000,
      timeoutMs: a.timeoutMs || 90000
    };
  }
  function apiKey() { return (aiCfg().api || {}).apiKey || ''; }
  function apiAvailable() { return !!(apiKey() || cfg().proxyUrl); }

  /** 不可用的原因要说得具体，"不支持"三个字等于没说。 */
  function unavailable() {
    if (!(window.isSecureContext || location.protocol === 'https:' ||
          location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      return '当前不是 HTTPS 环境，浏览器不允许网页录音';
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
      return '这个浏览器没有录音接口，请用文字输入';
    }
    if (!apiAvailable()) return '这个地址没有配置语音识别服务';
    return '';
  }

  function setState(s, msg) {
    state = s;
    if (btn) {
      btn.classList.toggle('is-listening', s === 'listening');
      btn.classList.toggle('is-busy', s === 'transcribing');
      btn.setAttribute('aria-pressed', s === 'listening' ? 'true' : 'false');
      btn.disabled = (s === 'transcribing') || !!unavailable();
    }
    if (hint) hint.textContent = msg || '';
  }

  function stopStream() {
    if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
    stream = null;
    if (timer) { clearTimeout(timer); timer = null; }
  }

  function start() {
    if (state !== 'idle') return;
    discardRetry();
    var why = unavailable();
    if (why) { setState('idle', why); return; }
    var myTask = ++seq;
    setState('listening', '正在听……说完再点一下（最长 ' + Math.round(cfg().maxMs / 1000) + ' 秒）');
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (s) {
      if (myTask !== seq) { s.getTracks().forEach(function (t) { t.stop(); }); return; }
      stream = s;
      chunks = [];
      var mime = MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported('audio/webm')
        ? 'audio/webm' : '';
      rec = mime ? new MediaRecorder(s, { mimeType: mime }) : new MediaRecorder(s);
      rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
      rec.onstop = function () { upload(myTask); };
      rec.start();
      timer = setTimeout(function () { if (state === 'listening') stop(); }, cfg().maxMs);
    }, function (err) {
      if (myTask !== seq) return;
      stopStream();
      var name = (err && err.name) || '';
      setState('idle', name === 'NotAllowedError' ? '麦克风权限被拒绝，文字输入照常可用'
        : name === 'NotFoundError' ? '这台设备没有可用的麦克风'
        : '打不开麦克风（' + (name || '未知原因') + '），文字输入照常可用');
    });
  }

  function stop() {
    if (state !== 'listening') return;
    stopStream();
    if (rec && rec.state !== 'inactive') rec.stop();
    else finish('没录到声音，再试一次');
  }

  function toggle() { if (state === 'listening') stop(); else start(); }

  // 共享设备只在本页短暂保留失败的录音。离开问答、提交文字或开始新录音即丢弃。
  function discardRetry() {
    discardThrough = seq;
    clearTimeout(expiryTimer);
    if (retryClip && hint) hint.textContent = '';
    retryClip = null;
  }

  function offerRetry(myTask, blob) {
    if (!hint || myTask <= discardThrough || document.hidden) return;
    retryClip = blob;
    var retry = document.createElement('button');
    retry.type = 'button';
    retry.id = 'micRetry';
    retry.textContent = '重试这段录音';
    retry.addEventListener('click', function () {
      if (myTask !== seq || !retryClip || state !== 'idle') return;
      var clip = retryClip;
      discardRetry();
      upload(++seq, clip);
    });
    var clear = document.createElement('button');
    clear.type = 'button';
    clear.textContent = '清除录音';
    clear.addEventListener('click', discardRetry);
    hint.append(' 录音仅保留 30 秒。', retry, clear);
    expiryTimer = setTimeout(discardRetry, 30000);
  }

  function upload(myTask, savedClip) {
    if (myTask !== seq) return;                 // 已经取消/重开，旧音频不上去
    var blob = savedClip || new Blob(chunks, { type: chunks.length ? chunks[0].type : 'audio/webm' });
    chunks = [];
    if (!blob.size) { finish('没录到声音，再试一次'); return; }
    setState('transcribing', '在把话转成文字…');
    var form = new FormData();
    form.append('model', cfg().model);
    form.append('language', cfg().language);
    form.append('file', blob, 'voice.webm');
    var ctl = new AbortController();
    var secs = 0, timedOut = false;
    var to = setTimeout(function () { timedOut = true; ctl.abort(); }, cfg().timeoutMs);
    // 这个接口慢到几十秒，不报秒数的话观众只会以为页面卡住了。
    // myTask !== seq 时闭嘴：另起一段录音之后，旧请求不许再改提示语。
    tick = setInterval(function () {
      if (myTask !== seq || state !== 'transcribing' || !hint) {
        if (myTask !== seq) done();
        return;
      }
      secs += 1;
      hint.textContent = '在把话转成文字…已等 ' + secs + ' 秒（最长等 '
        + Math.round(cfg().timeoutMs / 1000) + ' 秒）';
    }, 1000);
    function done() {
      clearTimeout(to);
      if (tick) { clearInterval(tick); tick = null; }
    }
    var settings = cfg();
    var headers = {};
    var key = apiKey();
    if (key) headers.Authorization = 'Bearer ' + key;
    function send() {
      return fetch(key ? settings.url : settings.proxyUrl, {
        method: 'POST', headers: headers, body: form, signal: ctl.signal
      });
    }
    send().then(function (r) {
      // A server-backed deployment already retries once in its proxy.
      if (key && settings.model === 'Qwen/Qwen3-ASR-1.7B' && [429, 502, 503, 504].indexOf(r.status) >= 0
          && myTask === seq && !ctl.signal.aborted) {
        form.set('model', 'FunAudioLLM/SenseVoiceSmall');
        return send();
      }
      return r;
    }).then(function (r) {
      if (!r.ok) throw Object.assign(new Error('ASR request failed'), { status: r.status });
      return r.json();
    }).then(function (d) {
      done();
      if (myTask !== seq) return;
      var text = String((d && d.text) || '').replace(/[\u2028\u2029]/g, ' ').trim();
      if (!text || text === '🎼') { finish('没听清，再说一次？'); return; }
      if (input) {
        input.value = (input.value && !/[？?！!。]$/.test(input.value.trim())
          ? input.value.replace(/\s+$/, '') + '，' : input.value) + text;
        input.focus();
      }
      finish('');
    }).catch(function (err) {
      done();
      if (myTask !== seq) return;
      // 等太久、连不上、服务报错，观众下一步该做的不一样，不能都糊成一句"没回应"
      var busy = err && (err.status === 429 || err.status === 503);
      finish(timedOut ? '语音识别等了 ' + Math.round(cfg().timeoutMs / 1000)
          + ' 秒没回话，说短一点再试；文字输入照常可用'
        : err && err.status === 401
          ? '语音服务暂不可用，可输入文字或在科普页搜索。'
        : busy
          ? '语音识别服务繁忙，请稍后再试。已输入的文字会保留。'
        : (err && err.name) === 'TypeError'
          ? '连不上语音识别服务（网络不通或被拦），文字输入照常可用'
          : '语音识别服务报错，请稍后再试。文字输入照常可用。');
      if (busy) offerRetry(myTask, blob);
    });
  }

  function finish(msg) {
    setState('idle', msg);
  }

  function init() {
    btn = document.getElementById('micBtn');
    hint = document.getElementById('micHint');
    input = document.getElementById('chatInput');
    if (!btn || !input) return;
    btn.addEventListener('click', toggle);
    document.addEventListener('visibilitychange', function () { if (document.hidden) discardRetry(); });
    window.addEventListener('pagehide', discardRetry);
    var why = unavailable();
    setState('idle', why ? why + '，文字输入照常可用' : '');
  }

  window.VoiceInput = { init: init, toggle: toggle, stop: stop, start: start,
                        discardRetry: discardRetry,
                        state: function () { return state; }, unavailable: unavailable,
                        capturing: function () { return !!rec && rec.state === 'recording'; } };
})();
