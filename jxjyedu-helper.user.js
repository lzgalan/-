// ==UserScript==
// @name         河南专技培训(jxjyedu) 课程倍速 + 自动连播 + 进度同步
// @namespace    https://www.jxjyedu.org.cn/
// @version      2.0.0
// @description  课程视频最高 2x 倍速，按视频实际前进进度同步学习时长，自动播放、播完自动切换下一章
// @author       local
// @match        https://www.jxjyedu.org.cn/*
// @match        https://jxjyedu.org.cn/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  var STORE_RATE = 'jxjy_helper_rate_v1';
  var STORE_AUTO = 'jxjy_helper_auto_v1';
  var MIN_RATE = 0.25;
  var MAX_RATE = 2;              // 按需求限制最高 2x
  var DEFAULT_RATE = 2;
  var TICK_MS = 400;
  var GESTURE_WINDOW_MS = 1500;
  var MAX_PROGRESS_TRIES = 4;    // 章节结束时最多补进度尝试次数

  // ---------- 设置读写 ----------
  function clampRate(value) {
    if (value === null || value === undefined || value === '') return null;
    var v = Number(value);
    if (!isFinite(v)) return null;
    if (v < MIN_RATE) v = MIN_RATE;
    if (v > MAX_RATE) v = MAX_RATE;
    return Math.round(v * 100) / 100;
  }
  function loadRate() {
    try {
      var raw = Number(localStorage.getItem(STORE_RATE));
      var v = clampRate(raw);
      if (v != null) {
        if (raw !== v) saveSetting(STORE_RATE, v); // 旧版本保存过的 >2x 值降回 2x
        return v;
      }
    } catch (e) { /* ignore */ }
    return DEFAULT_RATE;
  }
  function loadAuto() {
    try {
      var s = localStorage.getItem(STORE_AUTO);
      if (s === '0') return false;
      if (s === '1') return true;
    } catch (e) { /* ignore */ }
    return true;
  }
  function saveSetting(key, value) {
    try { localStorage.setItem(key, String(value)); } catch (e) { /* ignore */ }
  }

  var state = { rate: loadRate(), auto: loadAuto() };

  // ---------- 在页面上下文里接管 #video 的 playbackRate / currentTime ----------
  // 1) 站点 counter() 每秒执行 video.playbackRate = 1，这里让所有与设定不一致的赋值失效。
  // 2) 站点 counter() 在 (当前时间 - 上次记录时间) > 2 时执行 video.currentTime = 上次记录时间
  //    （高倍速下每秒前进 >2 秒会被不断拉回），这里拦截向后的脚本赋值。
  var mediaProto = window.HTMLMediaElement ? window.HTMLMediaElement.prototype : null;
  var nativeRateDesc = mediaProto ? Object.getOwnPropertyDescriptor(mediaProto, 'playbackRate') : null;
  var nativeDefaultRateDesc = mediaProto ? Object.getOwnPropertyDescriptor(mediaProto, 'defaultPlaybackRate') : null;
  var nativeCurrentTimeDesc = mediaProto ? Object.getOwnPropertyDescriptor(mediaProto, 'currentTime') : null;

  function isTargetMedia(el) {
    return !!(el && el.tagName === 'VIDEO' && el.id === 'video');
  }

  if (mediaProto && nativeRateDesc && nativeRateDesc.get && nativeRateDesc.set && nativeRateDesc.configurable) {
    try {
      Object.defineProperty(mediaProto, 'playbackRate', {
        configurable: true,
        enumerable: nativeRateDesc.enumerable,
        get: function () {
          if (isTargetMedia(this)) return state.rate;
          return nativeRateDesc.get.call(this);
        },
        set: function (value) {
          if (isTargetMedia(this)) {
            if (Number(value) === state.rate) nativeRateDesc.set.call(this, state.rate);
            return;
          }
          nativeRateDesc.set.call(this, value);
        }
      });
    } catch (e) { /* ignore */ }
  }

  if (mediaProto && nativeCurrentTimeDesc && nativeCurrentTimeDesc.get && nativeCurrentTimeDesc.set && nativeCurrentTimeDesc.configurable) {
    try {
      Object.defineProperty(mediaProto, 'currentTime', {
        configurable: true,
        enumerable: nativeCurrentTimeDesc.enumerable,
        get: function () {
          return nativeCurrentTimeDesc.get.call(this);
        },
        set: function (value) {
          if (isTargetMedia(this)) {
            var real = nativeCurrentTimeDesc.get.call(this);
            var target = Number(value);
            if (isFinite(target) && target < real - 0.25) return; // 拦截站点的防拖台回退
          }
          nativeCurrentTimeDesc.set.call(this, value);
        }
      });
    } catch (e) { /* ignore */ }
  }

  // ---------- 运行时状态 ----------
  var boundVideo = null;
  var userPaused = false;
  var mutedByFallback = false;
  var pendingPlay = false;
  var lastGestureAt = 0;

  // 学习时长（studylong）同步状态
  var studyCarry = 0;            // 不足 1 秒的小数进位
  var lastMediaTime = null;      // 上一次统计时视频所在的秒数
  var lastSyncWall = 0;          // 上一次统计时的墙钟时间
  var saveInFlight = 0;          // 正在进行的 /wx/mp/CourseStudy 请求数
  var saveSeq = 0;               // CourseStudy 请求序号
  var nativePlayChapter = null;  // 站点原始 playChapter
  var blockChapterSwitch = false;// 章节结束同步期间临时拦截站点/用户的切章
  var endedFinalizing = false;   // 正在收尾：补报进度、等待服务端返回 100%
  var finalizeDone = false;      // 当前章节结束收尾已完成（避免重复触发）
  var endedAttempts = 0;         // 补进度尝试次数

  // 面板元素
  var panel = null;
  var statusEl = null;
  var rateButtons = [];
  var customInput = null;
  var autoBtn = null;
  var nextBtn = null;
  var collapseBtn = null;
  var lastStatusText = '';

  function nowMs() {
    try { return (window.performance && performance.now) ? performance.now() : Date.now(); } catch (e) { return Date.now(); }
  }

  function getMediaTime(v) {
    try { return nativeCurrentTimeDesc ? nativeCurrentTimeDesc.get.call(v) : v.currentTime; } catch (e) { return v.currentTime; }
  }
  function getRealRate(v) {
    try { return nativeRateDesc ? nativeRateDesc.get.call(v) : v.playbackRate; } catch (e) { return v.playbackRate; }
  }

  function enforceRate() {
    var v = boundVideo;
    if (!v || !nativeRateDesc || !nativeRateDesc.get || !nativeRateDesc.set) return;
    try {
      if (nativeRateDesc.get.call(v) !== state.rate) nativeRateDesc.set.call(v, state.rate);
      if (nativeDefaultRateDesc && nativeDefaultRateDesc.get && nativeDefaultRateDesc.set &&
          nativeDefaultRateDesc.get.call(v) !== state.rate) {
        nativeDefaultRateDesc.set.call(v, state.rate);
      }
    } catch (e) { /* ignore */ }
  }

  // ---------- 进度同步：studyLong 按视频实际前进秒数累计 ----------
  // 原来的站点是 counter() 每秒 studylong++（真实时间 1x），倍速后视频前进 N 秒但 studylong 只 +1。
  // 现在把站点 counter 置为空操作，改由本脚本按“视频实际前进的秒数”累计 studylong（≤2x）。
  function creditStudy(delta) {
    if (!(delta > 0) || !isFinite(delta)) return;
    studyCarry += delta;
    var add = Math.floor(studyCarry + 1e-6);
    if (add > 0) {
      studyCarry -= add;
      window.studylong = (Number(window.studylong) || 0) + add;
    }
  }

  function syncStudy(forceTail) {
    var v = boundVideo;
    if (!v) return;
    var ct = getMediaTime(v);
    var now = nowMs();
    if (lastMediaTime == null) {
      lastMediaTime = ct;
      lastSyncWall = now;
      return;
    }
    var dtWall = Math.max(0, (now - lastSyncWall) / 1000);
    lastSyncWall = now;
    var playing = !v.paused && !v.ended;
    if (!playing && !forceTail) {
      lastMediaTime = ct;
      return;
    }
    var delta = ct - lastMediaTime;
    lastMediaTime = ct;
    if (!(delta > 0)) return;
    // 用户通过原生控件向前拖动进度条时 currentTime 会跳变，这部分按未观看处理，不补学习时长
    var cap = Math.max(0.5, dtWall * Math.max(state.rate, 1) * 1.6 + 0.6);
    if (delta > cap) return;
    creditStudy(delta);
  }

  function resetStudyBaseline() {
    var v = boundVideo;
    lastMediaTime = v ? getMediaTime(v) : null;
    lastSyncWall = nowMs();
  }

  // ---------- 页面钩子：接管 counter / 记录心跳 / 控制切章 ----------
  function installPageHooks() {
    // 1) 监听 XMLHttpRequest，记录 /wx/mp/CourseStudy 心跳是否在途
    try {
      var XHR = window.XMLHttpRequest;
      if (XHR && XHR.prototype && !XHR.prototype.__jxjyStudyTracked) {
        var proto = XHR.prototype;
        var origOpen = proto.open;
        var origSend = proto.send;
        proto.open = function (method, url) {
          this.__jxjyStudyUrl = String(url || '');
          return origOpen.apply(this, arguments);
        };
        proto.send = function () {
          if (this.__jxjyStudyUrl && this.__jxjyStudyUrl.indexOf('/wx/mp/CourseStudy') >= 0) {
            saveInFlight++;
            saveSeq++;
            if (!this.__jxjyStudyHooked) {
              this.__jxjyStudyHooked = true;
              this.addEventListener('loadend', function () {
                saveInFlight = Math.max(0, saveInFlight - 1);
              });
            }
          }
          return origSend.apply(this, arguments);
        };
        proto.__jxjyStudyTracked = true;
      }
    } catch (e) { /* ignore */ }

    // 2) 停用站点原来的 counter：它每秒只 +1，还会回退进度和把倍速归 1
    try {
      if (window.counterHandler) {
        clearInterval(window.counterHandler);
        window.counterHandler = null;
      }
      window.counter = function () {};
    } catch (e) { /* ignore */ }

    // 3) 包装 playChapter：章节结束后的同步收尾期间，拦截站点 ended 处理器触发的自动切章
    try {
      if (typeof window.playChapter === 'function' && !window.playChapter.__jxjyWrapped) {
        nativePlayChapter = window.playChapter;
        var wrapped = function (c) {
          if (blockChapterSwitch) return;
          return nativePlayChapter.apply(this, arguments);
        };
        wrapped.__jxjyWrapped = true;
        window.playChapter = wrapped;
      }
    } catch (e) { /* ignore */ }
  }

  function hasBlockingMask() {
    try { return !!document.querySelector('.study-confirm-mask'); } catch (e) { return false; }
  }

  function tryPlay(v) {
    if (!state.auto || !v) return;
    if (v.ended || !v.paused) return;
    if (pendingPlay || userPaused) return;
    if (v.error) return;
    if (!v.currentSrc && !v.src) return;
    if (hasBlockingMask()) return;
    if (mutedByFallback && !v.muted) {
      try { v.muted = true; } catch (e) { /* ignore */ }
    }
    var p;
    try { p = v.play(); } catch (e) { return; }
    if (!p || typeof p.then !== 'function') return;
    pendingPlay = true;
    p.then(function () {
      pendingPlay = false;
      enforceRate();
    }, function (err) {
      pendingPlay = false;
      // 有声自动播放被浏览器拦截：静音先播，之后用户点击/按键再恢复声音
      if (err && err.name === 'NotAllowedError' && !v.muted) {
        mutedByFallback = true;
        try { v.muted = true; } catch (e) { /* ignore */ }
        var p2;
        try { p2 = v.play(); } catch (e) { return; }
        if (p2 && typeof p2.then === 'function') {
          pendingPlay = true;
          p2.then(function () { pendingPlay = false; enforceRate(); }, function () { pendingPlay = false; });
        }
      }
    });
  }

  function onSourceChange() {
    userPaused = false;
    pendingPlay = false;
    endedFinalizing = false;
    finalizeDone = false;
    endedAttempts = 0;
    blockChapterSwitch = false;
    studyCarry = 0;
    lastMediaTime = null;
    lastSyncWall = nowMs();
    enforceRate();
  }

  function bindVideo(v) {
    if (boundVideo === v) return;
    boundVideo = v;
    userPaused = false;
    mutedByFallback = false;
    pendingPlay = false;
    endedFinalizing = false;
    finalizeDone = false;
    endedAttempts = 0;
    blockChapterSwitch = false;
    studyCarry = 0;
    lastMediaTime = null;
    lastSyncWall = nowMs();

    v.addEventListener('ratechange', function () {
      // 兜底：有东西绕过 setter 改了真实倍速时拉回来
      try {
        if (nativeRateDesc && nativeRateDesc.get && nativeRateDesc.set &&
            nativeRateDesc.get.call(v) !== state.rate) {
          nativeRateDesc.set.call(v, state.rate);
        }
      } catch (e) { /* ignore */ }
    });
    v.addEventListener('loadstart', function () {
      onSourceChange();
      updatePanel();
    });
    v.addEventListener('loadedmetadata', function () {
      userPaused = false;
      pendingPlay = false;
      enforceRate();
      resetStudyBaseline();
      tryPlay(v);
      updatePanel();
    });
    v.addEventListener('canplay', function () {
      enforceRate();
      tryPlay(v);
      updatePanel();
    });
    v.addEventListener('playing', function () {
      enforceRate();
      resetStudyBaseline();
      updatePanel();
    });
    v.addEventListener('play', function () {
      userPaused = false;
      resetStudyBaseline();
      updatePanel();
    });
    v.addEventListener('pause', function () {
      // 用户点击/按键后 1.5s 内发生的暂停，视为用户主动暂停，不强行续播
      if (Date.now() - lastGestureAt < GESTURE_WINDOW_MS) userPaused = true;
      syncStudy();
      updatePanel();
    });
    v.addEventListener('seeking', function () {
      lastMediaTime = null;
      lastSyncWall = nowMs();
    });
    v.addEventListener('seeked', function () {
      resetStudyBaseline();
    });
    v.addEventListener('volumechange', function () {
      if (!v.muted) mutedByFallback = false;
      updatePanel();
    });
    v.addEventListener('ended', function () {
      blockChapterSwitch = true; // 先挡住宿站点自带的 ended 自动切章
      if (state.auto) {
        onEndedFinalize();
      } else {
        endedFinalizing = false;
        window.setTimeout(function () {
          if (!endedFinalizing && boundVideo && boundVideo.ended) blockChapterSwitch = false;
        }, 250);
      }
      updatePanel();
    });

    enforceRate();
    resetStudyBaseline();
    tryPlay(v);
  }

  // ---------- 章节与自动下一章 ----------
  function getItems() {
    try { return Array.prototype.slice.call(document.querySelectorAll('.catalog .catalog_text')); } catch (e) { return []; }
  }
  function getCurrentItem() {
    try {
      var active = document.querySelector('.catalog .catalog_text .title.active');
      if (active && active.closest) return active.closest('.catalog_text');
    } catch (e) { /* ignore */ }
    return null;
  }
  function getNextItem() {
    var items = getItems();
    var cur = getCurrentItem();
    if (!cur) return null;
    var i = items.indexOf(cur);
    return i >= 0 && i + 1 < items.length ? items[i + 1] : null;
  }
  function getSerialOf(item) {
    if (!item) return null;
    var s = item.getAttribute('chapter');
    if (s != null && s !== '') return s;
    if (item.id && item.id.indexOf('chapter') === 0) return item.id.slice(7);
    return null;
  }
  function getCurrentSerial() {
    var s = getSerialOf(getCurrentItem());
    if (s != null) return s;
    try {
      if (window.chapter != null && window.chapter !== '') return String(window.chapter);
    } catch (e) { /* ignore */ }
    return null;
  }
  function getProgressPercent() {
    var serial = getCurrentSerial();
    if (serial == null) return null;
    var el = document.getElementById('progress' + serial);
    if (!el) return null;
    var n = parseFloat(String(el.textContent || '').replace(/[^0-9.]/g, ''));
    return isFinite(n) ? n : null;
  }

  function startChapter(serial) {
    if (serial == null) return;
    if (typeof nativePlayChapter === 'function') {
      try { nativePlayChapter.call(window, serial); return; } catch (e) { /* fall through */ }
    }
    var item = document.getElementById('chapter' + serial);
    if (item) {
      try { item.click(); } catch (e) { /* ignore */ }
    }
  }

  function goNext() {
    if (endedFinalizing) return;
    var next = getNextItem();
    if (!next) return;
    var serial = getSerialOf(next);
    if (serial == null) return;
    blockChapterSwitch = false;
    userPaused = false;
    startChapter(serial);
    window.setTimeout(function () {
      enforceRate();
      tryPlay(boundVideo);
    }, 200);
  }

  // 章节已播完：把剩余时长落账 -> 主动调用站点 save() -> 根据服务端返回的 progress 决定是否已 100%
  function onEndedFinalize() {
    if (endedFinalizing || finalizeDone || !state.auto) return;
    endedFinalizing = true;
    blockChapterSwitch = true;
    endedAttempts = 0;
    syncStudy(true); // 把最后一次 tick 之后到视频结尾的时长也计入 studylong
    updatePanel();
    flushAndWait(afterFlush);
  }

  function flushAndWait(callback) {
    var waited = 0;
    function waitIdle() {
      if (!endedFinalizing) return;
      if (saveInFlight > 0 && waited < 10000) {
        waited += 80;
        window.setTimeout(waitIdle, 80);
        return;
      }
      var need = (Number(window.studylong) || 0) > 0;
      var beforeSeq = saveSeq;
      if (need) {
        try { window.save(); } catch (e) { /* ignore */ }
      }
      var t0 = Date.now();
      (function waitSent() {
        if (!endedFinalizing) return;
        var sent = saveSeq > beforeSeq;
        var elapsed = Date.now() - t0;
        if ((sent && saveInFlight === 0) || (!sent && elapsed > 300) || elapsed > 10000) {
          window.setTimeout(function () {
            if (endedFinalizing) callback();
          }, 120);
          return;
        }
        window.setTimeout(waitSent, 60);
      })();
    }
    waitIdle();
  }

  function afterFlush() {
    if (!endedFinalizing) return;
    var pct = getProgressPercent();
    if (pct != null && pct >= 100) {
      finishFinalize(true);
      return;
    }
    if (endedAttempts >= MAX_PROGRESS_TRIES) {
      finishFinalize(false);
      return;
    }
    var v = boundVideo;
    var dur = v && isFinite(v.duration) ? v.duration : 0;
    if (!(dur > 0)) {
      finishFinalize(false);
      return;
    }
    // 因取整/心跳边界/浮点误差，结束时服务端可能显示 99%；
    // 仅补足显示百分比对应的小缺口（单次上限 2% 时长），再让站点原 save() 上报一次
    var gapPct = 100 - (pct == null ? 0 : Math.max(0, pct));
    var addSec = Math.ceil(dur * gapPct / 100) + 1;
    var cap = Math.max(2, Math.ceil(dur * 0.02));
    if (addSec > cap) addSec = cap;
    if (addSec < 1) addSec = 1;
    window.studylong = (Number(window.studylong) || 0) + addSec;
    endedAttempts++;
    flushAndWait(afterFlush);
  }

  function finishFinalize(ok) {
    endedFinalizing = false;
    finalizeDone = true;
    blockChapterSwitch = false;
    var next = getNextItem();
    if (ok && next) {
      var serial = getSerialOf(next);
      if (serial != null) {
        startChapter(serial);
        updatePanel();
        return;
      }
    }
    updatePanel();
  }

  function onUserGesture(ev) {
    var inPanel = !!(panel && ev && ev.target && panel.contains(ev.target));
    if (!inPanel) lastGestureAt = Date.now();
    if (mutedByFallback && boundVideo) {
      mutedByFallback = false;
      try { boundVideo.muted = false; } catch (e) { /* ignore */ }
      if (boundVideo.paused && state.auto && !userPaused && !boundVideo.ended) tryPlay(boundVideo);
    }
  }

  // ---------- 状态检测主循环 ----------
  function tick() {
    var found = document.getElementById('video');
    if (found && found.tagName === 'VIDEO' && boundVideo !== found) bindVideo(found);

    var v = boundVideo;
    if (v) {
      enforceRate();
      if (!v.paused && !v.ended) {
        syncStudy();
        if (state.auto && isFinite(v.duration) && v.duration > 0 && !endedFinalizing) {
          var remain = v.duration - getMediaTime(v);
          var rr = getRealRate(v);
          var threshold = Math.max(2.5, (rr > 0 ? rr : state.rate) * 0.9 + 0.5);
          if (remain <= threshold) blockChapterSwitch = true;      // 到结尾前先挡住站点 ended 自动切章
          else if (remain > threshold + 0.8) blockChapterSwitch = false;
        }
      } else if (!endedFinalizing && !v.ended) {
        syncStudy(); // 暂停时只刷新基线
        blockChapterSwitch = false;
      }
      if (v.ended) {
        if (state.auto && !finalizeDone && !endedFinalizing) onEndedFinalize();
      } else if (state.auto && v.paused && !userPaused && !pendingPlay) {
        tryPlay(v);
      }
    }
    updatePanel();
  }

  // ---------- 悬浮面板 ----------
  function injectStyles() {
    if (document.getElementById('jxjy-helper-style')) return;
    var style = document.createElement('style');
    style.id = 'jxjy-helper-style';
    style.textContent = [
      '#jxjy-helper{position:fixed;right:16px;bottom:16px;z-index:2147483646;width:330px;max-width:calc(100vw - 24px);background:rgba(22,25,31,.94);color:#e9edf3;border:1px solid rgba(255,255,255,.14);border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.35);font:normal 12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;user-select:none;-webkit-user-select:none;}',
      '#jxjy-helper.jxh-collapsed{width:auto;}',
      '#jxjy-helper.jxh-collapsed .jxh-body{display:none;}',
      '#jxjy-helper .jxh-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px 8px 12px;}',
      '#jxjy-helper .jxh-title{font-weight:700;font-size:13px;color:#fff;white-space:nowrap;}',
      '#jxjy-helper .jxh-body{padding:0 12px 10px;}',
      '#jxjy-helper .jxh-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:7px;}',
      '#jxjy-helper .jxh-label{color:#9fb0c6;font-size:12px;}',
      '#jxjy-helper .jxh-status{color:#9fe0b0;font-size:12px;line-height:1.5;word-break:break-all;}',
      '#jxjy-helper .jxh-note{color:#8fa3bb;font-size:11px;line-height:1.45;margin-top:2px;}',
      '#jxjy-helper button{appearance:none;-webkit-appearance:none;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.07);color:#dfe7f1;border-radius:6px;padding:3px 7px;font-family:inherit;font-size:12px;font-weight:600;line-height:1.4;cursor:pointer;min-width:0;margin:0;text-align:center;box-shadow:none;text-shadow:none;}',
      '#jxjy-helper button:hover{background:rgba(255,255,255,.14);}',
      '#jxjy-helper button.jxh-active{background:#2f6fed;border-color:#2f6fed;color:#fff;}',
      '#jxjy-helper button.jxh-on{background:#1f8f4d;border-color:#1f8f4d;color:#fff;}',
      '#jxjy-helper button.jxh-collapse{padding:1px 6px;font-weight:500;color:#aebdd1;}',
      '#jxjy-helper button:disabled{opacity:.4;cursor:not-allowed;}',
      '#jxjy-helper #jxh-custom{width:58px;height:auto;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.16);border-radius:6px;color:#fff;padding:3px 5px;font-family:inherit;font-size:12px;line-height:1.4;outline:none;box-sizing:border-box;margin:0;}',
      '#jxjy-helper #jxh-custom:focus{border-color:#2f6fed;}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function setRate(next) {
    var v = clampRate(next);
    if (v == null) { updatePanel(); return; }
    state.rate = v;
    saveSetting(STORE_RATE, v);
    enforceRate();
    updatePanel();
  }

  function setAuto(on) {
    state.auto = !!on;
    saveSetting(STORE_AUTO, state.auto ? '1' : '0');
    if (state.auto) {
      userPaused = false;
      enforceRate();
      if (boundVideo && boundVideo.ended) {
        if (finalizeDone) finalizeDone = false;
        if (!endedFinalizing && (getNextItem() || (getProgressPercent() != null && getProgressPercent() < 100))) {
          onEndedFinalize();
        }
      } else {
        tryPlay(boundVideo);
      }
    }
    updatePanel();
  }

  function commitCustom() {
    if (!customInput) return;
    var v = clampRate(customInput.value);
    if (v == null) { customInput.value = state.rate; return; }
    setRate(v);
  }

  function createPanel() {
    if (panel || !document.body) return;
    injectStyles();
    panel = document.createElement('div');
    panel.id = 'jxjy-helper';
    panel.innerHTML = [
      '<div class="jxh-head"><span class="jxh-title">课程播放助手</span><button type="button" class="jxh-collapse" title="收起/展开面板">收起</button></div>',
      '<div class="jxh-body">',
      '  <div class="jxh-status" id="jxh-status">等待视频…</div>',
      '  <div class="jxh-note">进度同步：按视频实际前进累计学习时长（最高 2x）</div>',
      '  <div class="jxh-row"><span class="jxh-label">倍速</span>',
      '    <button type="button" class="jxh-rate" data-rate="1">1x</button>',
      '    <button type="button" class="jxh-rate" data-rate="1.25">1.25x</button>',
      '    <button type="button" class="jxh-rate" data-rate="1.5">1.5x</button>',
      '    <button type="button" class="jxh-rate" data-rate="2">2x</button>',
      '    <input type="number" id="jxh-custom" min="0.25" max="2" step="0.05" title="自定义倍速（0.25 - 2）">',
      '  </div>',
      '  <div class="jxh-row">',
      '    <button type="button" class="jxh-auto jxh-on" id="jxh-auto">自动连播：开</button>',
      '    <button type="button" class="jxh-next" id="jxh-next">下一章 ›</button>',
      '  </div>',
      '</div>'
    ].join('');
    document.body.appendChild(panel);

    statusEl = panel.querySelector('#jxh-status');
    rateButtons = Array.prototype.slice.call(panel.querySelectorAll('.jxh-rate'));
    customInput = panel.querySelector('#jxh-custom');
    autoBtn = panel.querySelector('#jxh-auto');
    nextBtn = panel.querySelector('#jxh-next');
    collapseBtn = panel.querySelector('.jxh-collapse');

    rateButtons.forEach(function (btn) {
      btn.addEventListener('click', function () { setRate(btn.getAttribute('data-rate')); });
    });
    customInput.addEventListener('change', commitCustom);
    customInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); commitCustom(); customInput.blur(); }
      if (e.key === 'Escape') { customInput.value = state.rate; customInput.blur(); }
    });
    autoBtn.addEventListener('click', function () { setAuto(!state.auto); });
    nextBtn.addEventListener('click', goNext);
    collapseBtn.addEventListener('click', function () {
      var collapsed = panel.classList.toggle('jxh-collapsed');
      collapseBtn.textContent = collapsed ? '展开' : '收起';
    });
    updatePanel();
  }

  function setStatusText(text) {
    if (!statusEl || text === lastStatusText) return;
    lastStatusText = text;
    statusEl.textContent = text;
  }

  function updatePanel() {
    if (!panel) return;
    var v = boundVideo;
    var items = getItems();
    var cur = getCurrentItem();
    var idx = cur ? items.indexOf(cur) : -1;
    var total = items.length;
    var ch = idx >= 0 ? ' · 第' + (idx + 1) + '/' + total + '章' : '';
    var text;
    if (!v) text = '等待视频…';
    else if (v.error) text = '视频加载失败';
    else if (v.ended) {
      var pct = getProgressPercent();
      var pctText = pct != null ? '（进度 ' + pct + '%）' : '';
      if (!state.auto) text = '本章已播完' + ch;
      else if (endedFinalizing) text = (getNextItem() ? '已播完，正在同步进度并切换下一章…' : '已播完，正在同步进度…') + ch;
      else if (finalizeDone) {
        if (getNextItem()) text = '本章未达 100%，未自动切章' + pctText;
        else if (pct != null && pct < 100) text = '本章已播完，进度 ' + pct + '%（未达到 100%）';
        else text = '全部章节播放完毕' + (total ? '（共' + total + '章）' : '');
      } else {
        text = '已播完，准备同步进度…' + ch;
      }
    } else if (!v.paused) {
      if (v.readyState < 3) text = '缓冲中…' + ch;
      else text = '播放中' + ch + (mutedByFallback ? ' · 静音（点页面恢复声音）' : '');
    } else if (userPaused) {
      text = '已手动暂停' + ch;
    } else if (state.auto) {
      text = '已暂停，自动恢复中…' + ch;
    } else {
      text = '已暂停' + ch;
    }
    setStatusText(text);

    rateButtons.forEach(function (btn) {
      var active = Math.abs(Number(btn.getAttribute('data-rate')) - state.rate) < 1e-9;
      btn.classList.toggle('jxh-active', active);
    });
    if (document.activeElement !== customInput) customInput.value = state.rate;
    autoBtn.textContent = '自动连播：' + (state.auto ? '开' : '关');
    autoBtn.classList.toggle('jxh-on', state.auto);
    nextBtn.disabled = !getNextItem() || endedFinalizing;
  }

  function init() {
    installPageHooks();
    createPanel();
    ['pointerdown', 'mousedown', 'touchstart', 'keydown'].forEach(function (type) {
      window.addEventListener(type, onUserGesture, true);
    });
    window.setInterval(tick, TICK_MS);
    tick();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
