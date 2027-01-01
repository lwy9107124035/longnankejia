/**
 * 应用入口：装配聊天流程
 */
(function () {
  'use strict';
  document.addEventListener('error', function (event) { if (event.target.tagName === 'IMG') event.target.hidden = true; }, true);

  var input, sendBtn;
  var busy = false;

  function setBusy(on) {
    busy = on;
    if (sendBtn) sendBtn.disabled = on;
    if (input) input.disabled = on;
  }

  /** 答案里点到哪件展品有客家话原声，就把那件的视频挂在气泡下面。
   *  兜底答复（没查到、只给话题清单）一律不挂：那种答案里出现的词是"蓝染的布要用
   *  竹编的染架"这类套话，按它挂视频等于硬塞。 */
  function attachVideos(bubble, question, answer, result) {
    if (!window.Diancang || !window.Diancang.findRelatedVideos) return;
    if (result && (result.fallback || result.topics || result.route === 'conversation' || result.route === 'clarify')) return;
    var items = window.Diancang.findRelatedVideos(question, answer).slice(0, 2);
    if (!items.length) return;
    var wrap = document.createElement('div');
    wrap.className = 'msg-videos';
    items.forEach(function (it) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'msg-video-chip';
      b.textContent = '🎬 ' + it.name + ' · 客家话原声讲解';
      b.addEventListener('click', function () { window.Diancang.playVideo(it); });
      wrap.appendChild(b);
    });
    bubble.appendChild(wrap);
  }

  function ask(question) {
    question = String(question || '').trim();
    if (!question || busy) return;
    if (window.VoiceInput && window.VoiceInput.discardRetry) window.VoiceInput.discardRetry();

    // 清空输入、更新状态
    if (input) input.value = '';
    setBusy(true);

    // 用户气泡
    window.UI.Chat.addUser(question);

    // 阿蓝进入思考状态
    var bubble = window.UI.Chat.addBotShell();
    window.UI.Avatar.thinking(true);
    window.UI.Avatar.talking(false);
    window.UI.Voice.stop();

    var engine = window.AnswerEngine.getEngine();

    window.AnswerEngine.ask(question).then(function (result) {
      engine = window.AnswerEngine.getEngine();
      window.UI.Avatar.thinking(false);
      window.UI.Avatar.talking(true);

      return window.UI.Chat.typewrite(bubble, result.text, function onProgress(state) {
        if (state === 'done') {
          window.UI.Avatar.talking(false);
        }
      }).then(function () {
        window.UI.Avatar.talking(false);
        window.UI.Voice.speak(result.text);

        // 引擎状态展示
        var statusEl = document.getElementById('engineStatus');
        if (statusEl) {
          var label = engine.label || engine.name;
          if (result.route === 'conversation') {
            statusEl.textContent = '回答方式：日常交流';
          } else if (result.route === 'clarify') {
            statusEl.textContent = '回答方式：请补充问题';
          } else if (result.source === 'api') {
            statusEl.textContent = result.route === 'grounded' ? '回答方式：参考资料 · AI整理' : '回答方式：现有资料未覆盖';
          } else if (result.route === 'uncovered-detail') {
            statusEl.textContent = '回答方式：资料未记载该细节';
          } else if (result.route === 'unanswered') {
            statusEl.textContent = result.reason === 'service-auth' ? '资料检索 · 在线问答暂不可用' : '回答状态：本次未完成';
          } else if (result.matched) {
            statusEl.textContent = result.fallback ? '回答方式：馆内资料节选' : '回答方式：馆内资料';
          } else if (result.nearest) {
            statusEl.textContent = '当前引擎：本地知识库 · 最接近的馆内资料（'
              + result.nearest.join('、') + '）';
          } else if (result.fallback) {
            statusEl.textContent = '回答方式：现有资料未覆盖';
          } else {
            statusEl.textContent = '当前引擎：' + label;
          }
        }

        window.UI.Chat.addSources(bubble, result.sources, result.showExcerpts, result.openSources);
        attachVideos(bubble, question, result.text, result);
      });
    }).catch(function (err) {
      console.error(err);
      window.UI.Avatar.thinking(false);
      window.UI.Avatar.talking(false);
      // 整条链路都炸了也不能只丢一句道歉：本地兜底还在，就把最接近的馆内资料端出来
      var text = '';
      try {
        var eng = window.AnswerEngine.getEngine();
        var local = eng._fallback || eng;
        if (local.rank && local.nearest) text = local.nearest(local.rank(question), question).text;
      } catch (e) { console.error('[app] 本地兜底也失败了：', e); }
      bubble.textContent = text || '阿蓝刚才卡了一下。蓝染、竹编、织带、围屋、山歌、客家话，'
        + '随便挑一个问，阿蓝都在。';
    }).then(function () {
      setBusy(false);
      if (input) input.focus();
    });
  }

  function bind() {
    input = document.getElementById('chatInput');
    sendBtn = document.getElementById('sendBtn');

    sendBtn.addEventListener('click', function () {
      ask(input.value);
    });

    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        ask(input.value);
      }
    });

    // 快捷问题 chips
    document.getElementById('quickQuestions').addEventListener('click', function (e) {
      var chip = e.target.closest('.chip');
      if (!chip) return;
      ask(chip.getAttribute('data-q'));
    });
  }

  /** 切换主面板：Tab 点击、详情弹层「问问阿蓝」、典藏跳转共用这一条路径 */
  var sourceRequest = 0;
  function switchPanel(panelId) {
    if (panelId !== 'panelChat' && window.VoiceInput && window.VoiceInput.discardRetry) window.VoiceInput.discardRetry();
    sourceRequest++;
    var notice = document.getElementById('sourceStatus'); if (notice) notice.remove();
    if (window.UI && window.UI.DetailModal) window.UI.DetailModal.close();
    var collection = document.getElementById('dcDetailMask'); if (collection) collection.hidden = true;
    document.querySelectorAll('.main-tab').forEach(function (t) {
      t.classList.toggle('active', t.getAttribute('data-panel') === panelId);
    });
    document.querySelectorAll('.tab-panel').forEach(function (p) {
      p.classList.toggle('active', p.id === panelId);
    });
    var main = document.getElementById('main');
    if (main) main.scrollTop = 0;
    if (window.UI && window.UI.updateAllPillScrollers) {
      setTimeout(window.UI.updateAllPillScrollers, 50);
      setTimeout(window.UI.updateAllPillScrollers, 200);
    }
    // 3D 的引擎与贴图（约 13MB）不在首屏拉，第一次切到本视图才加载
    if (panelId === 'panel3d' && window.Showcase3D && window.Showcase3D.reveal) {
      window.Showcase3D.reveal();
      } else if (window.Showcase3D) {
        window.Showcase3D.stop();
    }
    // 直接调用（例如「问问阿蓝」）也要让地址栏跟上，hash 相同则不会触发事件
    var routeName = window.Router && window.Router.BY_PANEL[panelId];
    if (routeName && window.Router.current() !== routeName) {
      if (String(window.location.hash || '').indexOf('admin-') === -1) {
        window.location.hash = '#/' + routeName;
      }
    }
  }

  // 对外暴露（详情弹层「问问阿蓝」会调用）
  async function openSource(name, params) {
    var request = sourceRequest, panel = document.getElementById(window.Router.ROUTES[name]);
    var notice = document.createElement('p'); notice.id = 'sourceStatus'; notice.className = 'chat-search-empty'; notice.setAttribute('role', 'status'); notice.textContent = '正在打开资料…'; panel.prepend(notice);
    try {
      if (name === 'science') {
        if (!window.Store.useScienceArchive()) await window.Store.syncWithCloud();
        var archive = window.Store.useScienceArchive();
        if (!archive && !window.Store.getSyncStatus().cloudLoaded) throw new Error('云端资料暂时无法读取，请稍后重试。');
        if (request !== sourceRequest) return;
        var cards = window.Heritage.list(), card;
        if (params.item) {
          globalThis.HeritageContent.record({ id: params.item, name: '资料' }, 'kepu', 'source', false);
          card = cards.find(function (item) { return item.id === params.item; });
          if (!archive && window.Store.getCatalog().model) {
            var builtin = globalThis.HeritageContent.reserved.kepu.indexOf(params.item) !== -1;
            var current = await window.Store.loadRecord(builtin ? 'kepuEdited' : 'kepuCustom', params.item, { fresh: true });
            card = builtin ? card && Object.assign({}, card, current || {}) : current;
          }
        } else {
          if (!archive && window.Store.getCatalog().model) {
            for (var field of ['kepuCustom', 'kepuEdited']) {
              var page = await window.Store.loadContentPage(field, { query: params.title, full: true });
              if (page.cursor) throw new Error('有多条相近资料，请在科普列表中选择。');
            }
            cards = window.Heritage.list();
          }
          var matches = cards.filter(function (item) { return item.name === params.title; });
          if (matches.length === 1) card = matches[0];
        }
        if (request !== sourceRequest) return;
        if (!card) throw new Error('未找到对应资料，条目可能已删除或尚未公开。');
        await window.UI.DetailModal.open(card, { quote: params.quote });
      } else if (name === 'diancang') {
        if (!window.Diancang.openItem(params.item || params.title)) throw new Error('未找到对应典藏条目。');
      }
      notice.remove();
    } catch (error) { if (request === sourceRequest) notice.textContent = '无法打开这条出处：' + error.message; }
  }
  window.App = { ask: ask, switchPanel: switchPanel, openSource: openSource };

  document.addEventListener('DOMContentLoaded', function () {
    var help = document.getElementById('startupHelp');
    if (help && window.UI && window.Store && window.AnswerEngine && window.KNOWLEDGE_BASE && window.Router) help.hidden = true;
    if ('serviceWorker' in navigator && window.isSecureContext &&
        ['longnankejia.pages.dev', 'codex.longnankejia-dev.pages.dev'].includes(location.hostname)) {
      window.addEventListener('load', function () {
        navigator.serviceWorker.register('/js/offline/worker.js', { scope: '/' }).catch(function () {
          // Storage can be unavailable in an embedded browser. Online reading still works.
        });
      }, { once: true });
    }
    try { window.UI.init(); } catch (e) { console.error('UI.init error:', e); }
    bind();
    try { window.Admin.init(); } catch (e) { console.error('Admin.init error:', e); }
    try { window.Showcase3D.init(); } catch (e) { console.error('3D.init error:', e); }
    try { window.Diancang.init(); } catch (e) { console.error('Diancang.init error:', e); }
    try { window.Dialect.init(); } catch (e) { console.error('Dialect.init error:', e); }
    try { if (window.Hometown) window.Hometown.init(); } catch (e) { console.error('Hometown.init error:', e); }
    try { if (window.VoiceInput) window.VoiceInput.init(); } catch (e) { console.error('VoiceInput.init error:', e); }

    // 主内容 Tab 切换：走 Router，让每个视图都有可分享的地址
    var tabs = document.querySelectorAll('.main-tab');
    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () {
        var panelId = tab.getAttribute('data-panel');
        var name = window.Router && window.Router.BY_PANEL[panelId];
        if (name) window.Router.go(name);
        else switchPanel(panelId);
      });
    });

    if (window.Router) {
      window.addEventListener('hashchange', window.Router.apply);
      window.Router.apply();
    }

    // 首屏模块就绪后立即执行一次云同步，拉取最新知识库、科普卡片与方言自定义内容并即时渲染
    if (window.Store && window.Store.syncWithCloud) {
      window.Store.syncWithCloud(function () {
        if (window.Store && window.Store.triggerFrontEndRefresh) {
          window.Store.triggerFrontEndRefresh();
        }
      });
    }
  });
})();
