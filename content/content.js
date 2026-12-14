/**
 * 内容脚本：识别任意页面上的输入框（含 Shadow DOM），翻译后原地替换。
 *
 * 设计要点
 * - 用 capture 阶段监听 keydown，第 N 次空格会被拦截，不进入输入框
 * - 用 e.isComposing / keyCode 229 排除中文输入法选词时空格的误触发
 * - **用 event.composedPath() 找输入框**，而不是只看 e.target：
 *   事件发生在 Shadow DOM 里时，e.target 会被重定向到宿主元素，
 *   光看 e.target 永远拿不到真正的 <input> / contenteditable。
 *   新版 Reddit（shreddit）整套编辑器都建在 web component 的 open shadow root 里，
 *   不穿透就等于插件在 Reddit 上完全没生效。
 * - **悬浮按钮挂在 body 上、用 fixed 定位**，不挂在输入框旁边：
 *   Reddit 把编辑器通过 slot 分配进 shadow root，插在旁边的兄弟节点是 unslotted 的，
 *   在文档里存在却永远不会被渲染 —— 按钮等于没画。
 *   按钮本身放进自己的 shadow root，页面 CSS 改不动它。
 * - 回填时用原生 value setter + input 事件，兼容 React / Vue 受控组件；
 *   contenteditable 优先用 execCommand('insertText')，保留撤销栈，
 *   且编辑器能收到浏览器原生派发的 input 事件。
 */

