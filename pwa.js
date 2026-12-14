/* 流氓手冊：小程序（PWA）功能
 *
 * 只要在 index.html 的 <head> 裡有一行 <script src="pwa.js"></script> 就會啟用：
 * - 註冊 service worker（離線、更新提示）
 * - 解鎖後（密碼門用 document.write 換掉整頁）自動重新掛上這些功能
 * - 音樂：播放時在背景整首存到裝置、預載目前這一幕和下一幕的音樂
 * - 鎖屏 / 通知列的播放控制（Media Session）
 * - 左下角的「離線」小按鈕：查看與下載全部音樂
 * - 接歌：指定的歌播完馬上接下一首（見 CHAINS）
 * - 防誤觸返回：不小心滑到「返回」時先關掉打開的面板，否則提示「再滑一次離開」
 *
 * 不碰密碼門的邏輯，也不讀取或保存密碼。
 */
(function () {
  'use strict';
  if (window.__lmPwa) return;
  window.__lmPwa = true;

  var AUDIO_CACHE = 'lm-audio-v1'; // 必須和 sw.js 一致
  var APP_TITLE = '流氓';
  var AUDIO_RE = /(?:\.\/)?(?:音樂|%E9%9F%B3%E6%A8%82)\/[^"'`<>\n\r]*?\.(?:mp3|m4a|wav|aac|ogg|flac)/gi;
  var BASE = new URL('./', document.currentScript ? document.currentScript.src : location.href).href;

  var reg = null;
  var updateReady = false;
  var manifestPromise = null;
  var inflight = new Map();
  var hooked = new WeakSet();
  var current = null;
  var lastPos = 0;

  // ---------------- 接歌設定（可自行增加） ----------------
  // 某一首播完時，馬上接著播另一首：沒有空檔、不淡出。只對列在這裡的歌有效，不是全部自動連播。
  // 開著「單曲循環」時照樣循環，不會接下一首。
  //   from.file   ：播完那首的檔名（正規表示式，比對 音樂/ 裡的檔名）
  //   from.title  ：或比對頁面上那首的曲名（播放按鈕或播放面板上的字）
  //   to.button   ：要接的那首，在頁面上的播放按鈕曲名（優先按同一幕裡的那顆，面板標題會跟著更新）
  //   to.file     ：按不到按鈕、或按了沒播出來時，直接播這個檔名的檔案
  // 要加新的接歌，照格式多加一行即可。
  // （打包工具 generator/make_site.py 會依劇本資料夾 網站.json 的「接歌」替換 CHAINS:BEGIN 到 CHAINS:END 之間）
  var CHAINS = /* CHAINS:BEGIN */[
    {
      from: { file: /開場電台/, title: /電台音訊/ },
      to: { button: /Me\s*And\s*The\s*Devil/i, file: /開場認罪/ }
    }
  ]/* CHAINS:END */;

  // ---------------- 小黑屋欄 ----------------
  // 每一幕「需要道具」右邊列出本幕的小黑屋配對（玩家－NPC），選了「我是…」之後，自己那間會亮起來。
  // 資料直接取自頁面裡的「小房間流程」區塊，不用重新加密。設成 false 就不顯示。
  // （打包工具會依 網站.json 的「小黑屋欄」替換 DROOM:BEGIN 到 DROOM:END 之間）
  var DROOM = /* DROOM:BEGIN */true/* DROOM:END */;

  // ---------------- 啟動 ----------------

  registerServiceWorker();
  patchDocumentClose();
  patchMediaPlay();
  whenReady(initDocument);

  function whenReady(fn) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', fn, { once: true });
    } else {
      setTimeout(fn, 0);
    }
  }

  // 密碼門解鎖時用 document.open/write/close 換掉整頁，
  // 這會清掉 window/document 上的事件，所以在 close 之後重新掛一次。
  function patchDocumentClose() {
    var proto = Document.prototype;
    var orig = proto.close;
    proto.close = function () {
      var r = orig.apply(this, arguments);
      if (this === document) {
        // 先套用色系，避免解鎖後閃一下亮色。
        injectStyles();
        applyTheme();
        whenReady(initDocument);
      }
      return r;
    };
  }

  function isUnlocked() {
    return !document.getElementById('gate');
  }

  function initDocument() {
    wantedCache = null;
    ensureHeadTags();
    injectStyles();
    window.addEventListener('hashchange', preloadAround);
    window.addEventListener('online', refreshPanel);
    window.addEventListener('offline', refreshPanel);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') checkForUpdate();
    });
    document.addEventListener('click', rememberClick, true);
    document.addEventListener('play', function (e) {
      var t = e.target;
      if (t instanceof HTMLMediaElement && !hooked.has(t)) { hookMedia(t); onPlay(t); }
    }, true);
    if (updateReady) showUpdateToast();
    if (!isUnlocked()) return;
    Array.prototype.forEach.call(document.querySelectorAll('audio, video'), hookMedia);
    injectOfflineButton();
    installBackGuard();
    if (DROOM) buildDarkRooms();
    applyTheme();
    injectThemeButton();
    setTimeout(injectThemeButton, 1500);
    initTopBarSync();
    injectTopButton();
    preloadAround();
    // 有些內容是腳本稍後才產生，晚一點再預載一次。
    setTimeout(preloadAround, 1500);
  }

  function ensureHeadTags() {
    var head = document.head || document.getElementsByTagName('head')[0];
    if (!head) return;
    function add(tag, attrs, selector) {
      if (head.querySelector(selector)) return;
      var el = document.createElement(tag);
      Object.keys(attrs).forEach(function (k) { el.setAttribute(k, attrs[k]); });
      head.appendChild(el);
    }
    add('link', { rel: 'manifest', href: BASE + 'manifest.webmanifest' }, 'link[rel="manifest"]');
    add('link', { rel: 'apple-touch-icon', href: BASE + 'icons/apple-touch-icon.png' }, 'link[rel="apple-touch-icon"]');
    add('meta', { name: 'apple-mobile-web-app-capable', content: 'yes' }, 'meta[name="apple-mobile-web-app-capable"]');
    add('meta', { name: 'mobile-web-app-capable', content: 'yes' }, 'meta[name="mobile-web-app-capable"]');
    add('meta', { name: 'apple-mobile-web-app-title', content: APP_TITLE }, 'meta[name="apple-mobile-web-app-title"]');
  }

  // ---------------- Service worker 與更新提示 ----------------

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    var sw = navigator.serviceWorker;
    sw.register(BASE + 'sw.js', { scope: BASE, updateViaCache: 'none' }).then(function (r) {
      reg = r;
      if (r.waiting && sw.controller) markUpdate();
      r.addEventListener('updatefound', function () {
        var nw = r.installing;
        if (!nw) return;
        nw.addEventListener('statechange', function () {
          if (nw.state === 'installed' && sw.controller) markUpdate();
        });
      });
    }).catch(function () {});

    sw.addEventListener('message', function (e) {
      if (e.data && e.data.type === 'update-available') markUpdate();
    });

    var reloading = false;
    var hadController = !!sw.controller;
    sw.addEventListener('controllerchange', function () {
      // 第一次安裝時不重新整理；只有使用者按了「更新」換新版本時才重新整理。
      if (!hadController) { hadController = true; return; }
      if (reloading) return;
      reloading = true;
      location.reload();
    });

    setInterval(checkForUpdate, 10 * 60 * 1000);
  }

  function checkForUpdate() {
    if (!navigator.onLine) return;
    if (reg) reg.update().catch(function () {});
    var c = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (c) c.postMessage({ type: 'check-update' });
  }

  function markUpdate() {
    updateReady = true;
    showUpdateToast();
  }

  function applyUpdate() {
    if (reg && reg.waiting) {
      reg.waiting.postMessage({ type: 'skip-waiting' });
      // controllerchange 會重新整理；保險起見幾秒後也重新整理。
      setTimeout(function () { location.reload(); }, 3000);
    } else {
      location.reload();
    }
  }

  function showUpdateToast() {
    if (!document.body || document.getElementById('lm-update')) return;
    var box = document.createElement('div');
    box.id = 'lm-update';
    box.setAttribute('role', 'status');
    box.innerHTML = '<span>手冊有新版本</span><button type="button" data-a="go">更新</button><button type="button" data-a="later" aria-label="稍後">稍後</button>';
    box.addEventListener('click', function (e) {
      var a = e.target && e.target.getAttribute('data-a');
      if (a === 'go') applyUpdate();
      if (a === 'later') box.remove();
    });
    document.body.appendChild(box);
  }

  // ---------------- 音樂快取 ----------------

  function normalize(u) {
    try {
      var url = new URL(u, document.baseURI || BASE);
      if (url.origin !== location.origin) return null;
      return url.origin + url.pathname;
    } catch (e) { return null; }
  }

  function isAudioUrl(u) {
    var n = u && normalize(u);
    return !!n && /\.(mp3|m4a|wav|aac|ogg|flac)$/i.test(n);
  }

  function loadManifest() {
    if (!manifestPromise) {
      manifestPromise = fetch(BASE + 'audio-manifest.json').then(function (r) {
        return r.ok ? r.json() : { files: [] };
      }).then(function (m) {
        var map = new Map();
        (m.files || []).forEach(function (f) {
          var n = normalize(BASE + f.path);
          if (n) map.set(n, f.bytes);
        });
        return map;
      }).catch(function () { return new Map(); });
    }
    return manifestPromise;
  }

  function scanText(text, out) {
    if (!text) return;
    var m;
    AUDIO_RE.lastIndex = 0;
    while ((m = AUDIO_RE.exec(text))) {
      var n = normalize(m[0]);
      if (n) out.add(n);
    }
  }

  // 找出某個區塊（或整份文件）用到的音樂網址。
  function collectAudio(root, includeScripts) {
    var out = new Set();
    if (!root) return out;
    var els = root.getElementsByTagName('*');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if ((el.tagName === 'AUDIO' || el.tagName === 'SOURCE') && el.src && isAudioUrl(el.src)) out.add(normalize(el.src));
      var attrs = el.attributes;
      for (var j = 0; j < attrs.length; j++) scanText(attrs[j].value, out);
    }
    if (includeScripts) {
      Array.prototype.forEach.call(document.scripts, function (s) { if (!s.src) scanText(s.textContent, out); });
    }
    return out;
  }

  function cacheOpen() {
    return ('caches' in window) ? caches.open(AUDIO_CACHE) : Promise.reject(new Error('no-cache-api'));
  }

  function isCached(url) {
    return cacheOpen().then(function (c) { return c.match(url); }).then(function (r) { return !!r; }).catch(function () { return false; });
  }

  // 整首下載存進裝置（同一首同時只下載一次）。
  function cacheAudio(url) {
    if (inflight.has(url)) return inflight.get(url);
    var p = cacheOpen().then(function (cache) {
      return cache.match(url).then(function (hit) {
        if (hit) return 'cached';
        return fetch(url, { cache: 'no-store' }).then(function (res) {
          if (!res.ok || res.status !== 200) throw new Error('HTTP ' + res.status);
          return cache.put(url, res).then(function () { return 'saved'; });
        });
      });
    });
    p = p.finally(function () { inflight.delete(url); });
    inflight.set(url, p);
    return p;
  }

  function warm(urls) {
    urls = Array.from(urls);
    var i = 0;
    function next() {
      if (i >= urls.length) return Promise.resolve();
      var u = urls[i++];
      return cacheAudio(u).catch(function () {}).then(next);
    }
    return next();
  }

  // 預載目前這一幕和下一幕的音樂（id 像 act10 → 也預載 act11）。
  function preloadAround() {
    if (!isUnlocked() || !navigator.onLine) return;
    var id = decodeURIComponent((location.hash || '').slice(1));
    var ids = [];
    if (id) {
      ids.push(id);
      var m = /^(.*?)(\d+)$/.exec(id);
      if (m) ids.push(m[1] + (parseInt(m[2], 10) + 1));
    } else {
      ids.push('act0', 'act1');
    }
    var urls = new Set();
    ids.forEach(function (x) {
      var el = document.getElementById(x);
      if (el) collectAudio(el, false).forEach(function (u) { urls.add(u); });
    });
    if (urls.size === 0) return;
    loadManifest().then(function (map) {
      var list = Array.from(urls).filter(function (u) { return map.size === 0 || map.has(u); });
      return warm(list);
    }).then(refreshPanel);
  }

  // ---------------- 接歌 ----------------

  var lastClick = null;       // 最近一次按的播放按鈕 { el, text, t }
  var trackInfo = new Map();  // 音樂網址 → { text, button }（從按鈕得知的曲名）
  var chaining = false;

  function textOf(el) {
    return (el && el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function rememberClick(e) {
    var b = e.target && e.target.closest ? e.target.closest('button, [role="button"], a') : null;
    if (!b || b.closest('#lm-panel, #lm-seek, #lm-update, #lm-theme-btn, #lm-top-btn')) return;
    var t = textOf(b);
    if (t && t.length < 120) lastClick = { el: b, text: t, t: Date.now() };
  }

  function fileName(src) {
    try { return decodeURIComponent(new URL(src, BASE).pathname.split('/').pop() || ''); } catch (e) { return ''; }
  }

  function noteTrackLabel(el, src) {
    var n = src && normalize(src);
    if (!n) return;
    if (lastClick && Date.now() - lastClick.t < 2000) {
      trackInfo.set(n, { text: lastClick.text, button: lastClick.el });
      lastClick = null;
    }
    // 會被接歌的那首開始播時，先把要接的歌存好，播完才能無縫接上（離線也行）。
    var rule = findChain(el, n);
    if (rule) chainTargetUrl(rule).then(function (u) { if (u) cacheAudio(u).catch(function () {}); });
  }

  function playerTitleText() {
    var panel = findPlayerPanel();
    if (!panel) return '';
    // 只取面板上不是按鈕的字（曲名），避免比對到「播放」「單曲循環」等按鈕。
    var out = '';
    var walk = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
    var node;
    while ((node = walk.nextNode())) {
      var p = node.parentElement;
      if (p && p.closest('button, [role="button"], input, #lm-seek')) continue;
      out += ' ' + node.nodeValue;
    }
    return out.replace(/\s+/g, ' ');
  }

  function findChain(el, n) {
    var name = fileName(n);
    var info = trackInfo.get(n);
    var panelText = null;
    for (var i = 0; i < CHAINS.length; i++) {
      var f = CHAINS[i].from || {};
      if (f.file && f.file.test(name)) return CHAINS[i];
      if (f.title) {
        if (info && f.title.test(info.text)) return CHAINS[i];
        if (el === current) {
          if (panelText === null) panelText = playerTitleText();
          if (f.title.test(panelText)) return CHAINS[i];
        }
      }
    }
    return null;
  }

  function loopIsOn(el) {
    if (el.loop) return true;
    var panel = findPlayerPanel();
    if (!panel) return false;
    var btns = panel.querySelectorAll('button, [role="button"]');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      if (textOf(b).indexOf('單曲循環') < 0) continue;
      if (b.getAttribute('aria-pressed') === 'true' || b.getAttribute('aria-checked') === 'true') return true;
      if (/(^|[\s_-])(on|active|is-active|selected|checked|enabled|looping)($|[\s_-])/i.test(b.className || '')) return true;
    }
    return false;
  }

  function sectionOf(el) {
    return el && el.closest ? el.closest('section[id], article[id], [id^="act"]') : null;
  }

  function findTargetButton(rule, fromInfo) {
    var re = rule.to && rule.to.button;
    if (!re) return null;
    var list = [];
    var p = findPlayerPanel();
    var cands = document.querySelectorAll('button, [role="button"], a');
    for (var i = 0; i < cands.length; i++) {
      var b = cands[i];
      if (b.closest('#lm-panel, #lm-seek, #lm-update')) continue;
      if (p && p.contains(b)) continue;
      var t = textOf(b);
      if (t.length < 120 && re.test(t)) list.push(b);
    }
    if (!list.length) return null;
    var want = sectionOf(fromInfo && fromInfo.button);
    if (!want) {
      var id = decodeURIComponent((location.hash || '').slice(1));
      want = id ? document.getElementById(id) : null;
    }
    if (want) for (var j = 0; j < list.length; j++) if (want.contains(list[j])) return list[j];
    return list[0];
  }

  function chainTargetUrl(rule) {
    var re = rule.to && rule.to.file;
    if (!re) return Promise.resolve(null);
    var label = rule.to.button;
    function pick(urls) {
      var hits = urls.filter(function (u) { return re.test(fileName(u)); });
      if (label) {
        var better = hits.filter(function (u) { return label.test(fileName(u)); });
        if (better.length) return better[0];
      }
      return hits[0] || null;
    }
    // 先找頁面裡實際用到的檔案，再找 audio-manifest 的清單。
    var inPage = pick(Array.from(collectAudio(document, true)));
    if (inPage) return Promise.resolve(inPage);
    return loadManifest().then(function (map) { return pick(Array.from(map.keys())); });
  }

  function onEndedChain(el) {
    var n = normalize(el.currentSrc || el.src);
    if (!n || chaining) return;
    var rule = findChain(el, n);
    if (!rule || loopIsOn(el)) return;
    var fromInfo = trackInfo.get(n);
    // 等頁面自己的「播完」處理先跑完；如果頁面自己又從頭播（循環），就不接。
    setTimeout(function () {
      if (!el.paused || loopIsOn(el)) return;
      chaining = true;
      var btn = findTargetButton(rule, fromInfo);
      if (btn) btn.click();
      setTimeout(function () {
        chaining = false;
        var playing = current && !current.paused && normalize(current.currentSrc || current.src) !== n;
        if (playing) return;
        // 按鈕沒播出來（找不到按鈕，或手機在背景擋下新的播放器）：用同一個播放器直接播。
        chainTargetUrl(rule).then(function (u) {
          if (!u || (current && !current.paused && normalize(current.currentSrc || current.src) !== n)) return;
          el.src = u;
          el.currentTime = 0;
          el.play().catch(function () {});
        });
      }, btn ? 600 : 0);
    }, 0);
  }

  // ---------------- 防誤觸返回（Android 側滑返回、瀏覽器返回鍵） ----------------
  // 在目前這頁上面多放一筆「保護用」的瀏覽紀錄。不小心返回時只會退回這筆：
  // 有打開的面板就先關掉；沒有的話提示「再滑一次離開」，2 秒內再返回一次才真的離開。
  // Chrome 會略過「沒有使用者操作就加上的紀錄」，所以保護紀錄是在使用者點畫面時才補上。

  var guardArmed = false;
  var exitTimer = 0;

  function installBackGuard() {
    if (window.__lmBackGuardDoc === document) return;
    window.__lmBackGuardDoc = document;
    // 重新整理後如果停在保護紀錄上，就不用再放一次。
    guardArmed = !!(history.state && history.state.lmGuard);
    ['pointerdown', 'touchstart', 'keydown'].forEach(function (t) {
      document.addEventListener(t, armBackGuard, { capture: true, passive: true });
    });
    window.addEventListener('popstate', onBackGuardPop);
    markHScroll();
    setTimeout(markHScroll, 1500);
    armBackGuard();
  }

  // 左右捲動的列（例如各幕的分頁列）滑到底時，不要把手勢傳給瀏覽器變成「上一頁」。
  function markHScroll() {
    if (!document.body) return;
    var all = document.body.getElementsByTagName('*');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.hasAttribute('data-lm-hscroll')) continue;
      var ox = getComputedStyle(el).overflowX;
      if (ox === 'auto' || ox === 'scroll') el.setAttribute('data-lm-hscroll', '');
    }
  }

  function armBackGuard() {
    if (guardArmed || !isUnlocked()) return;
    try {
      var st = history.state && typeof history.state === 'object' ? history.state : {};
      var base = {};
      for (var k in st) if (Object.prototype.hasOwnProperty.call(st, k)) base[k] = st[k];
      base.lmBase = 1;
      history.replaceState(base, '', location.href);
      history.pushState({ lmGuard: 1 }, '', location.href);
      guardArmed = true;
    } catch (e) {}
  }

  function onBackGuardPop(e) {
    var st = e.state;
    if (!st || !st.lmBase) return; // 例如在各幕之間來回（#act…），照常處理
    guardArmed = false;
    if (closeTopOverlay()) {
      armBackGuard();
      return;
    }
    showBackToast('再滑一次離開');
    clearTimeout(exitTimer);
    // 2 秒沒有再返回，就把保護紀錄放回去（之後點一下畫面也會放回去）。
    exitTimer = setTimeout(function () { if (!guardArmed) armBackGuard(); }, 2000);
  }

  function isShown(el) {
    if (!el || el.hidden || !el.isConnected) return false;
    var cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  var CLOSE_TEXT = /^(✕|✖|×|x|X|⨯|關閉|关闭|返回|收合|close|done|完成)$/i;

  function findCloseButton(box) {
    var btns = box.querySelectorAll('button, [role="button"], a, .close, [class*="close"]');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      var t = (b.textContent || '').replace(/\s+/g, '');
      var label = (b.getAttribute('aria-label') || b.getAttribute('title') || '');
      if (CLOSE_TEXT.test(t) || /關閉|关闭|close/i.test(label) || /(^|[\s_-])close([\s_-]|$)/i.test(b.className || '')) return b;
    }
    return null;
  }

  // 找畫面上最上層、打開著的彈出視窗或面板，關掉它。關掉了就回傳 true。
  function closeTopOverlay() {
    var mine = document.getElementById('lm-panel');
    if (mine) { mine.remove(); return true; }
    var player = findPlayerPanel();
    var vw = window.innerWidth || document.documentElement.clientWidth;
    var vh = window.innerHeight || document.documentElement.clientHeight;
    var cands = [];
    Array.prototype.forEach.call(document.querySelectorAll('dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]'), function (el) {
      if (isShown(el)) cands.push({ el: el, z: 1e9 });
    });
    var all = document.body ? document.body.getElementsByTagName('*') : [];
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.id && el.id.indexOf('lm-') === 0) continue;
      var cs = getComputedStyle(el);
      if (cs.position !== 'fixed') continue;
      if (player && (el === player || el.contains(player) || player.contains(el))) continue;
      if (!isShown(el)) continue;
      var r = el.getBoundingClientRect();
      // 只看蓋住大半個畫面的（彈出視窗、側邊面板），不碰頂部列、播放面板這種長條。
      if (r.width * r.height < vw * vh * 0.35 || r.height < vh * 0.4) continue;
      cands.push({ el: el, z: parseInt(cs.zIndex, 10) || 0 });
    }
    cands.sort(function (a, b) { return b.z - a.z; });
    for (var j = 0; j < cands.length; j++) {
      var box = cands[j].el;
      var btn = findCloseButton(box);
      if (btn) { btn.click(); return true; }
      if (box.tagName === 'DIALOG' && typeof box.close === 'function') { box.close(); return true; }
      // 沒有關閉鈕：試試 Esc。
      var ev = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
      box.dispatchEvent(new KeyboardEvent('keydown', ev));
      document.dispatchEvent(new KeyboardEvent('keydown', ev));
      if (!isShown(box)) return true;
    }
    return false;
  }

  function showBackToast(text) {
    if (!document.body) return;
    var t = document.getElementById('lm-toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'lm-toast';
      t.setAttribute('role', 'status');
      document.body.appendChild(t);
    }
    t.textContent = text;
    t.classList.add('lm-on');
    clearTimeout(t.__h);
    t.__h = setTimeout(function () { t.classList.remove('lm-on'); }, 2000);
  }

  // ---------------- 播放：背景播放、鎖屏控制 ----------------

  function patchMediaPlay() {
    var proto = HTMLMediaElement.prototype;
    var orig = proto.play;
    proto.play = function () {
      hookMedia(this);
      return orig.apply(this, arguments);
    };
  }

  function hookMedia(el) {
    if (!el || !(el instanceof HTMLMediaElement) || hooked.has(el)) return;
    hooked.add(el);
    el.addEventListener('play', function () { onPlay(el); });
    el.addEventListener('pause', function () { if (el === current) setState('paused'); });
    el.addEventListener('ended', function () {
      if (el === current) setState('none');
      onEndedChain(el);
    });
    el.addEventListener('timeupdate', function () {
      if (el !== current) {
        // 音效播完後，進度條和鎖屏回到還在播的音樂。
        if (el.paused || !isMusic(el) || (current && !current.paused && isMusic(current))) return;
        current = el;
        setMetadata(el, el.currentSrc || el.src);
        setState('playing');
      }
      updateSeekBar();
      var now = Date.now();
      if (now - lastPos > 4000) { lastPos = now; updatePosition(el); }
    });
    el.addEventListener('loadedmetadata', function () { if (el === current) { updatePosition(el); updateSeekBar(); } });
    el.addEventListener('durationchange', function () { if (el === current) updateSeekBar(); });
    el.addEventListener('seeked', function () { if (el === current) updateSeekBar(); });
    el.addEventListener('emptied', function () { if (el === current) updateSeekBar(); });
  }

  // 音樂（音樂/ 資料夾裡的，或長度超過 30 秒的）才接管進度條和鎖屏，短音效不搶。
  function isMusic(el) {
    var src = el.currentSrc || el.src || '';
    var n = normalize(src);
    if (n && n.indexOf(BASE + '%E9%9F%B3%E6%A8%82/') === 0) return true;
    return isFinite(el.duration) && el.duration > 30;
  }

  function onPlay(el) {
    if (!(el instanceof HTMLMediaElement)) return;
    if (current && current !== el && !current.paused && !isMusic(el)) return;
    current = el;
    showSeekBar();
    var src = el.currentSrc || el.src;
    noteTrackLabel(el, src);
    if (src && isAudioUrl(src)) {
      var n = normalize(src);
      isCached(n).then(function (hit) { if (!hit && navigator.onLine) cacheAudio(n).then(refreshPanel, function () {}); });
    }
    setMetadata(el, src);
    setState('playing');
    updatePosition(el);
  }

  function titleFrom(src) {
    try {
      var name = decodeURIComponent(new URL(src, BASE).pathname.split('/').pop() || '');
      return name.replace(/\.[^.]+$/, '') || APP_TITLE;
    } catch (e) { return APP_TITLE; }
  }

  // 用音樂所在的那一幕當「專輯」名稱；找不到就用網址 # 後面那一幕。
  function sectionTitle(media) {
    var el = media && media.closest ? media.closest('section[id], article[id], [id^="act"]') : null;
    if (!el) {
      var id = decodeURIComponent((location.hash || '').slice(1));
      el = id && document.getElementById(id);
    }
    var h = el && el.querySelector('h1, h2, h3, h4');
    var t = (h ? h.textContent : '').replace(/\s+/g, ' ').trim();
    return t ? t.slice(0, 60) : (document.title || APP_TITLE);
  }

  function setMetadata(el, src) {
    if (!('mediaSession' in navigator)) return;
    var ms = navigator.mediaSession;
    try {
      ms.metadata = new MediaMetadata({
        title: titleFrom(src),
        artist: APP_TITLE,
        album: sectionTitle(el),
        artwork: [
          { src: BASE + 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: BASE + 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }
        ]
      });
    } catch (e) {}
    var list = Array.prototype.slice.call(document.querySelectorAll('audio'));
    var idx = list.indexOf(el);
    function act(name, fn) { try { ms.setActionHandler(name, fn); } catch (e) {} }
    act('play', function () { if (current) current.play(); });
    act('pause', function () { if (current) current.pause(); });
    act('stop', function () { if (current) { current.pause(); current.currentTime = 0; setState('none'); } });
    act('seekbackward', function (d) { if (current) current.currentTime = Math.max(0, current.currentTime - ((d && d.seekOffset) || 10)); });
    act('seekforward', function (d) { if (current) current.currentTime = Math.min(current.duration || Infinity, current.currentTime + ((d && d.seekOffset) || 10)); });
    act('seekto', function (d) {
      if (!current || !d || d.seekTime == null) return;
      if (d.fastSeek && current.fastSeek) current.fastSeek(d.seekTime); else current.currentTime = d.seekTime;
    });
    act('previoustrack', idx > 0 ? function () { switchTo(list[idx - 1]); } : null);
    act('nexttrack', idx >= 0 && idx < list.length - 1 ? function () { switchTo(list[idx + 1]); } : null);
  }

  function switchTo(next) {
    if (!next) return;
    if (current && current !== next) current.pause();
    next.currentTime = 0;
    next.play().catch(function () {});
  }

  function setState(s) {
    if ('mediaSession' in navigator) {
      try { navigator.mediaSession.playbackState = s; } catch (e) {}
    }
  }

  function updatePosition(el) {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    var d = el.duration;
    if (!isFinite(d) || d <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: d,
        playbackRate: el.playbackRate || 1,
        position: Math.min(Math.max(0, el.currentTime), d)
      });
    } catch (e) {}
  }

  // ---------------- 頁面裡的拖拉進度條 ----------------
  // 手冊的播放器在加密內容裡，這裡從外面找到底部播放面板（有「淡出停止」「單曲循環」等按鈕的那塊），
  // 在音量滑桿那一列上方插入進度條；找不到面板時改成畫面底部的一條浮動進度條。

  var seekBar = null;
  var seeking = false;

  function fmt(t) {
    if (!isFinite(t) || t < 0) return '--:--';
    t = Math.floor(t);
    var m = Math.floor(t / 60);
    var sec = t % 60;
    return m + ':' + (sec < 10 ? '0' : '') + sec;
  }

  function buildSeekBar() {
    var bar = document.createElement('div');
    bar.id = 'lm-seek';
    bar.innerHTML = '<span class="lm-t" data-k="cur">0:00</span>' +
      '<input type="range" min="0" max="1000" step="1" value="0" aria-label="播放進度">' +
      '<span class="lm-t" data-k="dur">--:--</span>';
    var input = bar.querySelector('input');
    function preview() {
      var d = current && current.duration;
      if (isFinite(d)) bar.querySelector('[data-k="cur"]').textContent = fmt(input.value / 1000 * d);
    }
    function start() { seeking = true; }
    function commit() {
      var d = current && current.duration;
      if (current && isFinite(d) && d > 0) {
        var t = Math.min(d, Math.max(0, input.value / 1000 * d));
        if (current.fastSeek && Math.abs(t - current.currentTime) > 5) current.fastSeek(t); else current.currentTime = t;
      }
      seeking = false;
      updateSeekBar();
    }
    input.addEventListener('pointerdown', start);
    input.addEventListener('touchstart', start, { passive: true });
    input.addEventListener('input', function () { seeking = true; preview(); });
    input.addEventListener('change', commit);
    return bar;
  }

  function panelRange(root) {
    var list = root.querySelectorAll('input[type="range"]');
    for (var i = 0; i < list.length; i++) if (!list[i].closest('#lm-seek')) return list[i];
    return null;
  }

  // 找到手冊底部的播放面板。
  function findPlayerPanel() {
    var keys = ['淡出停止', '單曲循環', '淡出接下一首', '停音效'];
    var hit = null;
    var cands = document.querySelectorAll('button, [role="button"], a, label, span, div');
    for (var i = 0; i < cands.length && !hit; i++) {
      var el = cands[i];
      if (el.closest('#lm-panel, #lm-seek')) continue;
      if (el.children.length > 3) continue;
      var t = (el.textContent || '').trim();
      for (var k = 0; k < keys.length; k++) if (t.indexOf(keys[k]) >= 0 && t.length < 20) { hit = el; break; }
    }
    if (!hit) return null;
    var panel = null;
    var withRange = null;
    for (var a = hit.parentElement; a && a !== document.body; a = a.parentElement) {
      if (!withRange && panelRange(a)) withRange = a;
      var pos = getComputedStyle(a).position;
      if (pos === 'fixed' || pos === 'sticky') { panel = a; break; }
    }
    return panel || withRange || hit.parentElement;
  }

  function placeSeekBar() {
    if (!seekBar) seekBar = buildSeekBar();
    var panel = findPlayerPanel();
    if (panel) {
      seekBar.className = 'lm-in-panel';
      var range = panelRange(panel);
      var row = range;
      while (row && row.parentElement !== panel) row = row.parentElement;
      if (seekBar.parentElement === panel && (!row || seekBar.nextSibling === row)) return;
      if (row) panel.insertBefore(seekBar, row); else panel.appendChild(seekBar);
      var accent = range ? getComputedStyle(range).accentColor : '';
      if (accent && accent !== 'auto') seekBar.style.setProperty('--lm-accent', accent);
    } else if (seekBar.parentElement !== document.body || seekBar.className !== 'lm-float') {
      seekBar.className = 'lm-float';
      document.body.appendChild(seekBar);
    }
  }

  function showSeekBar() {
    if (!isUnlocked() || !document.body) return;
    // 播放面板通常在按下播放後才出現，等它畫好再放。
    placeSeekBar();
    syncTopBarHeight();
    setTimeout(function () { placeSeekBar(); updateSeekBar(); syncTopBarHeight(); }, 300);
    updateSeekBar();
  }

  function updateSeekBar() {
    if (!seekBar) return;
    var el = current;
    var has = el && !el.ended && (el.currentSrc || el.src);
    seekBar.hidden = !has;
    if (!has || seeking) return;
    if (!seekBar.isConnected) placeSeekBar();
    var d = el.duration;
    var input = seekBar.querySelector('input');
    input.disabled = !isFinite(d) || d <= 0;
    input.value = isFinite(d) && d > 0 ? Math.round(el.currentTime / d * 1000) : 0;
    input.style.setProperty('--lm-p', (input.value / 10) + '%');
    seekBar.querySelector('[data-k="cur"]').textContent = fmt(el.currentTime);
    seekBar.querySelector('[data-k="dur"]').textContent = fmt(d);
  }

  // ---------------- 明亮 / 暗色一鍵切換 ----------------
  // 手冊的配色寫在加密內容裡，這裡用「反轉亮度、保留色相」的濾鏡做暗色版：
  // 整頁一起變暗，圖片和影片再反轉回來保持原色。選擇記在這台裝置上；
  // 第一次依照手機系統的深色模式設定。

  var THEME_KEY = 'lm-handbook.theme';
  var lightThemeColor = null;

  function savedTheme() {
    try { return localStorage.getItem(THEME_KEY); } catch (e) { return null; }
  }

  function systemDark() {
    return !!(window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
  }

  function currentTheme() {
    var t = savedTheme();
    if (t === 'dark' || t === 'light') return t;
    return systemDark() ? 'dark' : 'light';
  }

  function applyTheme() {
    if (!isUnlocked()) return;
    var root = document.documentElement;
    var dark = currentTheme() === 'dark';
    if (dark) root.setAttribute('data-lm-theme', 'dark'); else root.removeAttribute('data-lm-theme');
    if (dark) startDarkTuning(); else stopDarkTuning();
    var meta = document.querySelector('meta[name="theme-color"]');
    if (!meta && dark && document.head) {
      meta = document.createElement('meta');
      meta.setAttribute('name', 'theme-color');
      meta.setAttribute('data-lm-orig', '');
      document.head.appendChild(meta);
    }
    if (meta) {
      if (lightThemeColor === null || !meta.hasAttribute('data-lm-orig')) {
        if (!meta.hasAttribute('data-lm-orig')) meta.setAttribute('data-lm-orig', meta.getAttribute('content') || '');
        lightThemeColor = meta.getAttribute('data-lm-orig');
      }
      meta.setAttribute('content', dark ? '#141012' : (lightThemeColor || '#fbeef3'));
    }
    var btn = document.getElementById('lm-theme-btn');
    if (btn) {
      btn.textContent = dark ? '☀ 明亮' : '☾ 暗色';
      btn.setAttribute('aria-label', dark ? '切換成明亮版' : '切換成暗色版');
      btn.setAttribute('aria-pressed', dark ? 'true' : 'false');
    }
  }

  // ---------------- 暗色版：讓台詞框看得出是誰的 ----------------
  // 濾鏡會把台詞框很淡的底色反轉成幾乎全黑，和頁面底色混在一起。暗色版時，
  // 只調整「左邊有角色色條」的台詞 / 動作框：底色換成該角色顏色的深色版，
  // 左色條和邊框調亮；灰色小字也調亮。頁面底色、頂部、按鈕和明亮版都不變。

  var tuneObserver = null;
  var tuneTimer = null;
  var tuning = false;

  function parseColor(str) {
    var hx = /^\s*#([0-9a-f]{3,8})\s*$/i.exec(str || '');
    if (hx) {
      var h = hx[1];
      if (h.length <= 4) h = h.split('').map(function (ch) { return ch + ch; }).join('');
      return { r: parseInt(h.slice(0, 2), 16) / 255, g: parseInt(h.slice(2, 4), 16) / 255, b: parseInt(h.slice(4, 6), 16) / 255, a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
    }
    var m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/.exec(str || '');
    if (!m) return null;
    var a = m[4] === undefined ? 1 : (m[4].slice(-1) === '%' ? parseFloat(m[4]) / 100 : parseFloat(m[4]));
    return { r: +m[1] / 255, g: +m[2] / 255, b: +m[3] / 255, a: a };
  }

  function toHsl(c) {
    var max = Math.max(c.r, c.g, c.b);
    var min = Math.min(c.r, c.g, c.b);
    var l = (max + min) / 2;
    var h = 0;
    var s = 0;
    if (max !== min) {
      var d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === c.r) h = (c.g - c.b) / d + (c.g < c.b ? 6 : 0);
      else if (max === c.g) h = (c.b - c.r) / d + 2;
      else h = (c.r - c.g) / d + 4;
      h *= 60;
    }
    return { h: h, s: s, l: l, a: c.a };
  }

  function hsl(h, s, l, a) {
    return 'hsla(' + Math.round(h) + ', ' + Math.round(s * 100) + '%, ' + Math.round(l * 100) + '%, ' + (a == null ? 1 : a) + ')';
  }

  // 台詞 / 動作框的辨識方式：左邊有一條彩色粗邊（角色色條）。
  // 用那條色條的顏色當這個框的底色，反轉後就是看得出是誰的深色框。
  function speakerHue(cs) {
    if (cs.borderLeftStyle === 'none' || cs.borderLeftStyle === 'hidden') return null;
    if ((parseFloat(cs.borderLeftWidth) || 0) < 3) return null;
    var c = parseColor(cs.borderLeftColor);
    if (!c || c.a < 0.3) return null;
    var chroma = Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b);
    if (chroma < 0.15) return null;
    return toHsl(c);
  }

  var BORDER_SIDES = ['top', 'right', 'bottom'];
  var selHue = null;

  function colorOf(cs) {
    var bg = parseColor(cs.backgroundColor);
    if (bg && bg.a >= 0.3) return bg;
    var stop = (cs.backgroundImage || '').match(/rgba?\([^)]*\)|#[0-9a-f]{3,8}\b/i);
    return stop ? parseColor(stop[0]) : null;
  }

  function chromaOf(c) {
    return Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b);
  }

  // 目前選中的角色（「我是…」按鈕中顏色最飽和的那個）的色相；沒有選中就回傳 null。
  function selectedRoleHue() {
    var best = null;
    var bestChroma = 0.2;
    var list = document.querySelectorAll('button, [role="button"], a, div, span');
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el.children.length > 2) continue;
      var t = (el.textContent || '').replace(/\s+/g, '');
      if (t.indexOf('我是') !== 0 || t.length > 8) continue;
      var c = colorOf(getComputedStyle(el));
      if (!c) continue;
      var ch = chromaOf(c);
      var pressed = el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-selected') === 'true';
      if (pressed) ch += 1;
      if (ch > bestChroma) { bestChroma = ch; best = toHsl(c).h; }
    }
    return best;
  }

  function hueDiff(a, b) {
    var d = Math.abs(a - b) % 360;
    return d > 180 ? 360 - d : d;
  }

  function untuneElement(el) {
    if (el.hasAttribute('data-lm-bg')) {
      el.style.removeProperty('background-color');
      el.style.removeProperty('background-image');
      el.style.removeProperty('border-left-color');
      el.style.removeProperty('box-shadow');
      el.style.removeProperty('transform');
      BORDER_SIDES.forEach(function (side) { el.style.removeProperty('border-' + side + '-color'); });
      el.removeAttribute('data-lm-bg');
    }
    if (el.hasAttribute('data-lm-fg')) {
      el.style.removeProperty('color');
      el.removeAttribute('data-lm-fg');
    }
  }

  function tuneElement(el) {
    if (el.closest('#lm-panel, #lm-update, #lm-offline-btn, #lm-top-btn, #lm-seek')) return;
    var tag = el.tagName;
    if (tag === 'IMG' || tag === 'VIDEO' || tag === 'CANVAS' || tag === 'SVG' || tag === 'svg' || tag === 'SCRIPT' || tag === 'STYLE') return;
    var cs = getComputedStyle(el);
    var hue = speakerHue(cs);
    if (hue && !el.style.getPropertyValue('background-color')) {
      var sat = Math.max(hue.s, 0.55);
      // 反轉前的顏色：底色亮 78%（反轉後約 22%，看得出色相的深色框），
      // 左色條亮 36%（反轉後約 64%，明亮醒目），其他三邊亮 58%。
      el.style.setProperty('background-color', hsl(hue.h, sat, 0.78, 1), 'important');
      if (/gradient/.test(cs.backgroundImage || '')) el.style.setProperty('background-image', 'none', 'important');
      el.style.setProperty('border-left-color', hsl(hue.h, Math.max(hue.s, 0.7), 0.36, 1), 'important');
      BORDER_SIDES.forEach(function (side) {
        if ((parseFloat(cs['border' + side.charAt(0).toUpperCase() + side.slice(1) + 'Width']) || 0) > 0) {
          el.style.setProperty('border-' + side + '-color', hsl(hue.h, sat, 0.58, 1), 'important');
        }
      });
      el.setAttribute('data-lm-bg', 'box');
      // 選中角色的台詞框：凸起的立體卡片。濾鏡會反轉顏色，所以這裡寫的是反轉前的顏色。
      if (selHue !== null && hueDiff(hue.h, selHue) < 30) {
        el.style.setProperty('background-color', hsl(hue.h, Math.min(1, sat + 0.1), 0.72, 1), 'important');
        el.style.setProperty('box-shadow', [
          '0 10px 24px ' + hsl(hue.h, 0.7, 0.35, 0.55), // 反轉後：同色系的柔光，讓框浮起來
          '0 3px 0 ' + hsl(hue.h, 0.7, 0.3, 0.6),        // 反轉後：底下一圈亮邊（厚度感）
          'inset 0 2px 0 rgba(0,0,0,.3)',                // 反轉後：上緣亮光
          'inset 0 -3px 0 rgba(255,255,255,.4)'          // 反轉後：下緣暗邊
        ].join(', '), 'important');
        el.style.setProperty('transform', 'translateY(-2px)', 'important');
        el.setAttribute('data-lm-bg', 'raised');
      }
    }
    // 灰色字（反轉後太暗）：調深一點，反轉後就變亮。
    var fg = parseColor(cs.color);
    if (fg && !el.style.getPropertyValue('color')) {
      var f = toHsl(fg);
      var parent = el.parentElement ? getComputedStyle(el.parentElement).color : '';
      if (f.s < 0.18 && f.l > 0.42 && f.l < 0.75 && parent !== cs.color) {
        el.style.setProperty('color', hsl(f.h, f.s, 0.3, f.a), 'important');
        el.setAttribute('data-lm-fg', '1');
      }
    }
  }

  function tuneTree(root) {
    if (!root || root.nodeType !== 1) return;
    tuning = true;
    selHue = selectedRoleHue();
    try {
      var all = [root].concat(Array.prototype.slice.call(root.getElementsByTagName('*')));
      all.forEach(untuneElement);
      all.forEach(tuneElement);
    } finally {
      tuning = false;
    }
  }

  function startDarkTuning() {
    if (!document.body) return;
    tuneTree(document.body);
    if (tuneObserver || !window.MutationObserver) return;
    var pending = new Set();
    tuneObserver = new MutationObserver(function (records) {
      if (tuning) return;
      records.forEach(function (r) {
        if (r.type === 'attributes') {
          if (r.attributeName === 'class') pending.add(r.target);
        } else {
          r.addedNodes.forEach(function (n) { if (n.nodeType === 1) pending.add(n); });
        }
      });
      if (!pending.size) return;
      clearTimeout(tuneTimer);
      tuneTimer = setTimeout(function () {
        var list = Array.from(pending);
        pending.clear();
        if (document.documentElement.getAttribute('data-lm-theme') !== 'dark') return;
        if (selectedRoleHue() !== selHue) list = [document.body];
        list.forEach(function (n) { if (n.isConnected) tuneTree(n); });
        tuneObserver.takeRecords();
      }, 30);
    });
    tuneObserver.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  }

  function stopDarkTuning() {
    if (tuneObserver) { tuneObserver.disconnect(); tuneObserver = null; }
    clearTimeout(tuneTimer);
    if (!document.body) return;
    Array.prototype.forEach.call(document.querySelectorAll('[data-lm-bg], [data-lm-fg]'), untuneElement);
  }

  function toggleTheme() {
    var next = currentTheme() === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem(THEME_KEY, next); } catch (e) {}
    applyTheme();
  }

  if (window.matchMedia) {
    try {
      matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () {
        if (!savedTheme()) applyTheme();
      });
    } catch (e) {}
  }

  // 找到上方的「設定」按鈕，在它前面放一個同樣樣式的切換按鈕。
  function injectThemeButton() {
    if (!isUnlocked() || !document.body || document.getElementById('lm-theme-btn')) return;
    var target = null;
    var list = document.querySelectorAll('button, [role="button"], a');
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el.closest('#lm-panel, #lm-seek, #lm-update')) continue;
      var t = (el.textContent || '').replace(/\s+/g, '');
      if (t.length <= 6 && (t.indexOf('設定') >= 0 || t.indexOf('收起') >= 0)) { target = el; break; }
    }
    if (!target) return; // 找不到就只放在 ♪ 面板裡
    var b = document.createElement('button');
    b.type = 'button';
    b.id = 'lm-theme-btn';
    if (target.className && typeof target.className === 'string') b.className = target.className;
    b.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      toggleTheme();
    });
    target.parentNode.insertBefore(b, target);
    applyTheme();
  }

  // ---------------- 小黑屋欄 ----------------
  // 頁面裡每個小房間都是 .room 區塊：.rh 是標題（「🚪 小房間流程：阿奇&黛利拉」），
  // .rm 是「進入：阿奇、黛利拉」。「我是…」按鈕上的角色是 NPC，其餘是玩家；
  // 只寫一個字的（「羌&程」）用 NPC 名或同一間房裡寫出來的全名補齊。

  var droomHooked = false;
  var ROOM_SUFFIX = /(小黑屋|私聊房間|私聊|小房間|副房)$/;

  function roleNames() {
    var out = [];
    Array.prototype.forEach.call(document.querySelectorAll('.roles button[data-r]'), function (b) {
      var r = (b.getAttribute('data-r') || '').trim();
      if (r && out.indexOf(r) < 0) out.push(r);
    });
    return out;
  }

  function roomParts(room) {
    var rm = room.querySelector('.rm');
    var txt = rm ? (rm.textContent || '').replace(/^\s*進入\s*[：:]\s*/, '') : '';
    var parts = txt.split(/[、，,／\/]/).map(function (x) { return x.trim(); }).filter(Boolean);
    if (!parts.length) {
      var rh = room.querySelector('.rh');
      var t = rh ? (rh.textContent || '') : '';
      t = t.replace(/^[^：:]*[：:]/, '').trim().replace(ROOM_SUFFIX, '');
      parts = t.split(/[&＆和與＋+]/).map(function (x) { return x.trim(); }).filter(Boolean);
    }
    return parts;
  }

  function roleColor(name) {
    var cards = document.querySelectorAll('.card[data-r]');
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].getAttribute('data-r') !== name) continue;
      var c = cards[i].style.getPropertyValue('--c');
      if (c) return { c: c.trim(), ct: (cards[i].style.getPropertyValue('--ct') || '').trim() };
    }
    return null;
  }

  function buildDarkRooms() {
    var panes = document.querySelectorAll('section.pane[id^="p_act"]');
    if (!panes.length) return;
    var roles = roleNames();
    var rooms = document.querySelectorAll('section.pane[id^="p_act"] .room');
    // 全劇本出現過的全名，用來補齊只寫一個字的人名
    var fullNames = [];
    Array.prototype.forEach.call(rooms, function (room) {
      roomParts(room).forEach(function (n) { if (n.length >= 2 && fullNames.indexOf(n) < 0) fullNames.push(n); });
    });
    roles.forEach(function (n) { if (fullNames.indexOf(n) < 0) fullNames.push(n); });

    function resolve(part, room) {
      if (roles.indexOf(part) >= 0) return { name: part, npc: true };
      if (part.length === 1) {
        var r = roles.filter(function (x) { return x.charAt(0) === part; });
        if (r.length === 1) return { name: r[0], npc: true };
        var body = room.querySelector('.rbody');
        var text = body ? body.textContent || '' : '';
        var best = null;
        var bestAt = Infinity;
        fullNames.forEach(function (n) {
          if (n.charAt(0) !== part || roles.indexOf(n) >= 0) return;
          var at = text.indexOf(n);
          if (at >= 0 && at < bestAt) { best = n; bestAt = at; }
        });
        if (best) return { name: best, npc: false };
      }
      return { name: part, npc: false };
    }

    Array.prototype.forEach.call(panes, function (pane) {
      if (pane.hasAttribute('data-lm-droom') || pane.querySelector('.sum-droom')) return;
      pane.setAttribute('data-lm-droom', '');
      var pairs = [];
      var seen = {};
      Array.prototype.forEach.call(pane.querySelectorAll('.room'), function (room) {
        var who = roomParts(room).map(function (p) { return resolve(p, room); });
        var npcs = who.filter(function (w) { return w.npc; }).map(function (w) { return w.name; });
        var players = who.filter(function (w) { return !w.npc; }).map(function (w) { return w.name; });
        var items = [];
        if (npcs.length && players.length) {
          players.forEach(function (pl) { npcs.forEach(function (n) { items.push({ label: pl + '－' + n, r: n }); }); });
        } else if (who.length) {
          items.push({ label: who.map(function (w) { return w.name; }).join('－'), r: npcs.join('＋') });
        }
        items.forEach(function (it) {
          if (seen[it.label]) return;
          seen[it.label] = true;
          pairs.push(it);
        });
      });

      var ul = document.createElement('ul');
      ul.className = 'droom-pairs';
      if (!pairs.length) {
        var none = document.createElement('li');
        none.className = 'droom-none';
        none.textContent = '本幕沒有小黑屋';
        ul.appendChild(none);
      }
      pairs.forEach(function (it) {
        var li = document.createElement('li');
        li.textContent = it.label;
        if (it.r) {
          li.setAttribute('data-r', it.r);
          var col = roleColor(it.r.split('＋')[0]);
          if (col) { li.style.setProperty('--c', col.c); if (col.ct) li.style.setProperty('--ct', col.ct); }
        }
        ul.appendChild(li);
      });

      var sum = document.createElement('div');
      sum.className = 'act-sum lm-act-sum';
      var left = document.createElement('div');
      left.className = 'sum-props';
      var right = document.createElement('div');
      right.className = 'sum-droom';
      var h = document.createElement('h3');
      h.textContent = '小黑屋';
      right.appendChild(h);
      right.appendChild(ul);
      sum.appendChild(left);
      sum.appendChild(right);

      // 找「需要道具」標題和它下面的清單，一起搬進左欄
      var propsH = null;
      Array.prototype.forEach.call(pane.children, function (el) {
        if (!propsH && el.tagName === 'H3' && /需要道具/.test(el.textContent || '')) propsH = el;
      });
      if (propsH) {
        pane.insertBefore(sum, propsH);
        var next = propsH.nextElementSibling;
        left.appendChild(propsH);
        if (next && next.tagName !== 'H3' && !(next.classList && (next.classList.contains('chips') || next.tagName === 'DETAILS'))) left.appendChild(next);
      } else {
        var anchor = null;
        Array.prototype.forEach.call(pane.children, function (el) {
          if (!anchor && (el.tagName === 'DETAILS' || (el.tagName === 'H3' && /出場/.test(el.textContent || '')))) anchor = el;
        });
        if (anchor) pane.insertBefore(sum, anchor); else pane.appendChild(sum);
      }
    });

    applyDarkRoomMe();
    if (droomHooked) return;
    droomHooked = true;
    document.addEventListener('click', function (e) {
      var b = e.target && e.target.closest && e.target.closest('.roles button');
      if (b) setTimeout(applyDarkRoomMe, 0);
    });
  }

  // 跟著「我是…」：自己參與的小黑屋亮起來，其他角色的變淡（和台詞框同一套規則）。
  function applyDarkRoomMe() {
    var on = document.querySelector('.roles button.on');
    var me = on ? on.getAttribute('data-r') || '' : '';
    var roles = roleNames();
    Array.prototype.forEach.call(document.querySelectorAll('.lm-act-sum .droom-pairs li[data-r]'), function (li) {
      var parts = (li.getAttribute('data-r') || '').split(/[＋+]/).filter(Boolean);
      var isRole = parts.some(function (p) { return roles.indexOf(p) >= 0; });
      var mine = !!me && parts.indexOf(me) >= 0;
      li.classList.toggle('me', mine);
      li.classList.toggle('dim', !!me && isRole && !mine);
    });
  }

  // ---------------- 播放列高度同步 + 回最上面／回到剛剛的段落 ----------------
  // 右下角的小圓鈕。第一下：記住現在看到的段落，捲到最上面（箭頭變成 ↓）。
  // 第二下：回到剛剛那個段落。記的是「段落本身」而不是捲動距離，所以中間展開、收合或改字體大小也回得去。
  // 自己捲回原來的位置、或切到別的幕，記憶就清掉，按鈕變回 ↑。
  var lastTopBarH = -1;

  function observeTopBar(bar) {
    if (!bar || bar.__lmTopBarObs) return;
    bar.__lmTopBarObs = true;
    try { if (window.ResizeObserver) new ResizeObserver(syncTopBarHeight).observe(bar); } catch (e) {}
    try { if (window.MutationObserver) new MutationObserver(syncTopBarHeight).observe(bar, { attributes: true, attributeFilter: ['class', 'style', 'hidden'] }); } catch (e) {}
  }

  function initTopBarSync() {
    lastTopBarH = -1;
    document.documentElement.setAttribute('data-lm-app', '1');
    window.addEventListener('resize', syncTopBarHeight);
    window.addEventListener('orientationchange', function () { setTimeout(syncTopBarHeight, 300); });
    syncTopBarHeight();
    setTimeout(syncTopBarHeight, 600);
  }

  function syncTopBarHeight() {
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
    var h = 0;
    var bar = document.getElementById('pbar') || findPlayerPanel();
    if (bar) {
      observeTopBar(bar);
      if (isShown(bar)) {
        var r = bar.getBoundingClientRect();
        if (r.height > 0 && r.bottom >= vh - 24) h = Math.max(h, Math.ceil(vh - r.top));
      }
    }
    if (seekBar && seekBar.classList.contains('lm-float') && !seekBar.hidden && isShown(seekBar)) {
      var sr = seekBar.getBoundingClientRect();
      if (sr.height > 0 && sr.bottom >= vh - 24) h = Math.max(h, Math.ceil(vh - sr.top));
    }
    if (h === lastTopBarH) return;
    lastTopBarH = h;
    document.documentElement.style.setProperty('--lm-pbar-h', h + 'px');
  }

  function currentPane() {
    var on = document.querySelector('section.pane.on, section.pane.active, .pane.on, .pane.active');
    if (on && isShown(on)) return on;
    var id = decodeURIComponent((location.hash || '').slice(1));
    var byId = id ? (document.getElementById(id) || document.getElementById('p_' + id)) : null;
    if (byId && isShown(byId)) return byId;
    var panes = document.querySelectorAll('section.pane');
    for (var i = 0; i < panes.length; i++) if (isShown(panes[i])) return panes[i];
    return document.querySelector('main') || document.body;
  }

  var topMemo = null;

  function injectTopButton() {
    if (!isUnlocked() || !document.body || document.getElementById('lm-top-btn')) return;
    stopScrollAnim();
    scrollCancelBound = false;
    topMemo = null;
    var b = document.createElement('button');
    b.id = 'lm-top-btn';
    b.type = 'button';
    b.addEventListener('click', onTopButton);
    document.body.appendChild(b);
    window.addEventListener('scroll', onTopScroll, { passive: true });
    window.addEventListener('hashchange', function () { topMemo = null; setTimeout(refreshTopButton, 80); });
    document.addEventListener('click', function (e) {
      var t = e.target && e.target.closest ? e.target.closest('.tabs button') : null;
      if (t) { topMemo = null; setTimeout(refreshTopButton, 80); }
    }, true);
    refreshTopButton();
  }

  function pageY() {
    return window.pageYOffset || document.documentElement.scrollTop || (document.body && document.body.scrollTop) || 0;
  }

  var scrollAnimId = 0;
  var scrollCancelBound = false;

  function stopScrollAnim() {
    if (scrollAnimId) {
      cancelAnimationFrame(scrollAnimId);
      scrollAnimId = 0;
    }
  }

  function jumpY(y) {
    try { window.scrollTo({ top: y, behavior: 'instant' }); } catch (e) { window.scrollTo(0, y); }
  }

  function scrollToY(y) {
    stopScrollAnim();
    var start = pageY();
    var dist = y - start;
    var calm = false;
    try { calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) {}
    if (calm || Math.abs(dist) < 4 || typeof requestAnimationFrame !== 'function') {
      jumpY(y);
      return;
    }
    if (!scrollCancelBound) {
      scrollCancelBound = true;
      window.addEventListener('touchstart', stopScrollAnim, { passive: true });
      window.addEventListener('wheel', stopScrollAnim, { passive: true });
      window.addEventListener('keydown', stopScrollAnim, { passive: true });
    }
    // 固定在 80–160ms 內完成，即使長段落也能瞬間滾到位，同時保留方向感。
    var dur = Math.min(160, Math.max(80, Math.round(Math.abs(dist) / 50)));
    var getNow = (typeof performance !== 'undefined' && performance.now) ? function () { return performance.now(); } : Date.now;
    var t0 = getNow();
    function step() {
      var p = Math.min(1, Math.max(0, (getNow() - t0) / dur));
      var eased = 1 - Math.pow(1 - p, 3);
      jumpY(Math.round(start + dist * eased));
      if (p < 1) {
        scrollAnimId = requestAnimationFrame(step);
      } else {
        scrollAnimId = 0;
      }
    }
    scrollAnimId = requestAnimationFrame(step);
  }

  // 找出現在畫面最上面（頂部列下面）的那個段落。
  function findAnchor() {
    var pane = currentPane();
    if (!pane || !document.elementFromPoint) return null;
    var head = document.querySelector('header');
    var vh = window.innerHeight || document.documentElement.clientHeight;
    var vw = window.innerWidth || document.documentElement.clientWidth;
    var y0 = 0;
    if (head) { var hr = head.getBoundingClientRect(); if (hr.bottom > 0 && hr.bottom < vh * 0.7) y0 = hr.bottom; }
    var bar = document.getElementById('pbar') || findPlayerPanel();
    var xs = [0.5, 0.3, 0.7, 0.15, 0.85];
    for (var dy = 10; dy <= 170; dy += 20) {
      for (var i = 0; i < xs.length; i++) {
        var el = document.elementFromPoint(vw * xs[i], y0 + dy);
        if (!el || el === pane || !pane.contains(el)) continue;
        if (el.closest('#pbar, [id^="lm-"]') || (bar && bar.contains(el))) continue;
        var block = el.closest('p, li, summary, h2, h3, h4, tr, .stage, .bkt-h, .mg, .readcue, .card, .room, .chips, div, details') || el;
        if (block === pane || !pane.contains(block)) block = el;
        var r = block.getBoundingClientRect();
        if (r.height > vh * 1.5) continue;
        return { el: block, offset: r.top };
      }
    }
    return null;
  }

  function onTopButton(e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    var y = pageY();
    var pane = currentPane();
    if (topMemo && topMemo.pane !== pane) topMemo = null;
    if (topMemo) {
      var m = topMemo;
      topMemo = null;
      var target = m.y;
      if (m.el && m.el.isConnected && isShown(m.el)) target = y + m.el.getBoundingClientRect().top - m.offset;
      scrollToY(Math.max(0, Math.round(target)));
    } else if (y > 40) {
      var a = findAnchor();
      topMemo = { y: y, el: a ? a.el : null, offset: a ? a.offset : 0, pane: pane, armed: false };
      scrollToY(0);
    } else {
      showBackToast('已經在最上面了');
    }
    refreshTopButton();
  }

  function onTopScroll() {
    var m = topMemo;
    if (m) {
      var y = pageY();
      // 先等捲動離開原來的位置（armed），之後如果自己又捲回原處，就不用再記了。
      if (!m.armed) { if (y < m.y - Math.min(200, m.y / 2)) m.armed = true; }
      else if (y >= m.y - 30) topMemo = null;
    }
    refreshTopButton();
  }

  function refreshTopButton() {
    var b = document.getElementById('lm-top-btn');
    if (!b) return;
    var state = topMemo ? 'back' : (pageY() > 40 ? 'top' : 'idle');
    if (b.getAttribute('data-state') === state) return;
    b.setAttribute('data-state', state);
    b.textContent = state === 'back' ? '↓' : '↑';
    var label = state === 'back' ? '回到剛剛看到的段落' : '回到最上面';
    b.title = label;
    b.setAttribute('aria-label', label);
  }

  // ---------------- 離線面板 ----------------

  function injectStyles() {
    if (!document.head || document.getElementById('lm-pwa-style')) return;
    var st = document.createElement('style');
    st.id = 'lm-pwa-style';
    st.textContent = [
      '#lm-update{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(16px + env(safe-area-inset-bottom));z-index:2147483646;display:flex;gap:10px;align-items:center;padding:10px 12px 10px 16px;border-radius:12px;background:#2a231b;color:#f3ead9;border:1px solid #d7b07a;box-shadow:0 6px 24px rgba(0,0,0,.5);font:15px/1.3 "PingFang TC","Noto Sans TC",system-ui,sans-serif;white-space:nowrap}',
      '#lm-toast{position:fixed;left:50%;bottom:calc(84px + env(safe-area-inset-bottom));bottom:calc(max(var(--lm-pbar-h,0px),env(safe-area-inset-bottom,0px)) + 64px);transform:translate(-50%,8px);z-index:2147483646;padding:9px 16px;border-radius:999px;background:rgba(30,24,18,.92);color:#f3ead9;font:15px/1.3 "PingFang TC","Noto Sans TC",system-ui,sans-serif;pointer-events:none;opacity:0;transition:opacity .18s,transform .18s;white-space:nowrap}',
      '#lm-toast.lm-on{opacity:1;transform:translate(-50%,0)}',
      'html,body{overscroll-behavior:none}',
      '[data-lm-hscroll]{overscroll-behavior-x:contain}',
      '#lm-update button{border:0;border-radius:8px;padding:7px 12px;font:inherit;font-weight:650;background:#d7b07a;color:#1a140e}',
      '#lm-update button[data-a="later"]{background:transparent;color:#b8a789;padding:7px 6px}',
      '#lm-offline-btn{position:fixed;left:calc(10px + env(safe-area-inset-left));bottom:calc(10px + env(safe-area-inset-bottom));bottom:calc(max(var(--lm-pbar-h,0px),env(safe-area-inset-bottom,0px)) + 10px);z-index:2147483645;width:34px;height:34px;border-radius:50%;border:1px solid #3a3228;background:rgba(28,24,20,.85);color:#d7b07a;font:16px/1 system-ui,sans-serif;opacity:.6;padding:0}',
      '#lm-offline-btn[data-off="1"]{color:#e3a39a;opacity:.9}',
      '#lm-panel{position:fixed;inset:auto 0 0 0;z-index:2147483647;max-width:440px;margin:0 auto;padding:18px 18px calc(18px + env(safe-area-inset-bottom));background:#1c1814;color:#f3ead9;border:1px solid #3a3228;border-radius:16px 16px 0 0;box-shadow:0 -8px 30px rgba(0,0,0,.6);font:15px/1.5 "PingFang TC","Noto Sans TC",system-ui,sans-serif}',
      '#lm-panel h2{margin:0 0 8px;font-size:17px;font-weight:650;letter-spacing:.06em}',
      '#lm-panel p{margin:6px 0;color:#b8a789}',
      '#lm-panel .lm-bar{height:6px;border-radius:3px;background:#3a3228;overflow:hidden;margin:10px 0}',
      '#lm-panel .lm-bar i{display:block;height:100%;width:0;background:#d7b07a;transition:width .2s}',
      '#lm-panel .lm-row{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}',
      '#lm-panel button{flex:1 1 auto;border:0;border-radius:10px;padding:11px 12px;font:inherit;font-weight:650;background:#d7b07a;color:#1a140e}',
      '#lm-panel button.lm-sub{background:#2a231b;color:#f3ead9;border:1px solid #3a3228}',
      '#lm-panel button:disabled{opacity:.5}',
      '#lm-seek{display:flex;align-items:center;gap:10px;box-sizing:border-box;font:600 14px/1 "PingFang TC","Noto Sans TC",system-ui,sans-serif;font-variant-numeric:tabular-nums;color:inherit;--lm-accent:#7c4dbd}',
      '#lm-seek[hidden]{display:none}',
      '#lm-seek.lm-in-panel{width:100%;flex:1 0 100%;padding:8px 2px 4px}',
      '#lm-seek.lm-float{position:fixed;left:calc(52px + env(safe-area-inset-left));right:calc(10px + env(safe-area-inset-right));bottom:calc(10px + env(safe-area-inset-bottom));z-index:2147483644;padding:8px 12px;border-radius:12px;background:rgba(255,255,255,.92);color:#4a3b5c;box-shadow:0 4px 16px rgba(0,0,0,.18)}',
      '#lm-seek .lm-t{min-width:3.2em;text-align:center;opacity:.8}',
      '#lm-seek input{flex:1;min-width:0;height:28px;margin:0;accent-color:var(--lm-accent);touch-action:none}',
      '#lm-seek input:disabled{opacity:.4}',
      'html[data-lm-theme="dark"]{filter:invert(1) hue-rotate(180deg);background:#fff}',
      'html[data-lm-theme="dark"] img,html[data-lm-theme="dark"] video,html[data-lm-theme="dark"] picture,html[data-lm-theme="dark"] canvas,html[data-lm-theme="dark"] iframe,html[data-lm-theme="dark"] #lm-update,html[data-lm-theme="dark"] #lm-toast,html[data-lm-theme="dark"] #lm-panel,html[data-lm-theme="dark"] #lm-offline-btn,html[data-lm-theme="dark"] #lm-top-btn{filter:invert(1) hue-rotate(180deg)}',
      'html[data-lm-theme="dark"] picture img{filter:none}',
      'html[data-lm-theme="dark"] [data-lm-bg]{transition:box-shadow .2s ease,transform .2s ease}',
      '#lm-theme-btn{white-space:nowrap}',
      // 右下角：回最上面／回到剛剛的段落
      '#lm-top-btn{position:fixed;right:calc(10px + env(safe-area-inset-right));bottom:calc(10px + env(safe-area-inset-bottom));bottom:calc(max(var(--lm-pbar-h,0px),env(safe-area-inset-bottom,0px)) + 10px);z-index:2147483645;width:38px;height:38px;border-radius:50%;border:1px solid #d7b07a;background:rgba(28,24,20,.9);color:#e8c45e;font:700 19px/1 system-ui,sans-serif;padding:0;opacity:.85;box-shadow:0 3px 10px rgba(0,0,0,.45);transition:opacity .15s,background .15s,color .15s;-webkit-tap-highlight-color:transparent;touch-action:manipulation}',
      '#lm-top-btn[data-state="idle"]{opacity:.35}',
      '#lm-top-btn[data-state="back"]{background:#d7b07a;color:#1a140e;border-color:#f0d58a;opacity:1}',
      // 頁面底部留白跟著播放列的高度走：播放列多高，最下面就多留多少，再加上兩顆小圓鈕的位置。
      'html[data-lm-app] body{padding-bottom:222px;padding-bottom:calc(var(--lm-pbar-h,0px) + 72px + env(safe-area-inset-bottom,0px))}',
      'html #toast{bottom:calc(var(--lm-pbar-h,0px) + 64px)}',
      // 播放列精簡版面：歌名＋隱藏／關閉、進度條、五顆控制鈕排一列、狀態＋音量。
      'html #pbar.show{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;gap:6px 8px;padding-top:8px;padding-bottom:calc(8px + env(safe-area-inset-bottom,0px))}',
      'html #pbar .pr{display:contents}',
      'html #pbar .pl{grid-column:1;grid-row:1;min-width:0;text-align:left;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;white-space:normal;word-break:break-word;line-height:1.3;font-weight:600}',
      'html #pbar #bHide{grid-column:2;grid-row:1}',
      'html #pbar #bClose{grid-column:3;grid-row:1}',
      'html #pbar #lm-seek.lm-in-panel{grid-column:1/-1;grid-row:2;width:auto;padding:0 2px}',
      'html #pbar .pc{grid-column:1/-1;grid-row:3;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.15fr) minmax(0,1.15fr) minmax(0,1.6fr) minmax(0,1fr);gap:6px}',
      'html #pbar .pc button{width:100%;min-width:0;box-sizing:border-box;min-height:38px;padding:3px 2px;gap:2px;font-size:12px;font-size:clamp(11px,3.2vw,13px);line-height:1.25;white-space:normal;word-break:keep-all;text-align:center}',
      'html #pbar #pst{grid-column:1;grid-row:4;min-width:0;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;opacity:.85}',
      'html #pbar #vol{grid-column:2/-1;grid-row:4;width:128px;max-width:40vw;justify-self:end;margin:0}',
      // 按「▼ 隱藏」之後只剩一列：歌名、狀態、展開。
      'html #pbar.mini #lm-seek,html #pbar.mini .pc,html #pbar.mini #vol,html #pbar.mini #bClose{display:none}',
      'html #pbar.mini #pst{grid-column:2;grid-row:1;max-width:9em}',
      'html #pbar.mini #bHide{grid-column:3;grid-row:1}',
      '.act-sum{display:grid;grid-template-columns:1fr 1fr;gap:14px;align-items:start;margin:8px 0 14px}',
      '.act-sum .sum-props h3,.act-sum .sum-droom h3{margin:0 0 8px}',
      '.act-sum .sum-props .items{margin-top:0}',
      '.droom-pairs{list-style:none;margin:0;padding:0!important}',
      '.droom-pairs li{margin:0 0 6px;padding:7px 10px;border:1px solid var(--bb,#EBD3DB);border-radius:6px;background:var(--card,#fff);color:var(--tx,#3A2A30);font-size:14px;line-height:1.35;word-break:break-word;transition:background .15s,border-color .15s,opacity .15s}',
      '.droom-pairs li.me{background:color-mix(in srgb,var(--c,#B0204F) 30%,#fff);border:2px solid var(--c,#B0204F);padding:6px 9px;font-weight:700;color:#2A1B21;opacity:1}',
      '.droom-pairs li.dim{opacity:.55}',
      '.droom-pairs li.droom-none{color:var(--mu,#6E5560);border-style:dashed;background:transparent}',
      '@media (max-width:520px){.act-sum{grid-template-columns:1fr;gap:4px}}'
    ].join('\n');
    document.head.appendChild(st);
  }

  function injectOfflineButton() {
    if (!document.body || document.getElementById('lm-offline-btn')) return;
    var b = document.createElement('button');
    b.id = 'lm-offline-btn';
    b.type = 'button';
    b.title = '離線與音樂';
    b.setAttribute('aria-label', '離線與音樂');
    b.textContent = '♪';
    b.addEventListener('click', togglePanel);
    document.body.appendChild(b);
    refreshPanel();
  }

  var downloading = false;

  function togglePanel() {
    var p = document.getElementById('lm-panel');
    if (p) { p.remove(); return; }
    p = document.createElement('div');
    p.id = 'lm-panel';
    p.innerHTML = '<h2>離線與音樂</h2>' +
      '<p data-k="net"></p><p data-k="count">計算中…</p>' +
      '<div class="lm-bar"><i></i></div>' +
      '<p data-k="tip"></p>' +
      '<div class="lm-row">' +
      '<button type="button" data-a="all">下載全部音樂</button>' +
      '<button type="button" class="lm-sub" data-a="theme">切換明亮 / 暗色</button>' +
      '<button type="button" class="lm-sub" data-a="clear">清除已存音樂</button>' +
      '<button type="button" class="lm-sub" data-a="close">關閉</button></div>';
    p.addEventListener('click', function (e) {
      var a = e.target && e.target.getAttribute('data-a');
      if (a === 'close') p.remove();
      if (a === 'all') downloadAll();
      if (a === 'clear') clearAudio();
      if (a === 'theme') toggleTheme();
    });
    document.body.appendChild(p);
    refreshPanel();
  }

  function isIOS() {
    return /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function isStandalone() {
    return (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  }

  function mb(n) { return (n / 1048576).toFixed(n > 104857600 ? 0 : 1) + ' MB'; }

  // 手冊用到的音樂；找不到連結時改用整個資料夾的清單。
  var wantedCache = null;
  function wantedAudio() {
    if (wantedCache) return wantedCache;
    wantedCache = loadManifest().then(function (map) {
      var found = Array.from(collectAudio(document.documentElement, true));
      var list = map.size ? found.filter(function (u) { return map.has(u); }) : found;
      var fromFolder = false;
      if (list.length === 0 && map.size) { list = Array.from(map.keys()); fromFolder = true; }
      var total = list.reduce(function (s, u) { return s + (map.get(u) || 0); }, 0);
      return { list: list, total: total, map: map, fromFolder: fromFolder };
    });
    return wantedCache;
  }

  function refreshPanel() {
    var btn = document.getElementById('lm-offline-btn');
    if (btn) btn.setAttribute('data-off', navigator.onLine ? '0' : '1');
    var p = document.getElementById('lm-panel');
    if (!p) return;
    p.querySelector('[data-k="net"]').textContent = navigator.onLine ? '目前有網路。' : '目前離線：只能播放已存在裝置上的音樂。';
    var tip = '';
    if (isIOS() && !isStandalone()) tip = 'iPhone / iPad：先用 Safari 的「分享 → 加入主畫面」，再從主畫面打開下載，背景播放和保存都比較穩定。';
    p.querySelector('[data-k="tip"]').textContent = tip;
    wantedAudio().then(function (w) {
      return cacheOpen().then(function (c) { return c.keys(); }).catch(function () { return []; }).then(function (keys) {
        var have = new Set(keys.map(function (r) { return normalize(r.url); }));
        var done = w.list.filter(function (u) { return have.has(u); });
        var doneBytes = done.reduce(function (s, u) { return s + (w.map.get(u) || 0); }, 0);
        var head = w.fromFolder ? '找不到手冊內的音樂連結，改用「音樂」資料夾全部 ' : '這本手冊用到 ';
        var line = head + w.list.length + ' 首' + (w.total ? '（約 ' + mb(w.total) + '）' : '') +
          '，已存在裝置上 ' + done.length + ' 首' + (doneBytes ? '（' + mb(doneBytes) + '）' : '') + '。';
        p.querySelector('[data-k="count"]').textContent = line;
        p.querySelector('.lm-bar i').style.width = (w.list.length ? Math.round(done.length / w.list.length * 100) : 0) + '%';
        var all = p.querySelector('[data-a="all"]');
        all.disabled = downloading || !navigator.onLine || done.length === w.list.length;
        all.textContent = downloading ? '下載中…' : (done.length === w.list.length && w.list.length ? '已全部下載' : '下載全部音樂');
        if (navigator.storage && navigator.storage.estimate) {
          navigator.storage.estimate().then(function (e) {
            if (!e || !e.quota) return;
            var free = e.quota - (e.usage || 0);
            var el = p.querySelector('[data-k="count"]');
            if (el && el.textContent.indexOf('可用空間') < 0) el.textContent += ' 這個 App 還可用的空間約 ' + mb(free) + '。';
          });
        }
      });
    });
  }

  function downloadAll() {
    if (downloading) return;
    downloading = true;
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
    refreshPanel();
    wantedAudio().then(function (w) {
      var failed = 0;
      var full = false;
      var i = 0;
      function step() {
        if (i >= w.list.length || full) return Promise.resolve();
        var u = w.list[i++];
        return cacheAudio(u).catch(function (e) {
          failed++;
          if (e && (e.name === 'QuotaExceededError' || /quota/i.test(String(e)))) full = true;
        }).then(function () { refreshPanel(); return step(); });
      }
      return Promise.all([step(), step()]).then(function () {
        downloading = false;
        refreshPanel();
        var p = document.getElementById('lm-panel');
        if (!p) return;
        var t = p.querySelector('[data-k="tip"]');
        if (full) t.textContent = '裝置空間不夠，沒能全部存下。可以先清除再只存需要的幾幕，或空出空間後再試。';
        else if (failed) t.textContent = failed + ' 首沒下載成功，可以等網路穩定後再按一次。';
        else t.textContent = '全部存好了，沒有網路也能播放。';
      });
    });
  }

  function clearAudio() {
    if (!confirm('要刪除已存在這台裝置上的音樂嗎？之後播放會重新從網路下載。')) return;
    if ('caches' in window) caches.delete(AUDIO_CACHE).then(refreshPanel);
  }
})();

