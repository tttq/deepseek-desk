/* DeepSeek 工作台 — 本地 Agent 工作模式
 * 悬浮面板：选择工作目录、文件树、执行日志
 * 指令协议（即 AI 的 function call 机制）：AI 回复中的 ```workspace {"ops":[...]} ```
 * 代码块会被自动执行（文件增删改查 / 搜索 / 命令执行），执行结果自动回传给 AI，
 * 形成「AI ↔ 本地系统」的 Agent 工作循环。
 */
(function () {
  'use strict';
  // 只在顶层页面运行：避免注入到 DeepSeek 页面内嵌的 iframe 造成重复面板
  if (window.top !== window.self) return;
  if (window.__DS_WORKSPACE_UI__) return;
  window.__DS_WORKSPACE_UI__ = true;

  var invoke = null;
  try { invoke = window.__TAURI__.core.invoke; } catch (e) {}
  if (!invoke) return;

  /* IPC 安全令牌：Rust 启动时经初始化脚本注入，读取后立即删除全局属性，
   * 远程页面自身的 JS 无法再拿到，从而无法直接调用 fs_exec 等敏感命令 */
  var TOKEN = '';
  try {
    TOKEN = window.__DS_T__ || '';
    delete window.__DS_T__;
  } catch (e) {}
  // 统一带 token 的调用封装
  function ipc(name, args) {
    args = args || {};
    args.token = TOKEN;
    return invoke(name, args);
  }

  /* ---------- 常量与状态 ---------- */
  var LS = {
    pos: 'dsw_pos', ws: 'dsw_ws', auto: 'dsw_auto', confirm: 'dsw_confirm',
    collapsed: 'dsw_collapsed', filesOpen: 'dsw_files_open',
    confirmExec: 'dsw_confirm_exec', workMode: 'dsw_workmode',
    preview: 'dsw_preview'
  };
  function lsGet(k, d) { try { var v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }

  var state = {
    workspace: null,
    autoSend: lsGet(LS.auto, '1') === '1',
    confirmDanger: lsGet(LS.confirm, '1') === '1',
    confirmExec: lsGet(LS.confirmExec, '0') === '1',
    workMode: lsGet(LS.workMode, '0') === '1', // 工作模式总开关：开启期间 AI 指令块始终自动执行
    previewWrite: lsGet(LS.preview, '1') === '1', // write/edit 覆盖已有文件前弹 diff 预览
    sending: false
  };

  /* ---------- Agent 自动续行状态 ----------
   * 问题：执行结果回传后，AI 若只回复文字不含指令块，循环就断了。
   * 方案：网络层拦截 AI 流式响应 → 检测指令块 → 无指令块时自动催促继续。
   */
  var agentRound = 0;          // 当前续行轮数（有指令块时归零，无指令块时递增）
  var MAX_ROUNDS = 30;         // 最大连续续行轮数（防无限循环）
  var awaitAI = false;        // 正在等待 AI 响应（已发送消息，等待回复）
  var streamCmdCount = 0;     // 本轮流式响应中检测到的指令块数
  var awaitFallback = null;   // stop 按钮兜底定时器（fetch 拦截失败时用）
  var awaitCheck = null;      // 响应结束后等 DOM 扫描的延迟定时器

  /* ---------- 工具 ---------- */
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtSize(n) {
    if (n == null) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }
  function now() {
    var d = new Date();
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
  }
  function strErr(err) {
    if (typeof err === 'string') return err;
    if (err && err.message) return String(err.message);
    try { return JSON.stringify(err); } catch (e) { return String(err); }
  }

  /* ---------- 样式（贴合 DeepSeek 浅色设计语言：白底 + 品牌蓝 #4D6BFE；自动跟随网页深色模式） ---------- */
  var CSS = [
    /* 悬浮球：品牌蓝 + 终端提示符图标，悬浮微动效 */
    '#ds-work-ball{position:fixed;right:16px;bottom:96px;z-index:2147483000;width:44px;height:44px;border-radius:50%;background:#4d6bfe;color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 6px 20px rgba(77,107,254,.45);user-select:none;transition:transform .15s ease,box-shadow .15s ease}',
    '#ds-work-ball:hover{transform:translateY(-2px);box-shadow:0 10px 26px rgba(77,107,254,.55)}',
    '#ds-work-ball:active{transform:translateY(0)}',
    '#ds-work-ball svg{width:22px;height:22px;display:block}',
    /* 面板：CSS 变量双主题 */
    '#ds-work-panel{--bg:#fff;--bg2:#f6f7f9;--bg3:#e8eaee;--border:#e4e6eb;--text:#26272a;--text2:#74767c;--blue:#4d6bfe;--blue-h:#3d5bf5;--blue-bg:#eef1fe;--ok:#177a4d;--err:#d93a3f;--err-bg:#fdf0f0;--err-bd:#f6d7d8;--hover:#f3f5f9;position:fixed;top:64px;right:16px;z-index:2147483000;width:324px;max-height:74vh;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:14px;box-shadow:0 12px 48px rgba(31,35,41,.14),0 2px 8px rgba(31,35,41,.06);display:flex;flex-direction:column;overflow:hidden;font:12px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}',
    '#ds-work-panel.dark{--bg:#1f2023;--bg2:#18191c;--bg3:#2b2c31;--border:#333539;--text:#e4e5e7;--text2:#9a9ca1;--blue:#5d7bff;--blue-h:#4d6bfe;--blue-bg:#262d4a;--ok:#57c288;--err:#f0716f;--err-bg:#2d2020;--err-bd:#4a2c2d;--hover:#26272b;box-shadow:0 12px 48px rgba(0,0,0,.5)}',
    '#ds-work-panel *{box-sizing:border-box;margin:0;padding:0}',
    /* 头部：品牌蓝圆点 + 可拖拽 */
    '.dsw-head{display:flex;align-items:center;gap:8px;padding:10px 12px;background:var(--bg);cursor:move;border-bottom:1px solid var(--border);user-select:none;flex:none}',
    '.dsw-logo{width:8px;height:8px;border-radius:50%;background:var(--blue);box-shadow:0 0 0 3px var(--blue-bg);flex:none}',
    '.dsw-head .dsw-title{flex:1;font-size:13px;font-weight:600;letter-spacing:.2px}',
    '.dsw-min{cursor:pointer;background:none;border:none;color:var(--text2);font-size:14px;padding:2px 6px;line-height:1;border-radius:6px}',
    '.dsw-min:hover{color:var(--text);background:var(--hover)}',
    /* 区块 */
    '.dsw-body{display:flex;flex-direction:column;min-height:0;overflow:hidden}',
    '.dsw-sec{padding:10px 12px;border-bottom:1px solid var(--border);flex:none}',
    '.dsw-pathrow{display:flex;align-items:center;gap:6px}',
    '.dsw-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--blue);font-size:11px;direction:ltr}',
    '.dsw-path.none{color:var(--text2)}',
    /* 按钮：次要=浅灰描边，主=品牌蓝 */
    '.dsw-btn{background:var(--bg2);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:5px 10px;cursor:pointer;font-size:11px;white-space:nowrap;font-weight:500;transition:background .12s,border-color .12s,color .12s}',
    '.dsw-btn:hover{background:var(--hover);border-color:var(--blue);color:var(--blue)}',
    '.dsw-btn.primary{background:var(--blue);border-color:var(--blue);color:#fff}',
    '.dsw-btn.primary:hover{background:var(--blue-h);border-color:var(--blue-h);color:#fff}',
    '.dsw-btn.stop{background:var(--err);border-color:var(--err);color:#fff}',
    '.dsw-btn.stop:hover{filter:brightness(.92);color:#fff}',
    '.dsw-btnrow{display:flex;gap:6px;margin-top:9px;flex-wrap:wrap}',
    /* 开关 */
    '.dsw-toggles{display:flex;gap:12px;font-size:11px;color:var(--text2);margin-top:10px;flex-wrap:wrap}',
    '.dsw-toggles label{display:flex;align-items:center;gap:4px;cursor:pointer;transition:color .12s}',
    '.dsw-toggles label:hover{color:var(--text)}',
    '.dsw-toggles input{accent-color:var(--blue);width:13px;height:13px;cursor:pointer;margin:0}',
    /* 文件树 */
    '.dsw-files{display:none;max-height:210px;overflow:auto;padding:4px 6px;border-bottom:1px solid var(--border);background:var(--bg2);flex:none}',
    '.dsw-files.open{display:block}',
    '.dsw-fitem{padding:3px 8px;border-radius:6px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text);font-size:11px;transition:background .1s,color .1s}',
    '.dsw-fitem:hover{background:var(--blue-bg);color:var(--blue)}',
    '.dsw-fitem .dsw-arrow{display:inline-block;width:12px;color:var(--text2);font-size:10px}',
    '.dsw-empty{color:var(--text2);padding:6px;font-size:11px}',
    /* 日志 */
    '.dsw-log{flex:1;min-height:64px;max-height:240px;overflow:auto;padding:8px 10px;background:var(--bg)}',
    '.dsw-litem{margin-bottom:5px;padding:5px 8px;border-radius:8px;background:var(--bg2);font-size:11px;word-break:break-all;white-space:pre-wrap;border:1px solid transparent}',
    '.dsw-litem .t{color:var(--text2);margin-right:6px;font-size:10px;font-variant-numeric:tabular-nums}',
    '.dsw-litem.ok{color:var(--ok)}',
    '.dsw-litem.err{color:var(--err);background:var(--err-bg);border-color:var(--err-bd)}',
    '.dsw-litem.info{color:var(--blue)}',
    '.dsw-litem .dsw-btn{margin:5px 8px 0 0;font-size:10px;padding:2px 8px}',
    /* 滚动条 */
    '#ds-work-panel ::-webkit-scrollbar{width:8px;height:8px}',
    '#ds-work-panel ::-webkit-scrollbar-thumb{background:var(--bg3);border-radius:4px;border:2px solid var(--bg)}',
    '#ds-work-panel ::-webkit-scrollbar-thumb:hover{background:var(--text2)}',
    '#ds-work-panel ::-webkit-scrollbar-track{background:transparent}',
    /* @ 引用弹窗（挂在 body 下，独立变量 + 深色变体） */
    '#ds-at-popup{position:fixed;z-index:2147483100;width:320px;background:var(--bg,#fff);color:var(--text,#26272a);border:1px solid var(--border,#e4e6eb);border-radius:10px;box-shadow:0 8px 32px rgba(31,35,41,.18);overflow:hidden;font:12px/1.5 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}',
    '#ds-at-popup.dark{--bg:#1f2023;--text:#e4e5e7;--border:#333539;--text2:#9a9ca1;--blue:#5d7bff;--blue-bg:#262d4a;--bg2:#18191c;box-shadow:0 8px 32px rgba(0,0,0,.5)}',
    '#ds-at-popup *{box-sizing:border-box;margin:0;padding:0}',
    '.ds-at-list{max-height:264px;overflow:auto}',
    '.ds-at-item{display:flex;align-items:center;gap:8px;padding:6px 10px;cursor:pointer;color:var(--text,#26272a)}',
    '.ds-at-item .n{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.ds-at-item .tag{font-size:10px;color:var(--text2,#74767c);flex:none}',
    '.ds-at-item.active,.ds-at-item:hover{background:var(--blue-bg,#eef1fe);color:var(--blue,#4d6bfe)}',
    '.ds-at-tree{flex:none;font-size:10px;color:var(--text2,#74767c);border:1px solid var(--border,#e4e6eb);border-radius:5px;padding:1px 6px;cursor:pointer;background:var(--bg,#fff);margin-left:4px}',
    '.ds-at-tree:hover{color:var(--blue,#4d6bfe);border-color:var(--blue,#4d6bfe)}',
    '.ds-at-foot{padding:4px 10px;background:var(--bg2,#f6f7f9);color:var(--text2,#74767c);font-size:10px;border-top:1px solid var(--border,#e4e6eb)}',
    '.ds-at-empty{padding:10px;color:var(--text2,#74767c)}',
    /* diff 预览：旧红新绿 */
    '.dsw-diff{margin:6px 0;border:1px solid var(--border);border-radius:8px;overflow:auto;max-height:220px;background:var(--bg2);font:11px/1.5 Consolas,"Courier New",monospace;white-space:pre;word-break:break-all}',
    '.dsw-diff .del{color:var(--err);display:block;padding:0 8px}',
    '.dsw-diff .add{color:var(--ok);display:block;padding:0 8px}',
    '.dsw-diff .cut{color:var(--text2);display:block;padding:0 8px;font-style:italic}',
    /* 历史记录覆盖层 */
    '#ds-history{position:fixed;inset:0;z-index:2147483200;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font:12px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}',
    '.dsw-hcard{--bg:#fff;--bg2:#f6f7f9;--border:#e4e6eb;--text:#26272a;--text2:#74767c;--blue:#4d6bfe;--err:#d93a3f;--ok:#177a4d;width:560px;max-width:92vw;max-height:72vh;background:var(--bg);border:1px solid var(--border);border-radius:14px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 12px 48px rgba(31,35,41,.22)}',
    '.dsw-hcard.dark{--bg:#1f2023;--bg2:#18191c;--border:#333539;--text:#e4e5e7;--text2:#9a9ca1;--blue:#5d7bff;--err:#f0716f;--ok:#57c288}',
    '.dsw-hcard .dsw-hhead{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--border);font-weight:600;color:var(--text)}',
    '.dsw-hcard .dsw-hhead .sp{flex:1}',
    '.dsw-hlist{flex:1;overflow:auto;padding:8px 10px}',
    '.dsw-hitem{padding:6px 8px;border-radius:8px;margin-bottom:4px;background:var(--bg2);color:var(--text);word-break:break-all;font-size:11px}',
    '.dsw-hitem .ht{color:var(--text2);font-size:10px;margin-right:6px;font-variant-numeric:tabular-nums}',
    '.dsw-hitem.ok .st{color:var(--ok)}',
    '.dsw-hitem.err .st{color:var(--err)}'
  ].join('');

  /* ---------- 日志 ---------- */
  function log(type, text) { addLog(type, text); }
  function addLog(type, text) {
    var box = document.getElementById('dsw-log');
    if (!box) return null;
    var item = document.createElement('div');
    item.className = 'dsw-litem ' + type;
    var t = document.createElement('span');
    t.className = 't';
    t.textContent = now();
    item.appendChild(t);
    item.appendChild(document.createTextNode(text));
    box.insertBefore(item, box.firstChild);
    while (box.children.length > 150) box.removeChild(box.lastChild);
    return item;
  }
  function mkBtn(label) {
    var b = document.createElement('button');
    b.className = 'dsw-btn';
    b.textContent = label;
    return b;
  }
  function copyText(t) {
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); log('ok', '已复制到剪贴板'); } catch (e) { log('err', '复制失败'); }
      ta.remove();
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(t).then(function () { log('ok', '已复制到剪贴板'); }, fallback);
    } else fallback();
  }
  function logWithCopy(text) {
    var item = addLog('info', text.length > 800 ? text.slice(0, 800) + '\n…' : text);
    if (!item) return;
    var b = mkBtn('复制全文');
    b.onclick = function () { copyText(text); };
    item.appendChild(b);
  }

  /* ---------- 聊天输入 / 发送 ---------- */
  function findChatInput() {
    var sels = [
      'textarea#chat-input',
      'textarea[placeholder*="DeepSeek"]',
      'textarea[placeholder*="发消息"]',
      'div[contenteditable="true"][role="textbox"]'
    ];
    for (var i = 0; i < sels.length; i++) {
      var el = document.querySelector(sels[i]);
      if (el) return el;
    }
    var tas = Array.prototype.slice.call(document.querySelectorAll('textarea'));
    for (var j = tas.length - 1; j >= 0; j--) {
      var r = tas[j].getBoundingClientRect();
      if (r.width > 120 && r.height > 24 && tas[j].offsetParent) return tas[j];
    }
    return null;
  }
  function setChatText(text) {
    var input = findChatInput();
    if (!input) return false;
    if (input.tagName === 'TEXTAREA') {
      var setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      input.textContent = text;
      input.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    }
    return true;
  }
  function inputText() {
    var el = findChatInput();
    return el ? String(el.value || el.textContent || '') : '';
  }
  function pressEnter(el) {
    try {
      var opt = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      el.dispatchEvent(new KeyboardEvent('keydown', opt));
      el.dispatchEvent(new KeyboardEvent('keyup', opt));
      return true;
    } catch (e) { return false; }
  }
  /* ---------- DeepSeek 发送按钮 ----------
   * 结构（div[role=button]，非原生 button）：
   * <div role="button" class="ds-button ds-button--primary ds-button--filled
   *   ds-button--circle … ds-button--disabled">…向上箭头 SVG…</div>
   * 输入框有内容时 ds-button--disabled 消失，点击即发送
   */
  function findSendButton() {
    var btns = document.querySelectorAll('div[role="button"]');
    for (var i = btns.length - 1; i >= 0; i--) {
      var b = btns[i];
      var cls = ' ' + String(b.className) + ' ';
      if (cls.indexOf('ds-button--primary') < 0) continue;
      if (cls.indexOf('ds-button--circle') < 0) continue;
      if (cls.indexOf('ds-button--disabled') >= 0) continue; // 输入为空/不可发送
      var r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.top < window.innerHeight * 0.5) continue; // 只在底部输入区找
      if ((b.textContent || '').trim()) continue;      // 发送键是纯图标
      var svg = b.querySelector('svg');
      // 发送键是向上箭头（path 绘制）；生成中变为停止键（rect 方块），绝不能点
      if (!svg || !svg.querySelector('path')) continue;
      if (svg.querySelector('rect')) continue;
      return b;
    }
    return null;
  }
  // 生成中的停止键（primary + circle + 方块图标）：存在即表示 AI 正在输出
  function findStopButton() {
    var btns = document.querySelectorAll('div[role="button"]');
    for (var i = btns.length - 1; i >= 0; i--) {
      var b = btns[i];
      var cls = ' ' + String(b.className) + ' ';
      if (cls.indexOf('ds-button--primary') < 0) continue;
      if (cls.indexOf('ds-button--circle') < 0) continue;
      var r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.top < window.innerHeight * 0.5) continue;
      var svg = b.querySelector('svg');
      if (svg && svg.querySelector('rect') && (b.textContent || '').trim() === '') return b;
    }
    return null;
  }
  // div[role=button] 组件可能监听 pointer/mouse 事件序列，逐个派发以可靠触发
  function clickLikeHuman(el) {
    var r = el.getBoundingClientRect();
    var x = r.left + r.width / 2;
    var y = r.top + r.height / 2;
    function fire(Ctor, type) {
      try {
        el.dispatchEvent(new Ctor(type, {
          bubbles: true, cancelable: true, view: window,
          clientX: x, clientY: y, button: 0
        }));
      } catch (e) {}
    }
    var M = window.MouseEvent, P = window.PointerEvent;
    try { el.focus(); } catch (e) {}
    if (P) { fire(P, 'pointerover'); fire(P, 'pointerdown'); }
    fire(M, 'mouseover');
    fire(M, 'mousedown');
    if (P) { fire(P, 'pointerup'); }
    fire(M, 'mouseup');
    fire(M, 'click');
  }
  // 发送策略：优先直接点击 DeepSeek 发送按钮（填入内容后等它变为可点），
  // 无反应再用回车键兜底
  function doSend(cb) {
    var waited = 0;
    (function poll() {
      var b = findSendButton();
      if (b) { clickLikeHuman(b); setTimeout(afterClick, 800); return; }
      if (waited < 3000) { waited += 200; setTimeout(poll, 200); return; }
      enterFallback();
    })();
    function afterClick() {
      if (!inputText().trim()) { cb(true); return; }
      var b = findSendButton();
      if (b) {
        clickLikeHuman(b);
        setTimeout(function () {
          if (!inputText().trim()) cb(true);
          else enterFallback();
        }, 900);
      } else enterFallback();
    }
    function enterFallback() {
      var el = findChatInput();
      if (el) {
        try { el.focus(); } catch (e) {}
        pressEnter(el);
        setTimeout(function () { cb(!inputText().trim()); }, 900);
      } else cb(false);
    }
  }
  function sendMessage(text, label) {
    if (state.sending) { log('err', '上一次发送尚未完成，请稍候'); return false; }
    atSuppress = true; // 防止填入内容触发的 input 事件打开 @ 弹窗
    var filled = setChatText(text);
    atSuppress = false;
    if (!filled) {
      log('err', '未找到聊天输入框（请确认已登录并打开了对话页面）');
      logWithCopy(text);
      return false;
    }
    ownSentTexts.push(text);
    if (ownSentTexts.length > 12) ownSentTexts.shift();
    state.sending = true;
    // 兜底：异常路径导致回调未执行时，30 秒后强制复位，避免自动回传永久失效
    var guard = setTimeout(function () {
      if (state.sending) {
        state.sending = false;
        log('err', '发送状态超时已自动复位（若消息未发出请手动发送）');
      }
    }, 30000);
    setTimeout(function () {
      doSend(function (ok) {
        clearTimeout(guard);
        state.sending = false;
        if (ok) {
          log('ok', '已发送：' + (label || String(text).slice(0, 30) + '…'));
        } else {
          log('err', '自动发送失败：内容已填入输入框，请手动点击发送按钮');
        }
      });
    }, 300);
    return true;
  }

  /* ---------- @ 引用（输入框增强：@文件/@文件夹，选中即把内容插入输入框给 AI） ---------- */
  var atCache = {};                        // 目录 -> { t: 时间戳, entries: [] }
  var atUI = { popup: null, items: [], active: -1, query: '' };
  var atToken = 0;                         // 异步渲染令牌，丢弃过期响应
  var atSuppress = false;                  // 程序化填入文本时不触发 @ 检测

  function atGetTextBeforeCaret(el) {
    try {
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        var pos = el.selectionStart;
        return el.value.slice(0, pos == null ? el.value.length : pos);
      }
      var sel = window.getSelection();
      if (!sel || !sel.rangeCount) return '';
      var r = sel.getRangeAt(0);
      if (!el.contains(r.endContainer)) return '';
      var pre = document.createRange();
      pre.selectNodeContents(el);
      pre.setEnd(r.endContainer, r.endOffset);
      return pre.toString();
    } catch (e) { return ''; }
  }
  // 触发规则：光标前是「@+非空白串」；@ 前不能是英文/数字/下划线（避免邮箱误触发）
  function atParseQuery(textBefore) {
    var m = textBefore.match(/(?:^|[^A-Za-z0-9_])@([^\s]{0,120})$/);
    return m ? m[1] : null;
  }
  function atListDir(dir) {
    var c = atCache[dir];
    if (c && Date.now() - c.t < 5000) return Promise.resolve(c.entries);
    return ipc('fs_exec', { op: { op: 'list', path: dir || '.' } }).then(function (r) {
      var es = (r && r.entries) || [];
      atCache[dir] = { t: Date.now(), entries: es };
      return es;
    }, function () { return null; });
  }
  function atClose() {
    if (atUI.popup) { try { atUI.popup.remove(); } catch (e) {} }
    atUI.popup = null; atUI.items = []; atUI.active = -1;
  }
  function atShow(inputEl, query) {
    var tok = ++atToken;
    if (!state.workspace) {
      atRender(inputEl, [], '请先在工作台选择工作目录');
      return;
    }
    var slash = query.lastIndexOf('/');
    var dir = slash >= 0 ? query.slice(0, slash) : '';
    var filter = slash >= 0 ? query.slice(slash + 1) : query;
    atListDir(dir).then(function (entries) {
      if (tok !== atToken) return; // 用户已继续输入，丢弃过期响应
      if (entries == null) { atRender(inputEl, [], '目录不存在或读取失败'); return; }
      var f = filter.toLowerCase();
      var dirs = [], files = [];
      entries.forEach(function (e) {
        if (f && String(e.name).toLowerCase().indexOf(f) < 0) return;
        (e.is_dir ? dirs : files).push(e);
      });
      function byName(a, b) { return String(a.name).localeCompare(String(b.name)); }
      dirs.sort(byName); files.sort(byName);
      var list = dirs.concat(files).slice(0, 14);
      // 子目录浏览时提供「返回上级」条目
      if (dir) list.unshift({ name: '..', is_dir: true, __up: true, path: dir });
      atRender(inputEl, list, null, dir);
    });
  }
  function atRender(inputEl, list, emptyText, dir) {
    atClose();
    var popup = document.createElement('div');
    popup.id = 'ds-at-popup';
    var panel = document.getElementById('ds-work-panel');
    if (panel && panel.classList.contains('dark')) popup.classList.add('dark');
    if (emptyText) {
      popup.innerHTML = '<div class="ds-at-empty">' + esc(emptyText) + '</div>';
    } else if (!list || !list.length) {
      popup.innerHTML = '<div class="ds-at-empty">无匹配项</div>';
    } else {
      var box = document.createElement('div');
      box.className = 'ds-at-list';
      list.forEach(function (entry, i) {
        var it = document.createElement('div');
        it.className = 'ds-at-item' + (i === 0 ? ' active' : '');
        if (entry.__up) {
          // 返回上级
          it.innerHTML = '<span>↩</span><span class="n">..（返回上级）</span>';
          it.onclick = function () { atUp(); };
        } else if (entry.is_dir) {
          // 点击文件夹 = 进入子目录浏览（不写入输入框）；「目录树」按钮才插入结构
          it.innerHTML = '<span>📁</span>' +
            '<span class="n">' + esc(entry.name) + '</span>' +
            '<span class="tag">点击进入</span>';
          it.onclick = function () { atEnterDir(entry); };
          var tb = document.createElement('span');
          tb.className = 'ds-at-tree';
          tb.textContent = '目录树';
          tb.title = '插入此目录的结构给 AI（不进入）';
          tb.onclick = function (ev) {
            ev.stopPropagation();
            atPick(entry); // atPick 对目录走 tree 分支
          };
          it.appendChild(tb);
        } else {
          // 点击文件 = 读取内容并插入输入框
          it.innerHTML = '<span>📄</span>' +
            '<span class="n">' + esc(entry.name) + '</span>' +
            '<span class="tag">' + fmtSize(entry.size) + '</span>';
          it.onclick = function () { atPick(entry); };
        }
        box.appendChild(it);
      });
      popup.appendChild(box);
      var foot = document.createElement('div');
      foot.className = 'ds-at-foot';
      foot.textContent = (dir ? '@' + dir + '/' : '@') +
        ' 文件夹点击进入 · 文件点击插入内容 · ↑↓选择 Enter 确认 · Esc 关闭';
      popup.appendChild(foot);
      atUI.items = list;
      atUI.active = 0;
    }
    document.body.appendChild(popup);
    atUI.popup = popup;
    atPosition(popup, inputEl);
  }
  /* 目录导航：把输入框中的 @查询串改写为 @newQ 并刷新弹窗（不写入输入框内容） */
  function atNav(newQ) {
    var inputEl = findChatInput();
    if (!inputEl) return;
    var q = atUI.query || '';
    atSuppress = true;
    try {
      if (inputEl.tagName === 'TEXTAREA') {
        var pos = inputEl.selectionStart == null ? inputEl.value.length : inputEl.selectionStart;
        var before = inputEl.value.slice(0, pos);
        var after = inputEl.value.slice(pos);
        var idx = q ? before.lastIndexOf('@' + q) : before.lastIndexOf('@');
        if (idx >= 0) {
          var head = before.slice(0, idx);
          var tail = before.slice(idx + q.length + 1);
          var setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
          setter.call(inputEl, head + '@' + newQ + tail + after);
          inputEl.dispatchEvent(new Event('input', { bubbles: true }));
          var cpos = head.length + newQ.length + 1;
          inputEl.setSelectionRange(cpos, cpos);
        }
      } else {
        var txt = String(inputEl.textContent || '');
        var i = q ? txt.lastIndexOf('@' + q) : txt.lastIndexOf('@');
        if (i >= 0) {
          txt = txt.slice(0, i) + '@' + newQ + txt.slice(i + q.length + 1);
          inputEl.textContent = txt;
          inputEl.dispatchEvent(new InputEvent('input', { bubbles: true }));
          var sel = window.getSelection();
          var rng = document.createRange();
          rng.selectNodeContents(inputEl);
          rng.collapse(false);
          sel.removeAllRanges();
          sel.addRange(rng);
        }
      }
    } catch (e) {}
    atSuppress = false;
    atUI.query = newQ;
    atShow(inputEl, newQ);
    try { inputEl.focus(); } catch (e) {}
  }
  // 进入子目录：@src -> @src/子目录/
  function atEnterDir(entry) {
    var q = atUI.query || '';
    var newQ = (q ? q.replace(/\/+$/, '') + '/' : '') + entry.name + '/';
    atNav(newQ);
  }
  // 返回上级：@src/sub/ -> @src/
  function atUp() {
    var q = atUI.query || '';
    var newQ = q.replace(/[^/]*\/$/, '');
    if (newQ === q) newQ = '';
    atNav(newQ);
  }
  function atPosition(popup, inputEl) {
    try {
      var r = inputEl.getBoundingClientRect();
      popup.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 336)) + 'px';
      var h = popup.offsetHeight || 160;
      var top = r.top - h - 8;
      if (top < 8) top = Math.min(r.bottom + 8, window.innerHeight - h - 8);
      popup.style.top = Math.max(8, top) + 'px';
    } catch (e) {}
  }
  function atMove(d) {
    var n = atUI.items.length;
    if (!n) return;
    atUI.active = (atUI.active + d + n) % n;
    var nodes = atUI.popup ? atUI.popup.querySelectorAll('.ds-at-item') : [];
    Array.prototype.forEach.call(nodes, function (el, i) {
      el.classList.toggle('active', i === atUI.active);
    });
    if (nodes[atUI.active]) {
      try { nodes[atUI.active].scrollIntoView({ block: 'nearest' }); } catch (e) {}
    }
  }
  // 选中条目：文件 → 读内容插入；文件夹 → 插入递归目录树
  function atPick(entry) {
    atClose();
    if (!entry) return;
    if (entry.is_dir) {
      ipc('fs_exec', { op: { op: 'tree', path: entry.path, max_entries: 300 } }).then(function (r) {
        var lines = (r && r.lines) || [];
        var body = lines.join('\n') + ((r && r.truncated) ? '\n…(已截断)' : '');
        atInsert(entry.path + '/', '目录结构', body);
      }, function (e) { log('err', '读取目录失败：' + strErr(e)); });
    } else {
      ipc('fs_exec', { op: { op: 'read', path: entry.path } }).then(function (r) {
        var t = (r && r.text) || '';
        if (!t) t = '（空文件）';
        if (r && r.truncated) t += '\n…(文件过大，已截断)';
        atInsert(entry.path, null, t);
      }, function (e) { log('err', '读取文件失败：' + strErr(e)); });
    }
  }
  // 移除输入框中已输入的 @查询串，把引用内容块追加到末尾
  function atInsert(path, label, body) {
    var inputEl = findChatInput();
    if (!inputEl) { log('err', '未找到聊天输入框，无法插入 @' + path); return; }
    var full = inputText();
    var q = atUI.query;
    atUI.query = '';
    if (q) {
      var idx = full.lastIndexOf('@' + q);
      if (idx >= 0) full = full.slice(0, idx) + full.slice(idx + q.length + 1);
    }
    // 内容含 ``` 时用四反引号围栏，避免破坏 Markdown 结构
    var fence = body.indexOf('```') >= 0 ? '````' : '```';
    var block = '\n\n【@' + path + (label ? ' ' + label : '') + '】\n' + fence + '\n' + body + '\n' + fence;
    if (block.length > 60000) block = block.slice(0, 60000) + '\n…(内容过大，已截断)';
    atSuppress = true;
    var ok = setChatText(full.replace(/\s+$/, '') + block);
    atSuppress = false;
    if (!ok) { log('err', '插入 @' + path + ' 失败'); return; }
    // 光标移到末尾，方便继续输入
    try {
      inputEl = findChatInput() || inputEl;
      inputEl.focus();
      if (inputEl.tagName === 'TEXTAREA') {
        inputEl.selectionStart = inputEl.selectionEnd = inputEl.value.length;
      } else {
        var sel = window.getSelection();
        var rng = document.createRange();
        rng.selectNodeContents(inputEl);
        rng.collapse(false);
        sel.removeAllRanges();
        sel.addRange(rng);
      }
    } catch (e) {}
    log('ok', '已插入 @' + path);
  }

  /* ---------- 工作模式提示词（Agent / function call 协议） ---------- */
  function buildPrompt(ws, env) {
    var lines = [
      '【工作模式启用】你现在是一个运行在我电脑上的 Agent，已获授权直接操作本地工作目录：',
      ws
    ];
    if (env) {
      var found = [], miss = [];
      (env.tools || []).forEach(function (t) { (t.found ? found : miss).push(t.name); });
      lines.push('运行环境：' + (env.os || '') + ' ' + (env.arch || '') +
        '；已装工具：' + (found.join(' ') || '无') +
        (miss.length ? '；未装：' + miss.join(' ') : '') +
        '（未列出的工具不确定，需要时先用 where 探测）');
    }
    lines.push(
      '',
      '你的工具调用机制（function call）：需要调用工具时，在回复中输出 workspace 代码块（JSON），代码块之外正常用中文说明你的思路和计划：',
      '',
      '```workspace',
      '{"ops":[{"op":"list","path":"."}]}',
      '```',
      '',
      '可用工具（path 一律是相对工作目录的相对路径，禁止绝对路径和 ..）：',
      '',
      '【文件操作】',
      '- 列目录：{"op":"list","path":"src"}',
      '- 目录树（递归，自动跳过 .git/node_modules 等）：{"op":"tree","path":".","max_entries":300}',
      '- 读文件：{"op":"read","path":"src/main.rs"}',
      '- 写入/覆盖文件（写代码就用它）：{"op":"write","path":"src/main.rs","content":"完整内容"}',
      '- 追加内容：{"op":"append","path":"笔记.md","content":"追加内容"}',
      '- 创建目录：{"op":"mkdir","path":"docs"}',
      '- 删除：{"op":"delete","path":"temp.txt"}',
      '- 重命名/移动：{"op":"rename","path":"a.txt","to":"b.txt"}',
      '- 复制：{"op":"copy","path":"a.txt","to":"backup/a.txt"}',
      '- 局部替换（大文件改片段优先用它，避免整体重写）：{"op":"edit","path":"a.py","find":"旧代码","replace":"新代码","all":false}',
      '- 查看信息：{"op":"info","path":"a.txt"}',
      '',
      '【搜索】',
      '- 搜索文件内容：{"op":"search","path":".","query":"TODO","glob":"*.rs"}',
      '',
      '【命令执行】（Windows 系统，shell 为 cmd，工作目录=上面的目录，PATH 可用 python/node/pnpm/git 等）',
      '- 运行命令：{"op":"exec","cmd":"python main.py","timeout_ms":120000}',
      '',
      '规则：',
      '1. 每次回复最多 10 个操作，复杂任务分多轮进行；像 agent 一样自主推进：观察结果 → 决定下一步 → 直到任务完成并总结',
      '2. 修改或删除文件前先 read 确认现状；先思考再动手，出错了就修复后继续',
      '3. content/find/replace 中不要出现三个连续反引号',
      '4. exec：不要运行交互式命令（会卡到超时）；默认超时 60 秒，可用 timeout_ms 调整（最大 600000）；编写代码后应运行验证，看报错就修复再运行',
      '5. 工作台会把每轮执行结果（含命令 stdout/stderr）自动发回给你，你根据结果继续，直到任务完成',
      '6. 读取结果可能被截断，需要时用 search 定位',
      '7. exec 以我的用户权限运行：涉及工作目录之外的重要系统更改，先说明再执行',
      '8. 我发消息时可能用 @ 引用工作目录中的文件/文件夹，其内容会以【@路径】+ 代码块形式附在消息末尾，请结合它们工作',
      '',
      '现在请查看根目录内容，简要说明这个文件夹的结构，然后等待我的任务指令。'
    );
    return lines.join('\n');
  }

  /* ---------- 网络拦截：实时捕获 AI 流式响应 ----------
   * override window.fetch：当检测到 chat/completion 请求时，clone 响应并
   * 读取流式 body，解析 SSE 事件提取 content，累积后在流结束时检测 workspace 指令块。
   * 这样不依赖 DOM 渲染，能可靠判断"AI 回复中是否有指令块"，驱动自动续行。
   */
  function installFetchHook() {
    if (window.__DS_FETCH_HOOKED__) return;
    window.__DS_FETCH_HOOKED__ = true;
    var origFetch = window.fetch;
    window.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      var p = origFetch.apply(this, arguments);
      // 只在工作模式下、且是聊天请求时拦截
      if (state.workMode && url.indexOf('chat') >= 0) {
        p.then(function (resp) {
          try {
            var cloned = resp.clone();
            readResponseStream(cloned.body);
          } catch (e) {}
        }, function () {});
      }
      return p;
    };
  }

  // 读取流式响应 body：解析 SSE data 行，提取 content 文本
  function readResponseStream(body) {
    if (!body || !body.getReader) return;
    var reader;
    try { reader = body.getReader(); } catch (e) { return; }
    var decoder = new TextDecoder();
    var rawBuf = '';       // 未解析的原始文本缓冲
    var contentBuf = '';   // 累积的 AI 回复内容

    function pump() {
      reader.read().then(function (r) {
        if (r.done) { onStreamDone(contentBuf); return; }
        rawBuf += decoder.decode(r.value, { stream: true });
        // 按行拆分 SSE 事件
        var idx;
        while ((idx = rawBuf.indexOf('\n')) >= 0) {
          var line = rawBuf.slice(0, idx).trim();
          rawBuf = rawBuf.slice(idx + 1);
          if (line.indexOf('data:') !== 0) continue;
          var data = line.slice(5).trim();
          if (data === '[DONE]' || !data) continue;
          try {
            var j = JSON.parse(data);
            // 兼容常见 SSE 字段路径
            var c = '';
            if (j.choices && j.choices[0]) {
              var ch = j.choices[0];
              c = (ch.delta && ch.delta.content) ||
                  (ch.message && ch.message.content) || '';
            } else if (j.content) {
              c = j.content;
            } else if (j.delta && j.delta.content) {
              c = j.delta.content;
            }
            if (c) contentBuf += c;
          } catch (e) {}
        }
        pump();
      }).catch(function () { onStreamDone(contentBuf); });
    }
    pump();
  }

  // 流式响应结束：解析累积内容中的 workspace 指令块
  function onStreamDone(content) {
    if (!awaitAI) return; // 不在等待状态，忽略
    clearInterval(awaitFallback); // 取消 stop 按钮兜底
    var re = /```workspace\s*\n([\s\S]*?)```/g;
    var m, count = 0;
    while ((m = re.exec(content)) !== null) {
      try {
        var j = JSON.parse(m[1].trim());
        if (j && Array.isArray(j.ops)) count++;
      } catch (e) {}
    }
    streamCmdCount = count;
    log('info', '流式响应已接收（检测到 ' + count + ' 个指令块）');
    // 等 4 秒让 DOM 扫描执行完，再决定是否续行
    scheduleContinueCheck();
  }

  /* ---------- 自动续行：AI 无指令块时自动催促继续 ---------- */
  // 发送消息后调用，开始等待 AI 响应
  function startAwaitAI() {
    clearInterval(awaitFallback);
    clearTimeout(awaitCheck);
    awaitAI = true;
    streamCmdCount = 0;
    // 兜底：fetch 拦截可能因 API 变更失效，用 stop 按钮检测 AI 生成状态
    var started = false, waited = 0;
    awaitFallback = setInterval(function () {
      if (!state.workMode || !awaitAI) { clearInterval(awaitFallback); return; }
      var gen = !!findStopButton();
      if (gen) started = true;
      if (started && !gen) {
        // AI 生成完毕
        clearInterval(awaitFallback);
        log('info', '检测到 AI 生成完毕（stop 按钮消失）');
        scheduleContinueCheck();
      }
      waited += 1000;
      if (waited > 120000) {
        // 2 分钟超时（可能 AI 未响应或发送失败）
        clearInterval(awaitFallback);
        scheduleContinueCheck();
      }
    }, 1000);
  }

  // 响应结束后延迟检查：看 DOM 扫描是否已找到指令块
  function scheduleContinueCheck() {
    clearTimeout(awaitCheck);
    awaitCheck = setTimeout(function () {
      if (!awaitAI) return; // 已被新一轮 startAwaitAI 重置
      awaitAI = false;
      checkContinue();
    }, 4000);
  }

  // 检查是否需要自动续行
  function checkContinue() {
    if (!state.workMode) return;
    // 有指令块 → DOM 扫描会执行，重置轮次
    if (streamCmdCount > 0) {
      agentRound = 0;
      return;
    }
    // 无指令块 → 自动续行
    agentRound++;
    if (agentRound > MAX_ROUNDS) {
      log('info', '已达最大续行轮数（' + MAX_ROUNDS + '），Agent 循环停止。可手动发送新指令继续。');
      return;
    }
    log('info', 'AI 回复中未检测到指令块，自动续行（第 ' + agentRound + ' 轮）');
    var msg = '请继续推进任务。如果任务已完成，请明确总结你做了什么；如果还有未完成的步骤，请继续执行下一步。';
    if (sendMessage(msg, '自动续行')) {
      startAwaitAI();
    }
  }

  // 停止自动续行（工作模式关闭时调用）
  function stopAwaitAI() {
    clearInterval(awaitFallback);
    clearTimeout(awaitCheck);
    awaitAI = false;
    streamCmdCount = 0;
    agentRound = 0;
  }


  /* ---------- 指令块扫描 ---------- */
  var seenEls = new WeakSet();
  var seenKeys = new Set(); // 内容@序号：同一会话中同位置同内容只执行一次；新位置的重复命令可再次执行
  var ownSentTexts = [];    // 工作台自己发送过的消息文本（用于排除回显中的示例指令块）
  var scanTimer = null;

  // 分类代码块：null=无关；{code, ops}=有效指令块；{code, bad, err}=疑似指令块但 JSON 坏
  function classifyBlock(pre) {
    var code = pre.querySelector('code') || pre;
    var t = (code.textContent || '').trim();
    if (!t) return null;
    var cls = String(code.className || '');
    var looksLike = cls.indexOf('workspace') >= 0 ||
      (t.charAt(0) === '{' && t.indexOf('"op"') >= 0);
    if (!looksLike) return null;
    // 排除工作台自己发送的消息（协议提示词中的示例块）被回显后误执行
    for (var i = 0; i < ownSentTexts.length; i++) {
      if (ownSentTexts[i].indexOf(t) >= 0) return null;
    }
    try {
      var j = JSON.parse(t);
      return (j && Array.isArray(j.ops)) ? { code: code, ops: j.ops } : null;
    } catch (e) {
      return { code: code, bad: t.slice(0, 200), err: String(e.message || e).slice(0, 120) };
    }
  }
  function scheduleScan() {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 1600);
  }
  function scan() {
    var pres = Array.prototype.slice.call(document.querySelectorAll('pre'));
    if (!pres.length) return;
    // 全量收集：有效块 + 格式错误块（后者要反馈给 AI 修正，不能静默丢弃）
    var candidates = [], bads = [];
    pres.forEach(function (pre) {
      var c = classifyBlock(pre);
      if (!c) return;
      if (c.bad) {
        if (seenEls.has(c.code)) return;
        seenEls.add(c.code);
        bads.push(c);
        return;
      }
      candidates.push(c);
    });
    if (bads.length && state.workMode) {
      waitQuiet(1500, 300000, function () { reportParseErrors(bads); });
    } else if (bads.length) {
      log('err', '检测到 ' + bads.length + ' 个格式错误的指令块（未执行）');
    }
    if (!candidates.length) return;
    var fresh = [];
    candidates.forEach(function (c, idx) {
      var raw = JSON.stringify(c.ops);
      var key = raw + '@' + idx;
      if (!seenEls.has(c.code) && !seenKeys.has(key)) {
        seenEls.add(c.code);
        seenKeys.add(key);
        fresh.push(c);
      }
    });
    if (seenKeys.size > 3000) seenKeys.clear(); // 防长会话无限增长
    if (!fresh.length) return;
    agentRound = 0; // 发现新指令块，重置续行轮次（Agent 循环正常推进中）
    var ops = [];
    fresh.forEach(function (c) { c.ops.forEach(function (o) { ops.push(o); }); });
    if (state.workMode) {
      // 等页面静止（流式输出结束）再执行；超时放宽到 5 分钟，
      // 避免 AI 长时间生成时中途触发执行（此时输入框禁用、发送必失败）
      waitQuiet(1500, 300000, function () { enqueueExec(ops); });
    } else {
      logPending(ops);
    }
  }
  /* 执行队列：串行化，避免两批 waitQuiet 同时到期导致并发执行、结果交错 */
  var execQueue = [];
  var execBusy = false;
  function enqueueExec(ops) {
    execQueue.push(ops);
    drainExec();
  }
  function drainExec() {
    if (execBusy || !execQueue.length) return;
    execBusy = true;
    var ops = execQueue.shift();
    executeOps(ops, function () {
      execBusy = false;
      drainExec();
    });
  }
  // 指令块 JSON 解析失败：回传错误详情让 AI 修正重发（Agent 循环不中断）
  function reportParseErrors(bads) {
    var text = '【指令块解析失败】以下 ' + bads.length + ' 个 workspace 指令块 JSON 格式错误，未执行：\n' +
      bads.map(function (b, i) {
        return (i + 1) + '. 错误：' + b.err + '\n内容：' + b.bad;
      }).join('\n') +
      '\n请检查 JSON 语法（常见问题：尾逗号、未转义的引号、混入注释或多余文字），修正后重新输出完整的 ```workspace 指令块。';
    log('err', '检测到 ' + bads.length + ' 个格式错误的指令块，已通知 AI 修正');
    var tries = 0;
    (function attempt() {
      if (state.autoSend && sendMessage(text, '指令块解析失败')) return;
      if (++tries < 3) setTimeout(attempt, 4000);
      else logWithCopy(text);
    })();
  }
  function markAllSeen() {
    Array.prototype.forEach.call(document.querySelectorAll('pre'), function (pre) {
      var code = pre.querySelector('code') || pre;
      seenEls.add(code);
    });
  }
  function logPending(ops) {
    log('info', '检测到 ' + ops.length + ' 个待执行操作（工作模式未启用，不会自动执行）');
    var item = addLog('info', ops.map(describeOp).join('\n'));
    if (!item) return;
    var b = mkBtn('手动执行');
    b.onclick = function () {
      try { item.removeChild(b); } catch (e) {}
      enqueueExec(ops);
    };
    item.appendChild(b);
  }
  function waitQuiet(quietMs, timeoutMs, cb) {
    var last = Date.now();
    var start = Date.now();
    var mo = new MutationObserver(function () { last = Date.now(); });
    try {
      mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch (e) { cb(); return; }
    var iv = setInterval(function () {
      // 停止键可见 = AI 正在生成，视为不安静（防止流式暂停导致提前执行）
      var generating = !!findStopButton();
      if ((!generating && Date.now() - last >= quietMs) || Date.now() - start >= timeoutMs) {
        clearInterval(iv);
        mo.disconnect();
        cb();
      }
    }, 250);
  }

  /* ---------- 执行 ---------- */
  function describeOp(op) {
    var n = op.op;
    if (n === 'rename') return 'rename ' + op.path + ' → ' + op.to;
    if (n === 'write' || n === 'append') return n + ' ' + op.path;
    if (n === 'read') return 'read ' + op.path;
    if (n === 'list') return 'list ' + (op.path || '.');
    if (n === 'search') return 'search "' + op.query + '"' + (op.glob ? ' in ' + op.glob : '');
    if (n === 'copy') return 'copy ' + op.path + ' → ' + op.to;
    if (n === 'edit') return 'edit ' + op.path + '（替换 ' + String(op.find || '').slice(0, 30) + '）';
    if (n === 'info') return 'info ' + op.path;
    if (n === 'exec') return 'exec ' + String(op.cmd || '').slice(0, 100);
    return n + ' ' + (op.path || '');
  }
  function describeOutcome(res) {
    if (!res) return '完成';
    if (res.kind === 'done') return res.detail || '完成';
    if (res.kind === 'read') return (res.truncated ? '已读取（截断）' : '已读取') + '，' + fmtSize(res.size);
    if (res.kind === 'list') return ((res.entries || []).length) + ' 项';
    if (res.kind === 'search') return ((res.hits || []).length) + ' 处匹配' + (res.truncated ? '（已截断）' : '');
    if (res.kind === 'exec') {
      return '退出码 ' + (res.code == null ? '无' : res.code) +
        (res.timed_out ? '（超时已终止）' : '') +
        '，输出 ' + ((res.stdout || '').length) + ' 字符' + (res.truncated ? '（已截断）' : '');
    }
    if (res.kind === 'info') {
      return (res.is_dir ? '目录' : '文件') + '，' + fmtSize(res.size) +
        '，修改于 ' + new Date((res.modified || 0) * 1000).toLocaleString();
    }
    return '完成';
  }
  function confirmDangerUI(describe, cb) {
    var item = addLog('info', '⚠ 危险操作确认：' + describe + '\n是否执行？');
    if (!item) { cb(true); return; }
    var okB = mkBtn('确认执行');
    var noB = mkBtn('取消');
    function cleanup() { try { item.removeChild(okB); item.removeChild(noB); } catch (e) {} }
    okB.onclick = function () { cleanup(); cb(true); };
    noB.onclick = function () { cleanup(); cb(false); };
    item.appendChild(okB);
    item.appendChild(noB);
  }
  /* ---------- write/edit 覆盖前 diff 预览 ---------- */
  // 前端模拟 edit 替换结果（与 Rust 端 replacen/replace 语义一致）
  function applyEditSim(text, find, replace, all) {
    return all ? text.split(find).join(replace) : text.replace(find, replace);
  }
  // 简单行级 diff：剥公共前后缀，中间段旧红新绿
  function simpleDiff(oldT, newT) {
    var a = String(oldT).split('\n');
    var b = String(newT).split('\n');
    var pre = 0;
    while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
    var suf = 0;
    while (suf < a.length - pre && suf < b.length - pre &&
           a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
    return { del: a.slice(pre, a.length - suf), add: b.slice(pre, b.length - suf) };
  }
  // 需要预览则弹 diff 确认；返回 Promise<bool>（true=继续执行）
  function maybePreview(op) {
    if (!state.previewWrite) return Promise.resolve(true);
    if (op.op !== 'write' && op.op !== 'edit') return Promise.resolve(true);
    return ipc('fs_exec', { op: { op: 'read', path: op.path } }).then(function (r) {
      var oldT = (r && r.text) || '';
      var newT;
      if (op.op === 'write') {
        newT = op.content || '';
      } else {
        if (oldT.indexOf(op.find || '') < 0) return true; // 找不到目标，放行让真正执行报错
        newT = applyEditSim(oldT, op.find, op.replace, !!op.all);
      }
      if (newT === oldT) return true; // 无实际变化
      return confirmDiffUI(op, oldT, newT);
    }, function () { return true; }); // 读失败（新文件等）直接执行
  }
  function confirmDiffUI(op, oldT, newT) {
    return new Promise(function (resolve) {
      var d = simpleDiff(oldT, newT);
      var item = addLog('info', '📝 变更预览 ' + op.path +
        '（-' + d.del.length + ' 行 / +' + d.add.length + ' 行）');
      if (!item) { resolve(true); return; }
      var MAXL = 80;
      var box = document.createElement('div');
      box.className = 'dsw-diff';
      d.del.slice(0, MAXL).forEach(function (l) {
        var s = document.createElement('span');
        s.className = 'del';
        s.textContent = '-' + l;
        box.appendChild(s);
      });
      d.add.slice(0, MAXL).forEach(function (l) {
        var s = document.createElement('span');
        s.className = 'add';
        s.textContent = '+' + l;
        box.appendChild(s);
      });
      if (d.del.length > MAXL || d.add.length > MAXL) {
        var c = document.createElement('span');
        c.className = 'cut';
        c.textContent = '…（变更行数过多，仅显示前 ' + MAXL + ' 行）';
        box.appendChild(c);
      }
      if (!d.del.length && !d.add.length) {
        var c2 = document.createElement('span');
        c2.className = 'cut';
        c2.textContent = '（无行级差异）';
        box.appendChild(c2);
      }
      item.appendChild(box);
      var okB = mkBtn('批准写入');
      var noB = mkBtn('拒绝');
      function cleanup() { try { item.removeChild(okB); item.removeChild(noB); } catch (e) {} }
      okB.onclick = function () { cleanup(); resolve(true); };
      noB.onclick = function () { cleanup(); resolve(false); };
      item.appendChild(okB);
      item.appendChild(noB);
    });
  }

  function executeOps(ops, done) {
    if (!state.workspace) {
      log('err', '尚未选择工作目录，无法执行');
      if (done) done();
      return;
    }
    log('info', '开始执行 ' + ops.length + ' 个操作…');
    // 含 exec 时提供「中止」入口（taskkill 杀当前命令的整棵进程树）
    var hasExec = ops.some(function (o) { return o.op === 'exec'; });
    var abortItem = null;
    if (hasExec) {
      abortItem = addLog('info', '⏳ 执行中（可中止）');
      if (abortItem) {
        var ab = mkBtn('中止命令');
        ab.onclick = function () {
          ipc('abort_exec').then(
            function (m) { log('info', '⏹ ' + m); },
            function (e) { log('err', '中止失败：' + strErr(e)); }
          );
        };
        abortItem.appendChild(ab);
      }
    }
    var results = [];
    var chain = Promise.resolve();
    ops.forEach(function (op) {
      chain = chain.then(function () {
        return maybePreview(op).then(function (proceed) {
          if (!proceed) {
            results.push({ op: op, ok: false, err: '用户拒绝了变更（diff 预览）' });
            log('info', '⏭ 已拒绝写入：' + describeOp(op));
            return;
          }
          var go = Promise.resolve(true);
          if (((op.op === 'delete' || op.op === 'rename') && state.confirmDanger) ||
              (op.op === 'exec' && state.confirmExec)) {
            go = new Promise(function (resolve) { confirmDangerUI(describeOp(op), resolve); });
          }
          return go.then(function (yes) {
            if (!yes) {
              results.push({ op: op, ok: false, err: '用户取消了操作' });
              log('info', '⏭ 已取消：' + describeOp(op));
              return;
            }
            return ipc('fs_exec', { op: op }).then(
              function (r) {
                results.push({ op: op, ok: true, res: r });
                log('ok', '✅ ' + describeOp(op) + ' — ' + describeOutcome(r));
              },
              function (err) {
                results.push({ op: op, ok: false, err: strErr(err) });
                log('err', '❌ ' + describeOp(op) + ' — ' + strErr(err));
              }
            );
          });
        });
      });
    });
    chain.then(function () {
      if (abortItem) { try { abortItem.remove(); } catch (e) {} }
      reportResults(results);
      refreshTree();
      if (done) done();
    });
  }
  function reportResults(results) {
    if (!results.length) return;
    var lines = ['【工作台执行结果】'];
    results.forEach(function (r, i) {
      var head = (i + 1) + '. ' + (r.ok ? '✅' : '❌') + ' ' + describeOp(r.op) +
        ' — ' + (r.ok ? describeOutcome(r.res) : r.err);
      lines.push(head);
      if (r.ok && r.res && r.res.kind === 'read') {
        var t = r.res.text;
        if (t.length > 6000) t = t.slice(0, 6000) + '\n…(已截断)';
        lines.push('┌─ ' + r.op.path + ' ─\n' + t + '\n└─');
      }
      if (r.ok && r.res && r.res.kind === 'list') {
        var es = r.res.entries || [];
        var names = es.slice(0, 40).map(function (e) { return e.name + (e.is_dir ? '/' : ''); }).join('、');
        lines.push('（共 ' + es.length + ' 项：' + names + (es.length > 40 ? ' …' : '') + '）');
      }
      if (r.ok && r.res && r.res.kind === 'search') {
        var hits = r.res.hits || [];
        hits.slice(0, 30).forEach(function (h) {
          lines.push(h.path + ':' + h.line + ' ' + String(h.text).trim().slice(0, 120));
        });
        if (hits.length > 30) lines.push('…共 ' + hits.length + ' 处' + (r.res.truncated ? '（超过上限，已截断）' : ''));
        if (!hits.length) lines.push('（无匹配）');
      }
      if (r.ok && r.res && r.res.kind === 'exec') {
        if (r.res.timed_out) lines.push('⚠ 命令超时被强制终止');
        var so = String(r.res.stdout || '').trim();
        var se = String(r.res.stderr || '').trim();
        if (so.length > 3000) so = so.slice(0, 3000) + '\n…(已截断)';
        if (se.length > 1500) se = se.slice(0, 1500) + '\n…(已截断)';
        if (so) lines.push('┌─ stdout ─\n' + so + '\n└─');
        if (se) lines.push('┌─ stderr ─\n' + se + '\n└─');
        if (!so && !se) lines.push('（无输出）');
      }
    });
    var text = lines.join('\n');
    if (state.autoSend) {
      log('info', '执行完成，正在回传结果给 AI…');
      // 发送撞锁（sending 忙）时稍候重试，避免结果丢失
      var tries = 0;
      (function attempt() {
        if (sendMessage(text, '执行结果')) {
          startAwaitAI(); // 结果已发送，开始等待 AI 响应（驱动自动续行）
          return;
        }
        if (++tries < 3) setTimeout(attempt, 4000);
        else logWithCopy(text);
      })();
    } else {
      log('info', '执行完成（自动回传已关闭）');
      logWithCopy(text);
    }
  }

  /* ---------- 文件树 ---------- */
  function refreshTree() {
    var box = document.getElementById('dsw-files');
    if (!box) return;
    if (!state.workspace) {
      box.innerHTML = '<div class="dsw-empty">未选择工作目录</div>';
      return;
    }
    box.innerHTML = '';
    renderDir(box, '', 0);
  }
  function renderDir(container, rel, depth) {
    var loading = document.createElement('div');
    loading.className = 'dsw-empty';
    loading.textContent = '加载中…';
    container.appendChild(loading);
    ipc('fs_exec', { op: { op: 'list', path: rel || '.' } }).then(function (r) {
      try { container.removeChild(loading); } catch (e) {}
      var entries = r.entries || [];
      entries.sort(function (a, b) { return (b.is_dir - a.is_dir) || a.name.localeCompare(b.name); });
      if (!entries.length) {
        var e0 = document.createElement('div');
        e0.className = 'dsw-empty';
        e0.textContent = '（空目录）';
        container.appendChild(e0);
        return;
      }
      entries.forEach(function (en) {
        var row = document.createElement('div');
        row.className = 'dsw-fitem';
        row.style.paddingLeft = (6 + depth * 14) + 'px';
        if (en.is_dir) {
          row.innerHTML = '<span class="dsw-arrow">▸</span>📁 ' + esc(en.name);
          row.title = en.path;
          row.onclick = function () { toggleDir(row, en.path, depth); };
        } else {
          row.textContent = '📄 ' + en.name + '  ' + fmtSize(en.size);
          row.title = en.path;
          row.onclick = function () { previewFile(en.path); };
        }
        container.appendChild(row);
      });
    }, function (err) {
      loading.textContent = '读取失败：' + strErr(err);
    });
  }
  function toggleDir(row, rel, depth) {
    var arrow = row.querySelector('.dsw-arrow');
    var child = row.nextElementSibling;
    if (child && child.getAttribute('data-dswdir') === rel) {
      child.remove();
      if (arrow) arrow.textContent = '▸';
      return;
    }
    if (arrow) arrow.textContent = '▾';
    var box = document.createElement('div');
    box.setAttribute('data-dswdir', rel);
    row.insertAdjacentElement('afterend', box);
    renderDir(box, rel, depth + 1);
  }
  function previewFile(rel) {
    ipc('fs_exec', { op: { op: 'read', path: rel } }).then(function (r) {
      var body = (r.text || '');
      if (body.length > 1500) body = body.slice(0, 1500) + '\n…';
      log('info', '📖 ' + rel + '（' + fmtSize(r.size) + (r.truncated ? '，已截断' : '') + '）\n' + body);
    }, function (err) {
      log('err', '读取 ' + rel + ' 失败：' + strErr(err));
    });
  }

  /* ---------- 面板 UI ---------- */
  function buildUI() {
    // 防御：若已存在旧节点（异常重复注入），先清理，保证全局只有一个面板
    Array.prototype.forEach.call(
      document.querySelectorAll('#ds-work-panel, #ds-work-ball, #ds-work-style'),
      function (n) { n.remove(); }
    );
    var style = document.createElement('style');
    style.id = 'ds-work-style';
    style.textContent = CSS;
    document.documentElement.appendChild(style);

    var panel = document.createElement('div');
    panel.id = 'ds-work-panel';
    panel.innerHTML =
      '<div class="dsw-head" id="dsw-head">' +
      '<span class="dsw-logo"></span>' +
      '<span class="dsw-title">DeepSeek 工作台</span>' +
      '<span id="dsw-dot" style="font-size:10px;color:var(--text2)" title="未检测到聊天输入框">●</span>' +
      '<button class="dsw-min" id="dsw-min" title="收起">—</button>' +
      '</div>' +
      '<div class="dsw-body">' +
      '<div class="dsw-sec">' +
      '<div class="dsw-pathrow">' +
      '<span class="dsw-path none" id="dsw-path" title="">未选择工作目录</span>' +
      '<button class="dsw-btn" id="dsw-pick">选择</button>' +
      '</div>' +
      '<div class="dsw-btnrow">' +
      '<button class="dsw-btn primary' + (state.workMode ? ' stop' : '') + '" id="dsw-inject">' +
      (state.workMode ? '⏹ 停止工作模式' : '🤖 启用工作模式') + '</button>' +
      '<button class="dsw-btn" id="dsw-files-btn">📂 文件树</button>' +
      '<button class="dsw-btn" id="dsw-refresh" title="刷新文件树">⟳</button>' +
      '<button class="dsw-btn" id="dsw-history" title="查看执行审计日志">🗂 历史</button>' +
      '</div>' +
      '<div class="dsw-toggles">' +
      '<label><input type="checkbox" id="dsw-auto"' + (state.autoSend ? ' checked' : '') + '>自动回传结果</label>' +
      '<label><input type="checkbox" id="dsw-confirm"' + (state.confirmDanger ? ' checked' : '') + '>删除前确认</label>' +
      '<label><input type="checkbox" id="dsw-confirm-exec"' + (state.confirmExec ? ' checked' : '') + '>命令前确认</label>' +
      '<label><input type="checkbox" id="dsw-preview"' + (state.previewWrite ? ' checked' : '') + '>写入预览</label>' +
      '</div>' +
      '</div>' +
      '<div class="dsw-files" id="dsw-files"></div>' +
      '<div class="dsw-log" id="dsw-log"></div>' +
      '</div>';

    var ball = document.createElement('div');
    ball.id = 'ds-work-ball';
    ball.title = 'DeepSeek 工作台';
    // 终端提示符图标（> _），呼应 Agent / 命令执行能力
    ball.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" ' +
      'stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M5 7l5 5-5 5"/><path d="M13 17h6"/></svg>';

    document.body.appendChild(panel);
    document.body.appendChild(ball);

    // 位置恢复
    var pos = lsGet(LS.pos, '');
    if (pos && pos.indexOf(',') > 0) {
      var p = pos.split(',');
      panel.style.left = p[0];
      panel.style.top = p[1];
      panel.style.right = 'auto';
    }
    // 折叠状态
    function applyCollapsed(c) {
      panel.style.display = c ? 'none' : 'flex';
      ball.style.display = c ? 'flex' : 'none';
      lsSet(LS.collapsed, c ? '1' : '0');
    }
    applyCollapsed(lsGet(LS.collapsed, '0') === '1');
    ball.onclick = function () { applyCollapsed(false); };
    panel.querySelector('#dsw-min').onclick = function () { applyCollapsed(true); };

    // 拖动
    var head = panel.querySelector('#dsw-head');
    head.addEventListener('mousedown', function (e) {
      if (e.target && e.target.closest && e.target.closest('button')) return;
      var rect = panel.getBoundingClientRect();
      var offX = e.clientX - rect.left;
      var offY = e.clientY - rect.top;
      function move(ev) {
        var x = Math.min(Math.max(0, ev.clientX - offX), window.innerWidth - 60);
        var y = Math.min(Math.max(0, ev.clientY - offY), window.innerHeight - 40);
        panel.style.left = x + 'px';
        panel.style.top = y + 'px';
        panel.style.right = 'auto';
      }
      function up() {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        lsSet(LS.pos, panel.style.left + ',' + panel.style.top);
      }
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
      e.preventDefault();
    });

    // 文件树展开状态
    var filesBox = panel.querySelector('#dsw-files');
    if (lsGet(LS.filesOpen, '0') === '1') filesBox.classList.add('open');

    // 事件
    panel.querySelector('#dsw-pick').onclick = function () {
      invoke('pick_workspace').then(function (p) {
        if (p) {
          setWs(p);
          lsSet(LS.ws, p);
          log('ok', '已选择工作目录：' + p);
          refreshTree();
        }
      }, function (err) { log('err', '选择目录失败：' + strErr(err)); });
    };
    panel.querySelector('#dsw-inject').onclick = function () {
      var btn = this;
      // 已开启 => 停止
      if (state.workMode) {
        state.workMode = false;
        lsSet(LS.workMode, '0');
        stopAwaitAI(); // 停止自动续行
        updateWorkBtn();
        log('info', '⏹ 工作模式已停止：AI 的新指令块将只记录，不再自动执行');
        return;
      }
      // 未开启 => 无条件立即开启（模式只受此按钮控制，不因发送失败而关闭）
      if (!state.workspace) { log('err', '请先点击「选择」指定工作目录'); return; }
      state.workMode = true;
      lsSet(LS.workMode, '1');
      agentRound = 0;
      updateWorkBtn();
      log('ok', '🚀 工作模式已启用：AI 回复中的指令块将自动执行，无指令块时自动续行');
      // 协议提示词发送失败不影响模式开启，提供重试入口
      if (!findChatInput()) {
        log('err', '未检测到聊天输入框：请登录并进入对话页面后，点下面的「重发协议提示」');
        addPromptRetry(state.workspace);
        return;
      }
      // 异步取环境信息（OS/已装工具）拼入提示词，取不到用基础版
      ipc('env_info').then(function (env) {
        if (sendMessage(buildPrompt(state.workspace, env), '工作模式提示')) {
          startAwaitAI(); // 提示词已发送，开始等待 AI 响应
        } else {
          addPromptRetry(state.workspace);
        }
      }, function () {
        if (sendMessage(buildPrompt(state.workspace, null), '工作模式提示')) {
          startAwaitAI();
        } else {
          addPromptRetry(state.workspace);
        }
      });
    };
    function addPromptRetry(ws) {
      var item = addLog('info', '协议提示词未发送成功');
      if (!item) return;
      var b = mkBtn('重发协议提示');
      b.onclick = function () {
        try { item.removeChild(b); } catch (e) {}
        if (sendMessage(buildPrompt(ws), '工作模式提示')) {
          startAwaitAI(); // 提示词重发成功，开始等待 AI 响应
        } else {
          addPromptRetry(ws);
        }
      };
      item.appendChild(b);
    }
    function updateWorkBtn() {
      var b = document.getElementById('dsw-inject');
      if (!b) return;
      if (state.workMode) {
        b.textContent = '⏹ 停止工作模式';
        b.classList.add('stop');
      } else {
        b.textContent = '🤖 启用工作模式';
        b.classList.remove('stop');
      }
    }
    panel.querySelector('#dsw-files-btn').onclick = function () {
      filesBox.classList.toggle('open');
      lsSet(LS.filesOpen, filesBox.classList.contains('open') ? '1' : '0');
      if (filesBox.classList.contains('open')) refreshTree();
    };
    panel.querySelector('#dsw-refresh').onclick = function () { refreshTree(); };
    panel.querySelector('#dsw-history').onclick = function () { showHistory(); };
    panel.querySelector('#dsw-auto').onchange = function (e) {
      state.autoSend = e.target.checked;
      lsSet(LS.auto, state.autoSend ? '1' : '0');
    };
    panel.querySelector('#dsw-confirm').onchange = function (e) {
      state.confirmDanger = e.target.checked;
      lsSet(LS.confirm, state.confirmDanger ? '1' : '0');
    };
    panel.querySelector('#dsw-confirm-exec').onchange = function (e) {
      state.confirmExec = e.target.checked;
      lsSet(LS.confirmExec, state.confirmExec ? '1' : '0');
    };
    panel.querySelector('#dsw-preview').onchange = function (e) {
      state.previewWrite = e.target.checked;
      lsSet(LS.preview, state.previewWrite ? '1' : '0');
    };

    if (state.workspace) setWs(state.workspace);
    detectDark();
  }
  function setWs(p) {
    state.workspace = p;
    atCache = {}; // 工作目录变了，@ 列表缓存作废
    var el = document.getElementById('dsw-path');
    if (el) {
      el.textContent = p;
      el.title = p;
      el.classList.remove('none');
    }
  }

  /* ---------- 深色模式跟随：按页面背景亮度自动切换面板主题 ---------- */
  function detectDark() {
    var dark = false;
    try {
      var de = document.documentElement;
      // 常见暗色类名/属性标记
      if ((' ' + de.className + ' ' + (document.body ? ' ' + document.body.className : '')).indexOf('dark') >= 0 ||
          de.getAttribute('data-theme') === 'dark') {
        dark = true;
      } else {
        // 兜底：按 body 背景亮度判断
        var bg = getComputedStyle(document.body).backgroundColor;
        var m = bg.match(/\d+/g);
        if (m && m.length >= 3) {
          dark = (0.299 * +m[0] + 0.587 * +m[1] + 0.114 * +m[2]) < 128;
        }
      }
    } catch (e) {}
    var panel = document.getElementById('ds-work-panel');
    if (panel) panel.classList.toggle('dark', dark);
    var popup = document.getElementById('ds-at-popup');
    if (popup) popup.classList.toggle('dark', dark);
  }

  /* ---------- 初始化 ---------- */
  function startObserver() {
    var mo = new MutationObserver(function () { scheduleScan(); });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    // 页面已有内容（历史消息）一律标记为已见，不执行
    setTimeout(markAllSeen, 3000);
  }
  function init() {
    buildUI();
    startObserver();
    installFetchHook(); // 安装网络拦截（override fetch），捕获 AI 流式响应
    setTimeout(detectDark, 800); // 页面样式就绪后先检测一次主题

    // 恢复上次的工作目录
    var saved = lsGet(LS.ws, '');
    if (saved) {
      ipc('set_workspace', { path: saved }).then(function (p) {
        setWs(p);
        log('ok', '已恢复工作目录：' + p);
        refreshTree();
      }, function () {
        lsSet(LS.ws, '');
        log('info', '上次的工作目录已不可用，请重新选择');
      });
    }

    // 工作模式跨启动持久：上次开启则提示仍在运行
    if (state.workMode) {
      log('ok', '🚀 工作模式运行中：AI 回复中的指令块将自动执行，无指令块时自动续行');
      // 恢复续行等待：AI 可能正在生成，开始监控响应
      if (findChatInput()) startAwaitAI();
    }

    /* ---------- @ 引用事件接线 ---------- */
    // 输入时检测光标前是否有 @触发串
    document.addEventListener('input', function (e) {
      var t = e.target;
      if (!t || atSuppress || state.sending) return;
      if (t.tagName !== 'TEXTAREA' && t.isContentEditable !== true) return;
      if (t !== findChatInput()) return;
      var q = atParseQuery(atGetTextBeforeCaret(t));
      if (q === null) { atClose(); return; }
      atUI.query = q;
      atShow(t, q);
    }, true);
    // 弹窗键盘导航：↑↓ 选择，Enter/Tab 确认（文件夹=进入 / 文件=插入内容），
    // Shift+Enter 对文件夹插入目录树，Esc 关闭
    document.addEventListener('keydown', function (e) {
      if (!atUI.popup || !atUI.items.length) return;
      if (e.isComposing) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); e.stopPropagation();
        atMove(e.key === 'ArrowDown' ? 1 : -1);
      } else if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault(); e.stopPropagation();
        var en = atUI.active >= 0 ? atUI.items[atUI.active] : null;
        if (!en) return;
        if (en.__up) atUp();
        else if (en.is_dir) { if (e.shiftKey) atPick(en); else atEnterDir(en); }
        else atPick(en);
      } else if (e.key === 'Escape') {
        atClose();
      }
    }, true);
    // 点击弹窗外任意位置关闭
    document.addEventListener('mousedown', function (e) {
      if (!atUI.popup) return;
      if (atUI.popup.contains(e.target)) return;
      atClose();
    }, true);

    // 会话切换检测：历史消息一律标记为已见，避免旧指令块被重复执行
    var lastHref = location.href;
    setInterval(function () {
      if (location.href === lastHref) return;
      lastHref = location.href;
      markAllSeen();
      seenKeys.clear();
    }, 400);

    // 面板被页面移除则自动重建
    setInterval(function () {
      if (!document.getElementById('ds-work-panel')) buildUI();
    }, 5000);

    // 状态指示灯：聊天输入框是否可用；同时跟随页面明暗主题
    setInterval(function () {
      detectDark();
      var dot = document.getElementById('dsw-dot');
      if (!dot) return;
      var ok = !!findChatInput();
      dot.style.color = ok ? 'var(--ok)' : 'var(--text2)';
      dot.title = ok ? '已检测到聊天输入框' : '未检测到聊天输入框（未登录？）';
    }, 6000);
  }

  if (document.body) init();
  else document.addEventListener('DOMContentLoaded', init);
})();