(function () {
  'use strict';

  // 防止重复注入（声明式注入 + 后台补注入可能同时发生，重复注册会导致计数翻倍）
  if (window.__shunshouTranslateLoaded) return;
  window.__shunshouTranslateLoaded = true;

  const DEFAULTS = {
    enabled: true,
    providers: [],
    targetLang: 'en',
    triggerCount: 3,
    triggerWindow: 500,
    blacklist: ['mail.google.com', 'docs.google.com'],
    // 白名单：留空 = 所有网站都启用；填了就只在这些站点生效
    siteWhitelist: [],
    // 悬浮按钮：聚焦输入框时在框内右下角出现一个「译」，点一下就翻译
    floatingButton: true,
    maxChars: 8000,
    engines: { google: true, local: false }
  };

  let settings = { ...DEFAULTS };
  let active = false;

  let spaceCount = 0;
  let lastSpaceAt = 0;
  let lastEl = null;
  let busy = false;

  /* ------------------------------- 配置加载 ------------------------------- */

  async function loadSettings() {
    let stored = {};
    try {
      stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
    } catch (_) {
      return;
    }
    settings = { ...DEFAULTS, ...stored };

    // 内容脚本不需要、也不应该持有 API Key。
    // 它只关心「这家配没配 Key」，所以读完立刻把密钥摘掉，只留一个布尔值。
    // 真正的翻译请求由后台 Service Worker 发起，Key 全程不进内容脚本所在的世界。
    settings.providers = (Array.isArray(settings.providers) ? settings.providers : []).map((p) => ({
      id: (p && p.id) || '',
      enabled: !(p && p.enabled === false),
      endpoint: (p && p.endpoint) || '',
      model: (p && p.model) || '',
      hasKey: !!(p && p.apiKey)
    }));

    active = !!settings.enabled && isSiteAllowed();
    syncFab();
  }

  /** 域名规则匹配：完全相等，或作为子域名命中 */
  function hostMatches(host, rule) {
    const r = String(rule || '').trim().toLowerCase();
    if (!r) return false;
    return host === r || host.endsWith('.' + r);
  }

  /**
   * 当前站点是否启用。
   * - 黑名单命中 → 停用（弹窗里的「在此网站停用」也是写这里）
   * - 白名单非空且没命中 → 停用（用户只想在几个站点用）
   */
  function isSiteAllowed() {
    const host = location.hostname;
    if (!host) return true;

    const blacklist = Array.isArray(settings.blacklist) ? settings.blacklist : [];
    if (blacklist.some((rule) => hostMatches(host, rule))) return false;

    const whitelist = Array.isArray(settings.siteWhitelist) ? settings.siteWhitelist : [];
    if (whitelist.length && !whitelist.some((rule) => hostMatches(host, rule))) return false;

    return true;
  }

  /** 供弹窗显示「为什么这个站点没生效」 */
  function siteStatus() {
    const host = location.hostname;
    const blacklist = Array.isArray(settings.blacklist) ? settings.blacklist : [];
    if (blacklist.some((rule) => hostMatches(host, rule))) {
      return { allowed: false, reason: 'blacklist' };
    }
    const whitelist = Array.isArray(settings.siteWhitelist) ? settings.siteWhitelist : [];
    if (whitelist.length && !whitelist.some((rule) => hostMatches(host, rule))) {
      return { allowed: false, reason: 'whitelist' };
    }
    return { allowed: true, reason: '' };
  }

  /** 至少有一家服务商配好了 Key / 地址 / 模型 */
  function hasUsableProvider() {
    const list = Array.isArray(settings.providers) ? settings.providers : [];
    return list.some(
      (p) => p && p.enabled !== false && p.hasKey && p.endpoint && p.model
    );
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      loadSettings();
    });
  } catch (_) {
    /* ignore */
  }

  /* ------------------------------- 输入框判定 ------------------------------- */

  const TEXT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'number']);

  /** 普通文本框（input / textarea） */
  function isTextField(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;

    if (tag === 'TEXTAREA') return !el.disabled && !el.readOnly;

    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (!TEXT_TYPES.has(type)) return false;
      return !el.disabled && !el.readOnly;
    }

    return false;
  }

  /**
   * 往上找真正的「编辑宿主」。
   *
   * contenteditable 里点到的可能是 <b>、<span> 这些子节点，
   * 它们自身的 isContentEditable 也是 true —— 直接当成输入框，
   * 读出来的就只有加粗的那几个字。这里取**最外层**那个可编辑元素，
   * 那才是编辑器真正管理的节点。
   */
  function editingHostOf(el) {
    let node = el;
    let host = null;
    while (node && node.nodeType === 1) {
      if (node.isContentEditable === true) host = node;
      node = node.parentElement;
    }
    return host;
  }

  /**
   * 判断一个节点是不是「可以翻译的输入框」；是的话返回该翻译的节点，不是返回 null。
   */
  function asEditable(node) {
    if (!node || node.nodeType !== 1) return null;
    if (isTextField(node)) return node;
    if (node.isContentEditable === true) return editingHostOf(node) || node;
    return null;
  }

  /**
   * 在一个 open shadow root 里找输入框。
   * closed 模式的 shadow root 外部拿不到（el.shadowRoot 为 null），
   * 那种情况任何扩展都读不了，只能靠用户手动把内容复制到弹窗里翻译。
   */
  function searchShadowEditable(host) {
    const root = host && host.shadowRoot;
    if (!root) return null;

    // 阴影树里当前聚焦的那个优先 —— 用户正在用的就是这个
    const focused = root.activeElement;
    if (focused && focused !== host) {
      const hit = asEditable(focused) || searchShadowEditable(focused);
      if (hit) return hit;
    }

    const candidates = root.querySelectorAll(
      'input, textarea, [contenteditable="true"], [contenteditable="plaintext-only"], [contenteditable=""]'
    );
    for (let i = 0; i < candidates.length; i += 1) {
      const hit = asEditable(candidates[i]);
      if (hit) return hit;
    }

    // 嵌套的 shadow root
    const hosts = root.querySelectorAll('*');
    for (let i = 0; i < hosts.length; i += 1) {
      if (hosts[i].shadowRoot) {
        const hit = searchShadowEditable(hosts[i]);
        if (hit) return hit;
      }
    }

    return null;
  }

  /** 从任意节点出发（含钻进 open shadow root）找一个输入框 */
  function searchEditable(node) {
    let el = node;
    let depth = 0;
    while (el && el.nodeType === 1 && depth < 12) {
      const hit = asEditable(el);
      if (hit) return hit;
      const inner = searchShadowEditable(el);
      if (inner) return inner;
      el = el.parentElement;
      depth += 1;
    }
    return null;
  }

  /**
   * 从一个事件里解析出真正要翻译的输入框。
   *
   * 关键在 composedPath()：Shadow DOM 内部发生的事件，
   * e.target 会被重定向成宿主（<shreddit-text-field> 这种），
   * 而 composedPath() 会把影子树内部的节点原样列出来。
   */
  function resolveEditable(event) {
    if (event) {
      let path = null;
      try {
        path = typeof event.composedPath === 'function' ? event.composedPath() : null;
      } catch (_) {
        path = null;
      }
      if (path && path.length) {
        for (let i = 0; i < path.length; i += 1) {
          const hit = asEditable(path[i]);
          if (hit) return hit;
        }
      }
      const direct = asEditable(event.target);
      if (direct) return direct;
    }
    return searchEditable(event ? event.target : null);
  }

  /**
   * 当前获得焦点的输入框（弹窗「翻译当前输入框」用）。
   * 焦点在 shadow root 里时，document.activeElement 拿到的是宿主，
   * 要一层层往下钻到 shadowRoot.activeElement。
   */
  function activeEditable() {
    let el = document.activeElement;
    let depth = 0;
    while (el && el.nodeType === 1 && depth < 12) {
      const hit = asEditable(el);
      if (hit) return hit;

      const root = el.shadowRoot;
      if (root) {
        const inner = root.activeElement;
        if (inner && inner !== el) {
          el = inner;
          depth += 1;
          continue;
        }
        const found = searchShadowEditable(el);
        if (found) return found;
      }
      break;
    }
    return null;
  }

  /* ------------------------------- 读写输入框 ------------------------------- */

  function readField(el) {
    if (el.isContentEditable) return el.innerText || el.textContent || '';
    return el.value || '';
  }

  /** 派发一个能冒泡、也能穿过 shadow 边界的 input 事件 */
  function dispatchInput(el) {
    try {
      el.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          composed: true,
          inputType: 'insertText',
          data: null
        })
      );
      return;
    } catch (_) {
      /* 老浏览器没有 InputEvent，退回普通 Event */
    }
    try {
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    } catch (_) {
      /* ignore */
    }
  }

  /**
   * 往 contenteditable 里写文本。
   *
   * 首选 execCommand('insertText')：它是浏览器原生的编辑动作，
   * 会自己派发 input 事件，编辑器（React 状态、富文本模型）能正确收到，
   * 用户的 Ctrl+Z 撤销栈也还在。
   *
   * 兜底才是 textContent + 手动派发 input ——
   * 只改 textContent 不派发事件的话，React 受控组件下一次重渲染
   * 会把译文冲掉，用户看到的现象是「翻译完又变回中文」。
   */
  function writeEditable(el, text) {
    try {
      el.focus({ preventScroll: true });
    } catch (_) {
      try {
        el.focus();
      } catch (_) {
        /* ignore */
      }
    }

    let ok = false;
    try {
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
        ok = document.execCommand('insertText', false, text);
        sel.removeAllRanges();
      }
    } catch (_) {
      ok = false;
    }

    if (!ok) {
      el.textContent = text;
      dispatchInput(el);
    }

    return ok;
  }

  function writeField(el, text) {
    if (el.isContentEditable) {
      writeEditable(el, text);
      return;
    }

    const proto =
      el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && typeof desc.set === 'function') desc.set.call(el, text);
    else el.value = text;

    dispatchInput(el);
  }

  /**
   * 写完之后回读一次。
   *
   * 受控组件（React / Vue）会在下一帧用状态里的值重渲染，
   * 如果那一步把我们的译文冲掉了，这里补写一次。
   * 只有「内容已经变回翻译前的样子」时才补 —— 用户中途改过就不动它。
   */
  function verifyWrite(el, source, text) {
    window.setTimeout(() => {
      const current = stripTail(readField(el));
      if (current === source || current.trim() === source.trim()) {
        writeField(el, text);
      }
    }, 80);
  }

  function stripTail(text) {
    return String(text || '').replace(/[\s\u00a0]+$/, '');
  }

  /* ------------------------------- 悬浮按钮 ------------------------------- */

  /*
   * 为什么按钮要放进自己的 shadow root：
   *   页面 CSS（`button { all: unset }`、`button { display: none }` 这类）
   *   能把普通按钮改得面目全非。放进 shadow root 后页面样式进不来，
   *   按钮长什么样完全由我们说了算。
   *
   * 为什么挂在 body 上而不是输入框旁边：
   *   Reddit 这类站点把编辑器通过 <slot name="rte"> 分配进 shadow root，
   *   输入框的「邻居节点」如果没有对应的 slot，就是 unslotted 的 ——
   *   在 document 里存在，但永远不会被渲染出来。
   */

  const FAB_CSS = `
:host { all: initial; }
.sst-fab {
  all: unset;
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  /* 颜色跟着 logo 走（#3b5bdb）—— 之前用的是旧版青绿，
     换成新 logo 之后这个按钮就成了界面上唯一没跟上的地方 */
  border: 1px solid rgba(59, 91, 219, .22);
  background: #ffffff;
  color: #3b5bdb;
  font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  cursor: pointer;
  user-select: none;
  pointer-events: auto;
  box-shadow: 0 2px 8px rgba(15, 23, 42, .18);
  opacity: 0;
  transform: translateY(-2px);
  transition: opacity .12s ease, transform .12s ease, background .12s ease, border-color .12s ease;
}
.sst-fab--on { opacity: 1; transform: none; }
.sst-fab:hover { background: #eef1fe; border-color: rgba(59, 91, 219, .38); }
.sst-fab:active { transform: scale(.94); }
.sst-fab--busy { color: #b45309; border-color: rgba(180, 83, 9, .35); }
@media (prefers-color-scheme: dark) {
  .sst-fab {
    background: #1b2230;
    color: #93b0ff;
    border-color: rgba(255, 255, 255, .16);
    box-shadow: 0 2px 10px rgba(0, 0, 0, .5);
  }
  .sst-fab:hover { background: #232c3d; border-color: rgba(147, 176, 255, .34); }
}
@media (prefers-reduced-motion: reduce) {
  .sst-fab { transition: none; transform: none; }
}
`;

  let fabHost = null;
  let fabBtn = null;
  let fabTarget = null;

  function ensureFab() {
    if (fabBtn && fabHost && fabHost.isConnected) return fabBtn;

    fabHost = document.createElement('div');
    fabHost.setAttribute('data-sst-fab', '');
    const st = fabHost.style;
    st.setProperty('position', 'fixed', 'important');
    st.setProperty('top', '0', 'important');
    st.setProperty('left', '0', 'important');
    st.setProperty('width', '0', 'important');
    st.setProperty('height', '0', 'important');
    st.setProperty('margin', '0', 'important');
    st.setProperty('padding', '0', 'important');
    st.setProperty('border', '0', 'important');
    st.setProperty('background', 'transparent', 'important');
    st.setProperty('overflow', 'visible', 'important');
    st.setProperty('pointer-events', 'none', 'important');
    st.setProperty('z-index', '2147483647', 'important');

    const root = fabHost.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = FAB_CSS;
    root.appendChild(style);

    fabBtn = document.createElement('button');
    fabBtn.type = 'button';
    fabBtn.className = 'sst-fab';
    fabBtn.textContent = '译';
    root.appendChild(fabBtn);

    // 别把焦点从输入框抢走 —— 有些编辑器一失焦就提交/重置内容
    fabBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    fabBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      onFabClick();
    });

    (document.body || document.documentElement).appendChild(fabHost);
    return fabBtn;
  }

  function positionFab(el) {
    const node = ensureFab();
    const rect = el.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) {
      hideFab();
      return;
    }

    const w = node.offsetWidth || 26;
    const h = node.offsetHeight || 26;

    // 默认贴在输入框内部右下角
    let left = rect.right - w - 6;
    let top = rect.bottom - h - 6;

    // 框太小放不下（单行输入框、窄侧栏）就挪到框外右侧
    if (rect.height < h + 12 || rect.width < w + 12) {
      left = rect.right + 6;
      top = rect.top + Math.max(0, (rect.height - h) / 2);
      if (left + w > window.innerWidth - 8) {
        left = Math.max(8, rect.left - w - 6);
      }
    }

    left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
    top = Math.max(8, Math.min(top, window.innerHeight - h - 8));

    node.style.position = 'absolute';
    node.style.left = Math.round(left) + 'px';
    node.style.top = Math.round(top) + 'px';
  }

  function showFab(el) {
    if (!settings.floatingButton || !el) {
      hideFab();
      return;
    }
    const node = ensureFab();
    if (!fabHost.isConnected) {
      (document.body || document.documentElement).appendChild(fabHost);
    }
    fabTarget = el;
    node.title = '翻译成 ' + langLabel(settings.targetLang);
    node.classList.add('sst-fab--on');
    positionFab(el);
  }

  function hideFab() {
    fabTarget = null;
    if (fabBtn) fabBtn.classList.remove('sst-fab--on');
  }

  /** 配置变化后同步按钮的显隐（比如用户把悬浮按钮关掉了） */
  function syncFab() {
    if (!active || !settings.floatingButton) hideFab();
  }

  async function onFabClick() {
    const el = fabTarget || activeEditable();
    if (!el) {
      showToast(null, '没有找到正在输入的输入框', 'error', null, 3000);
      return;
    }
    await runTranslate(el);
  }

  /* ------------------------------- 状态提示 ------------------------------- */

  let toastNode = null;
  let toastTimer = 0;

  function removeToast() {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = 0;
    }
    if (toastNode && toastNode.parentNode) toastNode.parentNode.removeChild(toastNode);
    toastNode = null;
  }

  function showToast(anchor, message, kind, onAction, ttl) {
    removeToast();

    const node = document.createElement('div');
    node.className = 'sst-toast sst-toast--' + kind;

    const label = document.createElement('span');
    label.className = 'sst-toast__label';
    label.textContent = message;
    node.appendChild(label);

    if (kind === 'loading') {
      const spin = document.createElement('span');
      spin.className = 'sst-toast__spinner';
      node.appendChild(spin);
    }

    if (typeof onAction === 'function') {
      node.classList.add('sst-toast--clickable');
      node.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onAction();
      });
    }

    (document.body || document.documentElement).appendChild(node);
    toastNode = node;

    // 定位到输入框右下角（没有锚点就放在屏幕右上角）
    let left;
    let top;
    const width = node.offsetWidth || 160;
    const height = node.offsetHeight || 26;

    if (anchor && typeof anchor.getBoundingClientRect === 'function') {
      const rect = anchor.getBoundingClientRect();
      left = rect.right - width;
      top = rect.bottom + 6;
      if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 6);
    } else {
      left = window.innerWidth - width - 16;
      top = 16;
    }

    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));

    node.style.left = Math.round(left) + 'px';
    node.style.top = Math.round(top) + 'px';

    if (ttl) {
      toastTimer = window.setTimeout(() => {
        toastNode = null;
        if (node.parentNode) node.parentNode.removeChild(node);
      }, ttl);
    }
  }

  function openOptions() {
    try {
      chrome.runtime.sendMessage({ type: 'openOptions' });
    } catch (_) {
      /* ignore */
    }
  }

  /* ------------------------------- 触发逻辑 ------------------------------- */

  function resetCounter() {
    spaceCount = 0;
    lastEl = null;
  }

  function onKeyDown(e) {
    if (!active) return;

    const isSpace = e.key === ' ' || e.code === 'Space' || e.keyCode === 32;
    if (!isSpace) {
      resetCounter();
      return;
    }

    // 输入法组合中（选词用的空格）不计数
    if (e.isComposing || e.keyCode === 229) {
      resetCounter();
      return;
    }

    if (e.ctrlKey || e.altKey || e.metaKey) {
      resetCounter();
      return;
    }

    const el = resolveEditable(e);
    if (!el) {
      resetCounter();
      return;
    }

    const now = Date.now();
    if (el !== lastEl || now - lastSpaceAt > settings.triggerWindow) spaceCount = 0;

    spaceCount += 1;
    lastSpaceAt = now;
    lastEl = el;

    if (spaceCount < settings.triggerCount) return;

    spaceCount = 0;

    // 拦截最后一次空格，不让它进入输入框
    e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();

    if (busy) return;
    runTranslate(el);
  }

  async function runTranslate(el, attempt) {
    const raw = readField(el);
    const source = stripTail(raw);

    if (!source.trim()) {
      showToast(el, '输入框里还没有内容', 'error', null, 2500);
      return { ok: false, error: 'empty' };
    }

    if (source.length > settings.maxChars) {
      showToast(el, `内容太长（${source.length} 字），上限 ${settings.maxChars} 字`, 'error', null, 4000);
      return { ok: false, error: 'too_long' };
    }

    const engines = settings.engines || {};

    // 免费引擎能用的话，没配 AI 服务商也能翻译 —— 不再一刀切地拦人
    if (!hasUsableProvider() && !engines.google && !engines.local) {
      showToast(el, '还没配置翻译服务，点这里去设置', 'error', openOptions, 6000);
      return { ok: false, error: 'no_service' };
    }

    busy = true;
    showToast(el, '翻译中…', 'loading');
    if (fabBtn) fabBtn.classList.add('sst-fab--busy');

    // 免费额度偶尔会限流，超过 3.5 秒还没回来就说明在自动重试
    const slowTimer = window.setTimeout(() => {
      showToast(el, '翻译中…（服务繁忙，自动重试中）', 'loading');
    }, 3500);

    let resp = null;

    // ① 离线引擎：模型在本机，实测 11–31ms，最快
    if (engines.local) {
      const r = await localTranslate(source);
      if (r.ok) resp = r;
    }

    // ② 谷歌免费通道：零配置，实测约 0.5 秒，质量比离线模型更好
    if (!resp && engines.google) {
      try {
        const r = await chrome.runtime.sendMessage({ type: 'translateFree', text: source });
        if (r && r.ok) resp = r;
      } catch (_) {
        /* 后台不通就往下走 AI 服务商 */
      }
    }

    // ③ 免费引擎都没成 → 走 AI 服务商故障转移（原有逻辑）
    // skipFree：免费通道上面已经试过了，别让后台再试一遍
    if (!resp) {
      try {
        resp = await chrome.runtime.sendMessage({ type: 'translate', text: source, skipFree: true });
      } catch (_) {
        resp = { ok: false, error: '与插件后台通信失败，刷新页面后重试' };
      }
    }

    clearTimeout(slowTimer);
    busy = false;
    if (fabBtn) fabBtn.classList.remove('sst-fab--busy');

    if (!resp) resp = { ok: false, error: '没有收到后台响应' };

    if (!resp.ok) {
      // 只清理触发用的尾随空格，不动用户后续输入
      if (readField(el) === raw) writeField(el, source);

      const message = resp.error || '翻译失败';
      const code = resp.code || '';

      // 优先按**错误码**判断，别猜中文文案 —— 服务端返回的原话里可能碰巧带
      // 「模型」「Key」这类词（智谱的 429 就写着「该模型当前访问量过大」），
      // 只看文案会把「限流，等会儿就好」误判成「配置错了，去改设置」。
      const CONFIG_CODES = new Set([
        'auth',
        'notfound',
        'model_retired',
        'no_key',
        'no_endpoint',
        'no_model',
        'no_provider'
      ]);
      const RETRY_CODES = new Set(['rate_limit', 'timeout', 'server', 'network', 'parse', 'empty']);

      const isConfigError =
        CONFIG_CODES.has(code) ||
        /API Key|接口地址|没有填写|没有可翻译|模型已下线|都已下线|模型已不可用/.test(message);
      const retryable =
        !isConfigError && (RETRY_CODES.has(code) || /限流|频繁|繁忙|网络|超时|失败|服务端/.test(message));

      if (retryable && !attempt) {
        showToast(el, `${message} · 点击重试`, 'error', () => runTranslate(el, 1), 12000);
      } else {
        showToast(el, message, 'error', openOptions, isConfigError ? 9000 : 6000);
      }
      return { ok: false, error: message, code };
    }

    // 若翻译期间内容已被改动，则不覆盖，改为复制译文
    const current = stripTail(readField(el));
    const unchanged = current === source || current.trim() === source.trim();

    if (!unchanged) {
      copyText(resp.text);
      showToast(el, '内容已变动，译文已复制到剪贴板', 'success', null, 4000);
      return { ok: true, copied: true };
    }

    writeField(el, resp.text);
    verifyWrite(el, source, resp.text);

    const lang = langLabel(settings.targetLang);
    let detail = '';
    if (resp.cached) {
      detail = ' · 缓存命中';
    } else {
      const secs = resp.ms ? ` · ${(resp.ms / 1000).toFixed(1)}s` : '';
      // 免费引擎报一下是哪一层干的活（离线 / 谷歌），方便判断要不要留
      const via =
        resp.triedCount > 1
          ? ` · 已切到 ${resp.providerName}`
          : resp.free
            ? ` · ${resp.providerName}`
            : '';
      detail = secs + via;
    }

    showToast(el, `已翻译 → ${lang}${detail}`, 'success', null, 1800);
    return { ok: true, text: resp.text };
  }

  function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text);
      }
    } catch (_) {
      /* ignore */
    }
  }

  function langLabel(key) {
    const map = {
      en: 'English',
      zh: '简体中文',
      'zh-TW': '繁體中文',
      ja: '日本語',
      ko: '한국어',
      de: 'Deutsch',
      fr: 'Français',
      es: 'Español',
      ru: 'Русский',
      pt: 'Português',
      it: 'Italiano',
      ar: 'العربية',
      th: 'ไทย',
      vi: 'Tiếng Việt'
    };
    return map[key] || key || 'English';
  }

  /* ---------------------------- 免费引擎：离线翻译 ---------------------------- */

  /*
   * 用的是 Chrome 138+ 内置的 Translator API —— 模型跑在本机，
   * 实测单句 11–31ms（网络接口最快也要 200ms），且永久免费、断网可用。
   *
   * 两个必须知道的约束（都是实测出来的，不是猜的）：
   * 1. 模型每个语向要单独下载（en→zh 约几十 MB），
   *    且**下载时必须有用户手势** —— 三连空格正好是手势，所以内容脚本里能下。
   *    但下载要 20 秒左右，不能卡住用户这一次，所以策略是：
   *    只有 `availability() === 'available'`（已经下好）才用，
   *    没下好的交给设置页去下、这一次直接走谷歌通道。
   * 2. 它**不支持 auto 识别源语言**，必须显式给 sourceLanguage，
   *    所以先用 chrome.i18n.detectLanguage（Chrome 自带 CLD）判一下。
   */

  // Chrome Translator API 支持的语种（官方列表，2026-10 核对）
  const LOCAL_LANGS = new Set([
    'ar', 'bg', 'bn', 'cs', 'da', 'de', 'el', 'en', 'es', 'fi', 'fr', 'he', 'hi',
    'hr', 'hu', 'id', 'it', 'ja', 'kn', 'ko', 'lt', 'mr', 'nl', 'no', 'pl', 'pt',
    'ro', 'ru', 'sk', 'sl', 'sv', 'ta', 'te', 'th', 'tr', 'uk', 'vi', 'zh'
  ]);

  /** 插件语言 key → Translator API 的写法（它只认 zh / zh-Hant，没有 zh-CN） */
  function localLang(key) {
    const k = String(key || '').trim();
    if (k === 'zh' || k === 'zh-CN' || k === 'zh-Hans') return 'zh';
    if (k === 'zh-TW' || k === 'zh-Hant') return 'zh-Hant';
    return k;
  }

  /** 判断源语言：Chrome 自带的 CLD，失败时退回「有没有汉字」这个土办法 */
  async function detectSourceLang(text) {
    try {
      const r = await chrome.i18n.detectLanguage(text);
      const top = r && r.languages && r.languages[0];
      if (top && top.language) return String(top.language).split('-')[0];
    } catch (_) {
      /* ignore */
    }
    return /[\u3400-\u9fff\uf900-\ufaff]/.test(text) ? 'zh' : 'en';
  }

  let localTr = null;
  let localTrKey = '';
  const localDownloading = new Set();

  /**
   * 在后台「踢一脚」把模型下载起来。
   *
   * 为什么不 await：下载要好几十秒，绝不能卡住用户这一次翻译。
   * 为什么不放在设置页统一做：内容脚本里的三连空格是**唯一稳定可用的用户手势**，
   * 而 `Translator.create()` 在模型没下好时强制要求手势。
   * 两边都留着 —— 设置页能下就设置页下（有进度条），
   * 设置页下不了（拿不到 API）时这里兜底，下一次触发就能用上。
   */
  function startLocalDownload(from, to) {
    const key = from + '|' + to;
    if (localDownloading.has(key)) return;
    localDownloading.add(key);
    try {
      Translator.create({ sourceLanguage: from, targetLanguage: to })
        .then((t) => {
          localTr = t;
          localTrKey = key;
          console.info('[顺手翻译] 离线翻译模型已就绪：' + key + '（下次触发即可用）');
        })
        .catch((e) => {
          localDownloading.delete(key);
          console.info(
            '[顺手翻译] 离线模型未能开始下载：' + ((e && e.message) || e) + '（不影响翻译，会自动走下一层）'
          );
        });
    } catch (_) {
      localDownloading.delete(key);
    }
  }

  /**
   * 离线引擎翻译。任何一步不满足就返回 ok:false，由上层接着走谷歌 / AI 服务商。
   * 这里刻意不抛错 —— 免费引擎永远只是「加速层」，不能成为失败点。
   */
  async function localTranslate(text) {
    if (typeof Translator === 'undefined') return { ok: false, code: 'no_local' };

    const to = localLang(settings.targetLang);
    if (!LOCAL_LANGS.has(to)) return { ok: false, code: 'no_local' };

    const from = await detectSourceLang(text);
    if (!from || from === to || !LOCAL_LANGS.has(from)) return { ok: false, code: 'no_local' };

    let avail;
    try {
      avail = await Translator.availability({ sourceLanguage: from, targetLanguage: to });
    } catch (_) {
      return { ok: false, code: 'no_local' };
    }

    if (avail !== 'available') {
      // 还没下好。顺手让它开始下载，但**绝不等它**，这一次照常走谷歌通道。
      if (avail === 'downloadable') startLocalDownload(from, to);
      return { ok: false, code: 'local_not_ready' };
    }

    const key = from + '|' + to;

    try {
      if (!localTr || localTrKey !== key) {
        localTr = await Translator.create({ sourceLanguage: from, targetLanguage: to });
        localTrKey = key;
      }
      const t0 = performance.now();
      const out = await localTr.translate(text);
      if (!out) return { ok: false, code: 'empty' };
      return {
        ok: true,
        text: out,
        ms: Math.round(performance.now() - t0),
        providerName: '离线引擎',
        free: true
      };
    } catch (_) {
      // 实例可能已失效（页面切走、模型被回收），清掉下次重建
      localTr = null;
      localTrKey = '';
      return { ok: false, code: 'local_failed' };
    }
  }

  /* ------------------------------- 启动 ------------------------------- */

  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('blur', resetCounter, true);
  window.addEventListener('blur', resetCounter, true);

  /*
   * 聚焦输入框时弹出悬浮按钮。
   *
   * focusin 是 composed 事件，shadow root 内部聚焦也会冒泡到 document，
   * 但 e.target 会被重定向 —— 所以依然要用 composedPath() 去解析真正的输入框。
   */
  document.addEventListener(
    'focusin',
    (e) => {
      if (!active) {
        hideFab();
        return;
      }
      const el = resolveEditable(e);
      if (el) showFab(el);
      else hideFab();
    },
    true
  );

  // 失焦后把按钮收起来（点按钮本身不会失焦：按钮的 mousedown 被 preventDefault 了）
  document.addEventListener(
    'focusout',
    () => {
      window.setTimeout(() => {
        if (!active) {
          hideFab();
          return;
        }
        const el = activeEditable();
        if (el) showFab(el);
        else hideFab();
      }, 0);
    },
    true
  );

  // 页面滚动 / 窗口变化时跟着输入框走
  window.addEventListener(
    'scroll',
    () => {
      if (fabTarget) positionFab(fabTarget);
    },
    true
  );
  window.addEventListener('resize', () => {
    if (fabTarget) positionFab(fabTarget);
  });

  // 供弹出面板做「当前页面是否可用」诊断
  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || typeof msg.type !== 'string') return false;

      if (msg.type === 'ping') {
        const site = siteStatus();
        sendResponse({
          ok: true,
          active: active,
          enabled: !!settings.enabled,
          hasKey: hasUsableProvider(),
          blacklisted: !site.allowed,
          siteReason: site.reason,
          floatingButton: !!settings.floatingButton,
          triggerCount: settings.triggerCount,
          targetLang: settings.targetLang,
          host: location.hostname
        });
        return true;
      }

      // 弹窗里的「翻译当前输入框」：翻译此刻获得焦点的那个框
      if (msg.type === 'translateFocused') {
        const el = activeEditable();
        if (!el) {
          sendResponse({ ok: false, error: '当前页面没有正在输入的输入框' });
          return true;
        }
        runTranslate(el).then((r) => {
          if (!r || !r.ok) {
            const error =
              r && r.error === 'empty'
                ? '输入框里还没有内容'
                : (r && r.error) || '翻译失败';
            sendResponse({ ok: false, error });
            return;
          }
          sendResponse({ ok: true, text: r.text || '', copied: !!r.copied });
        });
        return true;
      }

      return false;
    });
  } catch (_) {
    /* ignore */
  }

  loadSettings().then(() => {
    if (active) {
      console.info(
        '[顺手翻译] 已就绪 · 连敲 ' +
          settings.triggerCount +
          ' 次空格触发 · 目标语言 ' +
          langLabel(settings.targetLang)
      );
    } else {
      console.info(
        '[顺手翻译] 当前页面已停用 · ' +
          (!settings.enabled
            ? '插件被关闭'
            : siteStatus().reason === 'whitelist'
              ? '当前站点不在白名单里'
              : '命中黑名单 ' + location.hostname)
      );
    }
  });
})();