/* ---- 道具亮燈外掛（2026-12-14）：劇本寫了誰負責的道具，選那個角色就亮；補上清單漏掉的道具。 ---- */
(function () {
  'use strict';
  var PROPOWN = /* PROPOWN:BEGIN */true/* PROPOWN:END */;
  // 各劇本的道具補充（網站.json「道具補充」）：{"act1": {"負責": {"字串": "角色"}, "加": ["道具（角色）"]}}
  var PROPADD = /* PROPADD:BEGIN */{"act0": {"負責": {"遙控蠟燭": "奧丁", "雙面貼": "阿奇"}, "加": ["舞臺高腳椅，開場女G坐"]}, "act1": {"負責": {"一支筆": "阿奇", "出門引路的三封留言": "阿奇", "氣球手槍": "奧丁", "撲克牌": "阿奇", "高腳杯兩個": "羌青瓷", "白葡萄酒": "羌青瓷", "黃油多士": "阿奇", "一小罐啤酒": "阿奇", "第一個路口": "阿奇", "個人線索卡共6張": "奧丁", "佈雷諾背景相關資料": "羌青瓷", "粉色珍珠戒指": "阿奇", "變戒指的紙板道具": "阿奇"}, "加": ["一枝玫瑰（阿奇）", "道具白板，讀本私聊讓黛利拉畫戒指（阿奇）", "打肖須言電話用的手機（阿奇）", "阿奇自選魔術的道具（阿奇）", "孤挺花胸花（羌青瓷）", "白大褂＋內搭綠裙/西裝或襯衫（羌青瓷）"]}, "act2": {"負責": {"幾盒普通的火柴": "羌青瓷", "高腳杯x2": "羌青瓷", "繃帶，口紅": "阿奇", "七顆荔枝": "羌青瓷", "第二個路口": "阿奇", "兩張游珠江的船票": "阿奇"}, "加": ["高腳杯裝白葡萄酒，流程開頭出場端著（羌青瓷）", "自帶的一大把火柴（奧丁）", "肖須言來電用的手機（阿奇）", "孤挺花胸花（羌青瓷）", "白大褂（羌青瓷）"]}, "act3": {"加": ["蔣伯駕老派約會卡第三張，插在蔣伯駕本內"]}, "act4": {"負責": {"射燈*2": "阿奇", "一根羽毛": "羌青瓷", "病例線索": "羌青瓷", "人物B本": "阿奇"}, "加": ["一張桌子，奧丁與羌青瓷隔桌對峙", "白大褂＋內搭禮服/西裝（羌青瓷）", "黛利拉B本第26頁的紙條，用雙面貼貼"]}, "act5": {"負責": {"隨便一支黑筆": "羌青瓷", "砸炮槍": "奧丁"}, "加": ["可以錄音的設備（阿奇）", "送黛利拉的禮物，一個以上（阿奇）"]}, "act6": {"負責": {"一大堆糖": "阿奇", "人物C本": "奧丁"}, "加": ["肖須言手機號發的短信＋錄音短信（阿奇）", "繆宏謨面前的蠟燭（奧丁）", "C本第七幕結束頁的小劇場＋寫罪證用白紙"]}, "act7": {"加": ["證據紙條，玩家拋灑", "錄音筆，程走柳玩家拿出", "撒的羽毛（羌青瓷）"]}, "act8": {"負責": {"火焰錢包": "奧丁", "一把椅子": "奧丁"}, "加": ["一根煙（奧丁）", "射燈，照桌上遺物"]}, "act9": {"負責": {"鯊魚手環": "羌青瓷"}, "加": ["一把椅子（羌青瓷）", "羌青瓷留給程聿懷的禮物，放門外（阿奇）"]}, "act10": {"負責": {"黑色雨傘": "阿奇", "金色碎片": "阿奇", "鏡子": "羌青瓷＋奧丁＋阿奇"}, "加": ["一盒火柴（羌青瓷）", "一把椅子，鏡子段（羌青瓷）", "小劇場卡，鏡子段（羌青瓷）", "羌青瓷留給程聿懷的禮物，放門外（阿奇）", "閣樓藏的信，放程聿懷門外或屏風旁", "蔣伯駕小劇場", "以撒小劇場＋舞臺中間的椅子"]}, "act11": {"加": ["火柴，結局火柴光（羌青瓷）"]}}/* PROPADD:END */;
  var PREP_VERB = '(?:準備|負責|提供|保管|攜帶|帶上|帶來|帶入|帶|拿出|拿|發放|發給|發|給出|交給|收回|佈置|布置|擺放|放置|擺|放|操作|控制|持有|手持|出示)';
  var propHooked = false;

  function roleNames() {
    var out = [];
    Array.prototype.forEach.call(document.querySelectorAll('.roles button[data-r]'), function (b) {
      var r = (b.getAttribute('data-r') || '').trim();
      if (r && out.indexOf(r) < 0) out.push(r);
    });
    return out;
  }
  function roleColor(name) {
    var cards = document.querySelectorAll('.card[data-r]');
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].getAttribute('data-r') !== name) continue;
      var c = cards[i].style.getPropertyValue('--c');
      if (c) return { c: c.trim(), ct: (cards[i].style.getPropertyValue('--ct') || '').trim() };
    }
    return null;
  }
  function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  function propOwners(text, roles) {
    var t = (text || '').replace(/\s+/g, '');
    var hit = [];
    roles.forEach(function (r) {
      var R = escRe(r);
      var res = [
        new RegExp('[（(【\\[]' + '[^）)】\\]]{0,6}' + R + '[^）)】\\]]{0,8}[）)】\\]]'),   // （梵音準備）（梵音）【梵音】
        new RegExp('(?:由|請|給|交由|讓)' + R),                                               // 由梵音…
        new RegExp(R + '(?:[、,，和與及&＆／/]' + '[^\\s，,。；;：:]{1,6}){0,3}(?:自己|親自|本人|先|提前|會|要|來|去)?' + PREP_VERB),   // 梵音準備／梵音、蘭辭負責／奧丁自己拿著
        new RegExp(PREP_VERB + '(?:人|者|角色)?[：:]\\s*[^；;。]*' + R),                      // 準備：梵音
        new RegExp('^' + R + '[：:]')                                                         // 梵音：xxx
      ];
      if (res.some(function (re) { return re.test(t); })) hit.push(r);
    });
    return hit;
  }
  function propRoots() {
    var out = [];
    Array.prototype.forEach.call(document.querySelectorAll('ul.items, ul.props-list:not(.rooms-list)'), function (ul) {
      var h = ul.previousElementSibling;
      var isProp = ul.closest('.sum-props, #p_props') ||
        (h && /^H[2-4]$/.test(h.tagName) && /道具/.test(h.textContent || '')) ||
        (ul.parentElement && ul.parentElement.classList.contains('rm') && /道具/.test(ul.parentElement.textContent || ''));
      if (isProp) out.push(ul);
    });
    return out;
  }
  function propListIn(pane) {
    var ul = pane.querySelector('.sum-props ul.items, .sum-props ul.props-list:not(.rooms-list)');
    if (ul) return ul;
    var hs = pane.querySelectorAll('h2,h3,h4');
    for (var i = 0; i < hs.length; i++) {
      if (hs[i].textContent.indexOf('道具') < 0) continue;
      var n = hs[i].nextElementSibling;
      if (n && n.tagName === 'UL' && (n.classList.contains('items') || n.classList.contains('props-list'))) return n;
      ul = document.createElement('ul');
      ul.className = 'items';
      if (n && n.classList && n.classList.contains('mu') && /沒有明寫/.test(n.textContent)) n.parentNode.replaceChild(ul, n);
      else hs[i].parentNode.insertBefore(ul, hs[i].nextSibling);
      return ul;
    }
    return null;
  }
  function applyPropAdd() {
    if (!PROPADD) return;
    Object.keys(PROPADD).forEach(function (key) {
      var cfg = PROPADD[key] || {};
      var pane = document.getElementById('p_' + key);
      if (!pane || pane.hasAttribute('data-lm-propadd')) return;
      pane.setAttribute('data-lm-propadd', '');
      var ul = propListIn(pane);
      if (!ul) return;
      var who = cfg['負責'] || {};
      Object.keys(who).forEach(function (needle) {
        Array.prototype.forEach.call(ul.querySelectorAll('li'), function (li) {
          if (li.classList.contains('g') || li.hasAttribute('data-r') || li.querySelector('.lm-prop-who')) return;
          if (li.textContent.indexOf(needle) < 0) return;
          var sp = document.createElement('span');
          sp.className = 'lm-prop-who';
          sp.textContent = '（' + who[needle] + '）';
          li.appendChild(sp);
        });
      });
      var add = cfg['加'] || [];
      if (!add.length) return;
      var g = document.createElement('li');
      g.className = 'g lm-prop-add';
      g.textContent = '劇本內文補充';
      ul.appendChild(g);
      add.forEach(function (t) {
        var li = document.createElement('li');
        li.className = 'lm-prop-add';
        li.textContent = t;
        ul.appendChild(li);
      });
    });
  }
  function markPropOwners() {
    applyPropAdd();
    if (!PROPOWN) return;
    var roles = roleNames();
    if (!roles.length) return;
    propRoots().forEach(function (ul) {
      var groupOwners = [];
      Array.prototype.forEach.call(ul.children, function (li) {
        if (li.tagName !== 'LI') return;
        if (li.classList.contains('g')) {
          groupOwners = propOwners(li.textContent, roles);
          return;
        }
        if (li.hasAttribute('data-r') && !li.hasAttribute('data-lm-prop')) return; // 頁面自己標的
        var sum = li.querySelector('summary');
        var own = propOwners(sum ? sum.textContent : li.textContent, roles);
        if (!own.length) own = groupOwners;
        if (!own.length) return;
        li.setAttribute('data-r', own.join('＋'));
        li.setAttribute('data-lm-prop', '');
        li.classList.add('lm-prop-own');
        var col = roleColor(own[0]);
        if (col) { li.style.setProperty('--c', col.c); if (col.ct) li.style.setProperty('--ct', col.ct); }
      });
    });
    applyPropMe();
    if (propHooked) return;
    propHooked = true;
    document.addEventListener('click', function (e) {
      var b = e.target && e.target.closest && e.target.closest('.roles button');
      if (b) setTimeout(applyPropMe, 0);
    });
  }
  function applyPropMe() {
    var on = document.querySelector('.roles button.on');
    var me = on ? on.getAttribute('data-r') || '' : '';
    Array.prototype.forEach.call(document.querySelectorAll('li[data-lm-prop]'), function (li) {
      var parts = (li.getAttribute('data-r') || '').split(/[＋+]/).filter(Boolean);
      var mine = !!me && parts.indexOf(me) >= 0;
      li.classList.toggle('me', mine);
      li.classList.toggle('dim', !!me && !mine);
      if (mine) {
        var col = roleColor(me);
        if (col) { li.style.setProperty('--c', col.c); if (col.ct) li.style.setProperty('--ct', col.ct); }
      }
    });
  }
  function injectPropStyles() {
    if (document.getElementById('lm-prop-style')) return;
    var st = document.createElement('style');
    st.id = 'lm-prop-style';
    st.textContent = [
    '.lm-prop-who{font-weight:600;white-space:nowrap}',
    'li.lm-prop-own{list-style:none;margin:0 0 6px;padding:6px 10px;border:1px solid var(--bb,#EBD3DB);border-left:5px solid var(--c);border-radius:6px;background:var(--ct,transparent);transition:background .15s,border-color .15s,opacity .15s}',
    'li.lm-prop-own.me{background:linear-gradient(180deg,color-mix(in srgb,var(--c) 20%,#fff) 0%,color-mix(in srgb,var(--c) 42%,#fff) 100%);border:2px solid var(--c);border-left-width:6px;padding:5px 9px;font-weight:700;color:#2A1B21;opacity:1;transform:translateY(-2px);box-shadow:inset 0 1px 0 rgba(255,255,255,.85),0 3px 0 color-mix(in srgb,var(--c) 62%,#5a3a46),0 8px 16px rgba(80,40,55,.22)}',
    'li.lm-prop-own.dim{opacity:.55}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(st);
  }

  var tries = 0;
  function tick() {
    if (document.querySelector('.roles button[data-r]') && document.querySelector('section.pane')) {
      injectPropStyles();
      markPropOwners();
      return;
    }
    if (++tries < 600) setTimeout(tick, 500);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', tick); else tick();
  window.addEventListener('pageshow', function () { tries = 0; tick(); });
})();
