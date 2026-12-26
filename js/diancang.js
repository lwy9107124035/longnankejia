/**
 * 文化典藏展示模块 — PDF图片 + 视频链接 + 跳转问答
 */
(function () {
  'use strict';

  var data = null;
  var currentChapter = null;
  var videoOpener = null;
  var detailRequest = 0, detailItemId = null;

  function $(sel) { return document.querySelector(sel); }
  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function imageSource(item) {
    var src = item.image || '', p = item.sheet || item.page;
    if (!src && p) src = 'assets/pdf-imgs/page-' + String(p).padStart(2, '0') + '.jpg';
    if (/^\/api\/media\//.test(src)) src = new URL(src, window.APP_CONFIG.app.canonicalUrl).href;
    return globalThis.HeritageContent.safeUrl(src, true) ? src : '';
  }

  function pageImg(item) {
    var src = imageSource(item);
    return src ? '<img class="dc-item-thumb' + (item.image && !item.imageCrop ? ' dc-item-photo' : '') + '" src="' + esc(src) + '" alt="' + esc(item.name) + '" loading="lazy">'
      : '<div class="dc-item-thumb dc-item-placeholder" aria-hidden="true">📖</div>';
  }

  function resolveItem(item, cards) {
    var value = Object.assign({}, item), source = item.science;
    if (!source) return value;
    var card = cards.find(function (c) { return c.id === source.id; });
    if (!card || typeof card.detail !== 'string' || !card.detail.trim()) return value;
    value.text = globalThis.HeritageContent.plainText(card.detail);
    value.desc = value.text.split('\n').find(function (line) { return line.length > 25; }) || value.text;
    var image = card.imageUrl || card.image;
    if (image) { value.image = image; value.imageCrop = false; }
    // A reused book-page URL must keep the exhibit it actually narrates.
    var borrowed = Object.keys(window.QR_VIDEOS || {}).some(function (sheet) {
      return window.QR_VIDEOS[sheet] === card.videoUrl && String(item.sheet) !== sheet;
    }) || window.DIANCANG.chapters.some(function (ch) {
      return ch.items.some(function (other) { return other.id !== item.id && other.videoUrl && other.videoUrl === card.videoUrl; });
    });
    if (card.videoUrl && !borrowed && globalThis.HeritageContent.safeUrl(card.videoUrl, false)) value.videoUrl = card.videoUrl;
    return value;
  }

  function refresh() {
    if (!data) return;
    var chapterId = currentChapter && currentChapter.id;
    var heritage = window.Heritage || (window.UI && window.UI.Heritage), cards = heritage ? heritage.list() : [];
    data = Object.assign({}, window.DIANCANG, { chapters: window.DIANCANG.chapters.map(function (ch) {
      return Object.assign({}, ch, { items: ch.items.map(function (item) { return resolveItem(item, cards); }) });
    }) });
    renderChapterTabs(); selectChapter(chapterId);
    var total = data.chapters.reduce(function (sum, ch) { return sum + ch.items.length; }, 0);
    var query = document.getElementById('dcQuery');
    if (query) { query.placeholder = '输入关键词，检索 ' + total + ' 件展品全文'; if (query.value.trim()) runFind(); }
    var mask = document.getElementById('dcDetailMask');
    if (detailItemId && mask && !mask.hidden) {
      var current = allItems().find(function (rec) { return rec.item.id === detailItemId; });
      if (current) renderItemDetail(current.item);
    }
  }

  function switchToChat(question) {
    // 切换到问答 Tab
    if (window.App && window.App.switchPanel) window.App.switchPanel('panelChat');
    // 触发问答
    if (window.App && window.App.ask) {
      setTimeout(function () { window.App.ask(question); }, 200);
    }
  }

  function renderChapterTabs() {
    var el = document.getElementById('dcTabs');
    if (!el || !data) return;
    el.innerHTML = data.chapters.map(function (ch) {
      return '<button class="dc-tab" data-id="' + ch.id + '" type="button">' +
        '<span class="dc-tab-num">' + ch.num + '</span>' +
        '<span class="dc-tab-title">' + esc(ch.title) + '</span>' +
        '<span class="dc-tab-count">' + ch.items.length + '件</span>' +
        '</button>';
    }).join('');
    el.querySelectorAll('.dc-tab').forEach(function (btn) {
      btn.addEventListener('click', function () { selectChapter(btn.getAttribute('data-id')); });
    });
  }

  function selectChapter(id) {
    currentChapter = data.chapters.find(function (c) { return c.id === id; }) || data.chapters[0];
    document.querySelectorAll('.dc-tab').forEach(function (t) {
      t.classList.toggle('active', t.getAttribute('data-id') === currentChapter.id);
    });
    renderChapterContent();
  }

  function renderChapterContent() {
    var el = document.getElementById('dcContent');
    if (!el || !currentChapter) return;
    var ch = currentChapter;
    el.innerHTML =
      '<div class="dc-chapter-header">' +
      '  <div class="dc-chapter-num">' + ch.num + '</div>' +
      '  <div class="dc-chapter-info">' +
      '    <div class="dc-chapter-name">' + esc(ch.title) + '</div>' +
      '    <div class="dc-chapter-intro">' + esc(ch.intro) + '</div>' +
      '  </div>' +
      '</div>' +
      '<div class="dc-items-grid' + (ch.id === 'ch6' ? ' dc-products' : '') + '" id="dcItemsGrid"></div>';

    var grid = document.getElementById('dcItemsGrid');
    grid.innerHTML = ch.items.map(function (item, i) {
      return '<button class="dc-item-card" data-idx="' + i + '" type="button">' +
        pageImg(item) +
        '<div class="dc-item-name">' + esc(item.name) + '</div>' +
        (item.ipa ? '<div class="dc-item-ipa">' + esc(item.ipa) + '</div>' : '') +
        '<div class="dc-item-preview">' + esc(item.desc.slice(0, 50)) + (item.desc.length > 50 ? '…' : '') + '</div>' +
        '<div class="dc-item-more">查看详情 →</div>' +
        '</button>';
    }).join('');
    if (!ch.items.length) grid.innerHTML = '<p class="dc-empty">本章节暂无展品。</p>';

    grid.querySelectorAll('.dc-item-card').forEach(function (card) {
      card.addEventListener('click', function () {
        var idx = parseInt(card.getAttribute('data-idx'), 10);
        showItemDetail(ch.items[idx]);
      });
    });
  }

  function renderItemDetail(item, notice) {
    var mask = document.getElementById('dcDetailMask');
    var body = document.getElementById('dcDetailBody');
    if (!mask || !body) return;

    var imgHtml = '';
    var src = imageSource(item);
    if (item.gallery) {
      imgHtml = '<div class="dc-gallery">' + [item].concat(item.gallery).map(function (photo) {
        var url = imageSource(photo);
        return url ? '<figure><img src="' + esc(url) + '" alt="' + esc(item.name + ' · ' + photo.label) + '">' +
          '<figcaption>' + esc(photo.label) + '</figcaption></figure>' : '';
      }).join('') + '</div>';
    } else if (src) {
      var caption = item.imageCaption || (item.science ? (item.imageCrop ? '《文化典藏》配图' : '科普配图 · ' + item.science.name) : '《文化典藏》第 ' + item.page + ' 页');
      imgHtml = '<img class="dc-detail-img' + (item.imageCrop ? ' dc-detail-photo' : '') + '" src="' + esc(src) + '" alt="' + esc(item.name) + '">' +
        '<div class="dc-detail-cite">' + esc(caption) + '</div>';
    }

    var videoHtml = '';
    if (item.videoUrl) {
      videoHtml =
        '<div class="dc-detail-video">' +
        '  <div class="dc-detail-video-icon">🎬</div>' +
        '  <div class="dc-detail-video-title">' + esc(item.name) + ' — 客家话语音讲解</div>' +
        '  <div class="dc-detail-video-desc">这件展品的客家话原声讲解，直接播放</div>' +
        '  <button class="dc-video-play-btn" id="dcPlayBtn" type="button">▶ 播放讲解视频</button>' +
        '</div>';
    }

    var fullText = item.text || item.desc;
    body.innerHTML =
      '<div class="dc-detail-name">' + esc(item.name) + '</div>' +
      (item.ipa ? '<div class="dc-detail-ipa">' + esc(item.ipa) + '</div>' : '') +
      imgHtml +
      '<div class="dc-detail-desc">' + esc(fullText) + '</div>' +
      (notice ? '<p class="dc-source-notice" role="status">' + esc(notice) + '</p>' : '') +
      (item.science ? '<button type="button" class="dc-source-link" id="dcScienceBtn">资料来源 · 科普「' + esc(item.science.name) + '」 →</button>' : '') +
      videoHtml +
      '<button class="dc-detail-ask" id="dcAskBtn" type="button">问问阿蓝关于「' + esc(item.name) + '」的更多知识</button>';
    mask.hidden = false;
    detailItemId = item.id;
    var sourceBtn = document.getElementById('dcScienceBtn');
    if (sourceBtn) sourceBtn.addEventListener('click', function () {
      closeDetail(); window.Router.go('science', { item: item.science.id });
    });

    var playBtn = document.getElementById('dcPlayBtn');
    if (playBtn && item.videoUrl) {
      playBtn.addEventListener('click', function () {
        showVideoPlayer(item);
      });
    }

    var askBtn = document.getElementById('dcAskBtn');
    if (askBtn) {
      askBtn.addEventListener('click', function () {
        closeDetail();
        switchToChat(item.name + '是什么？');
      });
    }
  }

  function closeDetail() {
    detailRequest++; detailItemId = null;
    document.getElementById('dcDetailMask').hidden = true;
  }

  async function showItemDetail(item) {
    var request = ++detailRequest;
    renderItemDetail(item);
    if (!item.science || !window.Store) return;
    try {
      if (!window.Store.getSyncStatus().cloudLoaded) await window.Store.syncWithCloud();
      await window.Store.loadRecord(item.science.field, item.science.id, { fresh: true });
      if (request !== detailRequest || document.getElementById('dcDetailMask').hidden) return;
      var latest = allItems().find(function (rec) { return rec.item.id === item.id; });
      if (latest) renderItemDetail(latest.item);
    } catch (error) {
      if (request === detailRequest && !document.getElementById('dcDetailMask').hidden) renderItemDetail(item, '暂时无法读取科普更新，正在展示已收录的内容。');
    }
  }

  function showVideoPlayer(item) {
    if (!globalThis.HeritageContent.safeUrl(item.videoUrl, false)) return;
    var mask = document.getElementById('videoMask');
    var title = document.getElementById('videoTitle');
    var frame = document.getElementById('videoFrame');
    var desc = document.getElementById('videoDesc');
    if (!mask) return;

    videoOpener = document.activeElement;
    title.textContent = item.name + ' — 视频讲解';
    desc.textContent = item.page ? '《文化典藏》展品原声讲解 · 第 ' + item.page + ' 页' : (item.science ? '科普 · ' + item.science.name : '');
    window.MediaPlayer.mount(frame, item.videoUrl, item.name);
    mask.hidden = false;
    document.getElementById('videoClose').focus();
  }

  function closeVideoPlayer() {
    document.getElementById('videoMask').hidden = true;
    window.MediaPlayer.clear(document.getElementById('videoFrame'));
    if (videoOpener && videoOpener.isConnected) videoOpener.focus();
    videoOpener = null;
  }

  function showPreface() {
    var mask = document.getElementById('dcDetailMask');
    var body = document.getElementById('dcDetailBody');
    if (!mask || !body || !data) return;
    body.innerHTML =
      '<div class="dc-detail-name">前言</div>' +
      '<img class="dc-detail-img" src="assets/pdf-imgs/page-02.jpg" alt="前言">' +
      '<div class="dc-detail-desc"><p>' + esc((data.meta && data.meta.preface) || '') + '</p></div>' +
      '<div class="dc-detail-meta">' + esc((data.meta && data.meta.compiler) || '') + ' · ' + esc((data.meta && data.meta.date) || '') + '</div>';
    mask.hidden = false;
  }

  function showEpilogue() {
    var mask = document.getElementById('dcDetailMask');
    var body = document.getElementById('dcDetailBody');
    if (!mask || !body || !data) return;
    body.innerHTML =
      '<div class="dc-detail-name">后记</div>' +
      '<img class="dc-detail-img" src="assets/pdf-imgs/page-67.jpg" alt="后记">' +
      '<div class="dc-detail-desc"><p>' + esc(data.epilogue || '') + '</p></div>';
    mask.hidden = false;
  }

  /* ---------- 全文检索：输入字词 → 定位到正文里讲它的展品 ---------- */

  function norm(s) {
    return String(s == null ? '' : s).replace(/[\s，。、；：！？（）()《》「」“”‘’·、]/g, '');
  }

  /** 按句末标点切句；不用 lookbehind，旧内核更稳。 */
  function splitSentences(text) {
    var out = [], buf = '', s = String(text || '');
    for (var i = 0; i < s.length; i++) {
      buf += s[i];
      if ('。！？；\n'.indexOf(s[i]) !== -1) { out.push(buf.trim()); buf = ''; }
    }
    if (buf.trim()) out.push(buf.trim());
    return out.filter(function (x) { return x.length > 1; });
  }

  function allItems() {
    var out = [];
    if (!data) return out;
    data.chapters.forEach(function (ch) {
      (ch.items || []).forEach(function (it) { out.push({ item: it, chapter: ch.title }); });
    });
    return out;
  }

  /**
   * 打分：展品名字面出现最高，其次正文出现该词，最后退到两字以上子串的部分重合。
   * 每条命中都带回"到底是哪句话说了它"，观众要的从来不是列表而是那一句。
   */
  function searchExhibits(query) {
    var q = norm(query);
    if (!q) return [];
    return allItems().map(function (rec) {
      var it = rec.item;
      var name = norm(it.name), chapter = norm(rec.chapter), aliases = (it.aliases || []).map(norm);
      var body = norm(it.text || '') + norm(it.desc || '') + norm(it.ipa || '');
      var score = 0;
      if (name === q || aliases.indexOf(q) >= 0) score += 100;
      else if (name.indexOf(q) !== -1) score += 60;
      else if (q.indexOf(name) !== -1 && name.length >= 2) score += 45;
      if (chapter.indexOf(q) !== -1) score += 12;
      if (body.indexOf(q) !== -1) score += 30;

      var frag = 0;
      for (var len = Math.min(q.length, 6); len >= 2 && !frag; len--) {
        for (var s = 0; s + len <= q.length; s++) {
          if (body.indexOf(q.slice(s, s + len)) !== -1) { frag = len; break; }
        }
      }
      if (!score && frag) score += frag * 3;

      var sentence = '';
      var list = splitSentences(it.text || '').concat(splitSentences(it.desc || ''));
      for (var k = 0; k < list.length; k++) {
        if (norm(list[k]).indexOf(q) !== -1) {
          sentence = list[k];
          score += Math.max(0, 8 - Math.round(list[k].length / 24));
          break;
        }
      }
      if (!sentence && frag) {
        for (var k2 = 0; k2 < list.length; k2++) {
          if (norm(list[k2]).indexOf(q.slice(0, frag)) !== -1) { sentence = list[k2]; break; }
        }
      }
      return { item: it, chapter: rec.chapter, score: score, sentence: sentence };
    }).filter(function (h) { return h.score > 0; })
      .sort(function (a, b) { return b.score - a.score; });
  }

  function markTerm(sentence, query) {
    var q = String(query || '').trim();
    if (!q) return esc(sentence);
    var at = sentence.indexOf(q);
    if (at === -1) return esc(sentence);
    return esc(sentence.slice(0, at)) + '<mark>' + esc(sentence.substr(at, q.length))
      + '</mark>' + esc(sentence.slice(at + q.length));
  }

  function runFind() {
    var input = document.getElementById('dcQuery');
    var hint = document.getElementById('dcFindHint');
    var listEl = document.getElementById('dcFindList');
    if (!input || !hint || !listEl) return;
    var q = String(input.value || '').trim();
    if (!norm(q)) {
      hint.textContent = '';
      listEl.innerHTML = '';
      return;
    }
    var hits = searchExhibits(q);
    if (!hits.length) {
      hint.textContent = allItems().length + ' 件展品的正文里没有「' + q + '」。换个说法，或者只打两个字试试。';
      listEl.innerHTML = '';
      return;
    }
    var audio = hits.filter(function (h) { return h.item.videoUrl; }).length;
    hint.innerHTML = '命中 <strong>' + hits.length + '</strong> 件展品'
      + (audio ? '，其中 ' + audio + ' 件有客家话原声' : '') + '，点一条直接翻到那一页。';
    listEl.innerHTML = hits.slice(0, 12).map(function (h, i) {
      return '<li><button class="dc-find-item" type="button" data-i="' + i + '">'
        + '<span class="dc-find-name">' + esc(h.item.name) + (h.item.videoUrl ? ' 🔊' : '') + '</span>'
        + '<span class="dc-find-sub">' + esc(h.chapter) + (h.item.page ? ' · 第 ' + esc(h.item.page) + ' 页' : '') + '</span>'
        + '<span class="dc-find-sent">' + (h.sentence ? markTerm(h.sentence, q) : esc(h.item.desc || '')) + '</span>'
        + '</button></li>';
    }).join('');
    listEl.querySelectorAll('.dc-find-item').forEach(function (btn) {
      btn.addEventListener('click', function () {
        showItemDetail(hits[parseInt(btn.getAttribute('data-i'), 10)].item);
      });
    });
  }

  function bindFind() {
    var btn = document.getElementById('dcFindBtn');
    var input = document.getElementById('dcQuery');
    if (btn) btn.addEventListener('click', runFind);
    if (input) input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') runFind();
    });
  }

  function init() {
    try {
      data = window.DIANCANG;
      if (!data || !data.chapters) { console.warn('[Diancang] data not loaded'); return; }

      var prefaceBtn = document.getElementById('dcPrefaceBtn');
      var epilogueBtn = document.getElementById('dcEpilogueBtn');
      if (prefaceBtn) prefaceBtn.addEventListener('click', showPreface);
      if (epilogueBtn) epilogueBtn.addEventListener('click', showEpilogue);

      var closeBtn = document.getElementById('dcDetailClose');
      var mask = document.getElementById('dcDetailMask');
      if (closeBtn) closeBtn.addEventListener('click', closeDetail);
      if (mask) mask.addEventListener('click', function (e) { if (e.target === mask) closeDetail(); });

      var videoClose = document.getElementById('videoClose');
      var videoMask = document.getElementById('videoMask');
      if (videoClose) videoClose.addEventListener('click', closeVideoPlayer);
      if (videoMask) videoMask.addEventListener('click', function (e) { if (e.target === videoMask) closeVideoPlayer(); });
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && videoMask && !videoMask.hidden) { e.preventDefault(); closeVideoPlayer(); }
      });

      bindFind();
      refresh();
      var total = data.chapters.reduce(function(s,c){return s+c.items.length;},0);
      var queryInput = document.getElementById('dcQuery');
      if (queryInput) queryInput.placeholder = '输入关键词，检索 ' + total + ' 件展品全文';
      var withVideo = data.chapters.reduce(function(s,c){return s + c.items.filter(function(i){return i.videoUrl;}).length;},0);
      console.log('[Diancang] initialized:', data.chapters.length, 'chapters,', total, 'items,', withVideo, 'with video');
    } catch (e) {
      console.error('[Diancang] init error:', e);
    }
  }

  /**
   * 找出该挂哪件展品的客家话讲解。宁可不挂也不硬凑：
   * 仅在高度相关时推荐：
   *  1. 问题或回答明确点名展品全名或专有别名；
   *  2. 若问题属于概念对比类（如区别、异同、不同），且未主动询问方言/视频/录音，则不挂视频；
   *  3. 单字展品名（如'衫'）不参与纯单字模糊匹配，必须命中完整别名；
   *  4. 自我介绍、兜底答复或顺带提到门类通用词不挂视频。
   */
  function findRelatedVideos() {
    var args = Array.prototype.slice.call(arguments);
    var q = String(args[0] || '').trim();
    var rest = args.slice(1).join(' ');
    var hits = [];
    if (!data || (!q && !rest)) return hits;
    if (window.AnswerEngine && window.AnswerEngine.isIdentity && window.AnswerEngine.isIdentity(q)) return hits;

    // 对比类问题，用户意在比较概念，若未提及方言/发音/视频/原声则不推荐视频
    var isComparative = /对比|区别|异同|不同|相似|相同|共同/.test(q);
    var hasDialectIntent = /方言|客家话|客家语|原声|语音|视频|录音|听听|发音|怎么读|怎么说/.test(q);
    if (isComparative && !hasDialectIntent) {
      return hits;
    }

    var triggers = window.VIDEO_TRIGGERS || {};
    data.chapters.forEach(function (ch) {
      (ch.items || []).forEach(function (it) {
        if (!it.videoUrl) return;
        var alias = (triggers[it.name] || []).concat(it.aliases || [], [it.name]);
        // 单字名不参与单字全词检索，必须命中2字及以上别名
        var inQ = false;
        if (q) {
          if (it.name.length >= 2 && q.indexOf(it.name) !== -1) inQ = true;
          else {
            inQ = alias.some(function (w) { return w.length >= 2 && q.indexOf(w) !== -1; });
          }
        }
        // Short aliases are intentional in a question, often incidental in a reply.
        var namedInA = it.name.length >= 2 && rest.indexOf(it.name) !== -1;
        if (inQ || namedInA) hits.push(it);
      });
    });
    return hits;
  }

  window.Diancang = {
    init: init,
    refresh: refresh,
    switchToChat: switchToChat,
    findRelatedVideos: findRelatedVideos,
    search: searchExhibits,
    openItem: function (id) {
      if (data && data.chapters.some(function (chapter) { return chapter.id === id; })) {
        selectChapter(id);
        return true;
      }
      var matches = allItems().filter(function (record) { return record.item.id === id || record.item.name === id || (record.item.aliases || []).indexOf(id) >= 0; });
      if (matches.length !== 1) return false;
      showItemDetail(matches[0].item); return true;
    },
    searchFrom: runFind,
    playVideo: showVideoPlayer,
    /** 所有带客家话讲解视频的展品，方言语音库用 */
    videoExhibits: function () {
      var out = [];
      if (!data) return out;
      data.chapters.forEach(function (ch) {
        (ch.items || []).forEach(function (it) {
          if (it.videoUrl) out.push({ item: it, chapter: ch.title });
        });
      });
      return out;
    }
  };
})();
