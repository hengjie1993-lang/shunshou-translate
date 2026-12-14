/**
 * 真机端到端测试：把扩展装进 Chrome，在 Reddit 结构的页面上真敲键、真翻译
 *
 * 与 shadow-test.cjs 的区别：那个是「模拟 chrome API + 注入脚本」，
 * 这个是**真的加载扩展**（真 content script、真 service worker、真网络请求），
 * 走的是谷歌免费通道，不需要任何 API Key。
 *
 * 加载方式：Chrome 137+ 已经删掉 --load-extension，
 * 新办法是 --enable-unsafe-extension-debugging + CDP 的 Extensions.loadUnpacked。
 *
 * 验证：
 *   - 扩展能否被 Chrome 正常加载（清单合法、service worker 注册成功）
 *   - content script 是否真的注入到页面
 *   - shadow root 里的标题框：点悬浮「译」按钮 → 真实英文译文回填
 *   - shadow root 里的正文框：连敲三次空格 → 真实英文译文回填
 *   - 弹窗消息「翻译当前输入框」→ 真实英文译文回填
 *
 * 依赖：playwright-core
 * 运行：
 *   NODE_PATH="<node工作区>/node_modules" \
 *   CHROME_PATH="C:/Program Files/Google/Chrome/Application/chrome.exe" \
 *   node tools/reddit-e2e-test.cjs "<插件目录绝对路径>"
 */

const path = require('path');
const http = require('http');
const os = require('os');
const { spawn } = require('child_process');
const { chromium } = require('playwright-core');

const EXT = process.argv[2];
if (!EXT) {
  console.error('用法: node tools/reddit-e2e-test.cjs "<插件目录绝对路径>"');
  process.exit(2);
}

const HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<title>Reddit 发帖框（真机端到端）</title>
<style>
  body { font: 14px/1.5 sans-serif; margin: 24px; }
  shreddit-text-field, shreddit-composer-input { display: block; margin-bottom: 16px; }
</style>
</head><body>
<shreddit-text-field id="title-field"></shreddit-text-field>
<shreddit-composer-input id="body-field"></shreddit-composer-input>

<script>
  class ShredditTextField extends HTMLElement {
    connectedCallback() {
      if (this.shadowRoot) return;
      const root = this.attachShadow({ mode: 'open' });
      root.innerHTML =
        '<style>input{width:520px;padding:8px;font:14px sans-serif}</style>' +
        '<input type="text" placeholder="An interesting title" />';
    }
  }
  customElements.define('shreddit-text-field', ShredditTextField);

  class ShredditComposerInput extends HTMLElement {
    connectedCallback() {
      if (this.shadowRoot) return;
      const root = this.attachShadow({ mode: 'open' });
      root.innerHTML =
        '<style>div{min-height:100px;border:1px solid #999;padding:8px}</style>' +
        '<div contenteditable="true" role="textbox" data-placeholder-id="body"></div>';
    }
  }
  customElements.define('shreddit-composer-input', ShredditComposerInput);
</script>
</body></html>`;

const log = (...a) => console.log(...a);
const failures = [];
let passed = 0;

function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    log('  ✅', name);
  } else {
    failures.push(name + (detail ? ' —— ' + detail : ''));
    log('  ❌', name, detail ? '→ ' + detail : '');
  }
}

/** 判断文本里有没有英文（译文） */
function hasEnglish(text) {
  return /[A-Za-z]{3,}/.test(String(text || ''));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  log('测试页:', url);

  /* ---------- 起一个带调试端口的 Chrome ---------- */
  const userDataDir = path.join(os.tmpdir(), 'pw-reddit-' + Date.now());
  const port = 9400 + Math.floor(Math.random() * 400);

  const child = spawn(
    process.env.CHROME_PATH,
    [
      `--remote-debugging-port=${port}`,
      '--enable-unsafe-extension-debugging',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      'about:blank'
    ],
    { stdio: 'ignore' }
  );

  let portReady = false;
  for (let i = 0; i < 60; i += 1) {
    await sleep(500);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) { portReady = true; break; }
    } catch (_) { /* 还没起来 */ }
  }
  check('Chrome 调试端口已就绪', portReady);

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const session = await browser.newBrowserCDPSession();

  let extId = '';
  try {
    const res = await session.send('Extensions.loadUnpacked', { path: EXT });
    extId = res.id;
  } catch (e) {
    check('扩展加载成功', false, String(e).slice(0, 300));
  }
  check('扩展被 Chrome 正常加载（Extensions.loadUnpacked 成功）', !!extId);
  log('Extension ID:', extId);

  const ctx = browser.contexts()[0];

  log('--- 等待 service worker ---');
  // Chrome 自带一批组件扩展也会注册 service worker，
  // 必须按扩展 ID 过滤，否则拿到的是别人的 SW
  const isOurs = (w) => !!w && w.url().startsWith('chrome-extension://' + extId + '/');

  let sw = ctx.serviceWorkers().find(isOurs);
  if (!sw) {
    const deadline = Date.now() + 20000;
    while (!sw && Date.now() < deadline) {
      const all = ctx.serviceWorkers();
      sw = all.find(isOurs);
      if (!sw) {
        try {
          const w = await ctx.waitForEvent('serviceworker', { timeout: 3000 });
          if (isOurs(w)) sw = w;
        } catch (_) {
          /* 继续等 */
        }
      }
    }
  }
  check('service worker 已注册', !!sw);
  if (!sw) {
    child.kill();
    server.close();
    process.exit(1);
  }
  log('SW url:', sw.url());

  const manifest = await sw.evaluate(() => chrome.runtime.getManifest());
  check('清单能正常解析（版本号非空）', !!manifest.version, '实际: ' + manifest.version);
  // 图标必须都能读到 —— 换 logo 时最容易在这里翻车
  const iconsOk = await sw.evaluate(async () => {
    const m = chrome.runtime.getManifest();
    const out = [];
    for (const size of [16, 32, 48, 128]) {
      const path = m.icons[String(size)];
      if (!path) { out.push(size + ':缺少'); continue; }
      try {
        const res = await fetch(chrome.runtime.getURL(path));
        const blob = await res.blob();
        out.push(size + ':' + (blob.type === 'image/png' ? 'ok' : blob.type));
      } catch (e) {
        out.push(size + ':读取失败');
      }
    }
    return out.join(' ');
  });
  check('四档图标都能正常读取', !/失败|缺少/.test(iconsOk), iconsOk);
  log('    图标:', iconsOk);

  // 启用插件、目标语言英文、关掉离线引擎（省时间）
  await sw.evaluate(async () => {
    await chrome.storage.local.set({
      enabled: true,
      targetLang: 'en',
      triggerCount: 3,
      triggerWindow: 500,
      blacklist: [],
      siteWhitelist: [],
      floatingButton: true,
      engines: { google: true, local: false }
    });
  });

  const page = await ctx.newPage();
  page.on('console', (m) => log('[page:' + m.type() + ']', m.text()));
  page.on('pageerror', (e) => log('[pageerror]', e.message));
  sw.on('console', (m) => log('[sw:' + m.type() + ']', m.text()));

  // 首次安装时插件会主动打开设置页（引导用户配置），先把那个标签页关掉，
  // 否则它会打断我们页面的导航
  await sleep(2500);
  for (const p of ctx.pages()) {
    if (p.url().includes('options/options.html')) {
      await p.close().catch(() => {});
      log('已关掉安装引导弹出的设置页');
    }
  }

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);

  // 内容脚本是否真的注入：**看样式有没有生效**，而不是去翻 document.styleSheets
  // （扩展注入的样式表在某些 Chrome 版本里遍历不到规则，遍历不到不等于没生效）
  const cssApplied = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.className = 'sst-toast';
    document.body.appendChild(probe);
    const cs = getComputedStyle(probe);
    const ok = cs.position === 'fixed' && cs.zIndex === '2147483647';
    probe.remove();
    return ok;
  });
  check('content script 的样式已生效', cssApplied);

  /* ---------- 用例 1：shadow root 标题框，点悬浮按钮 ---------- */
  log('=== 用例1：shadow root 标题框 · 点「译」按钮 · 真实翻译 ===');
  const titleInput = page.locator('#title-field input');
  await titleInput.click();
  await page.keyboard.type('今天天气很好');
  await page.waitForTimeout(400);

  const fabCount = await page.locator('[data-sst-fab] button').count();
  check('悬浮按钮出现在 shadow root 输入框上', fabCount === 1, '找到 ' + fabCount + ' 个');

  await page.locator('[data-sst-fab] button').click();
  await page.waitForTimeout(8000);
  const titleValue = await titleInput.inputValue();
  check('标题框拿到真实英文译文', hasEnglish(titleValue), '实际值: ' + JSON.stringify(titleValue));
  log('    译文:', JSON.stringify(titleValue));

  /* ---------- 用例 2：shadow root 正文框，连敲三次空格 ---------- */
  log('=== 用例2：shadow root 正文框 · 三连空格 · 真实翻译 ===');
  const bodyCe = page.locator('#body-field [contenteditable]');
  await bodyCe.click();
  await page.keyboard.type('这个功能很好用');
  await page.waitForTimeout(300);
  for (let i = 0; i < 3; i += 1) {
    await page.keyboard.press(' ');
    await page.waitForTimeout(70);
  }
  await page.waitForTimeout(8000);
  const bodyText = await bodyCe.innerText();
  check('正文框拿到真实英文译文', hasEnglish(bodyText), '实际值: ' + JSON.stringify(bodyText));
  log('    译文:', JSON.stringify(bodyText));

  /* ---------- 用例 3：弹窗消息「翻译当前输入框」 ---------- */
  log('=== 用例3：弹窗消息 translateFocused · 真实翻译 ===');
  await titleInput.click();
  await page.keyboard.type('请确认会议时间');
  await page.waitForTimeout(300);

  // 从 service worker 发消息（它有 tabs 权限），和真实弹窗走同一条路
  const focusResp = await sw.evaluate(async (targetUrl) => {
    const tabs = await chrome.tabs.query({});
    const t = tabs.find((x) => x.url === targetUrl);
    if (!t) return { ok: false, error: '找不到测试标签页' };
    try {
      return await chrome.tabs.sendMessage(t.id, { type: 'translateFocused' });
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }, url);

  check('弹窗消息返回成功', !!(focusResp && focusResp.ok), JSON.stringify(focusResp));
  await page.waitForTimeout(8000);
  const focusValue = await titleInput.inputValue();
  check('弹窗消息把真实译文写进了输入框', hasEnglish(focusValue), '实际值: ' + JSON.stringify(focusValue));
  log('    译文:', JSON.stringify(focusValue));

  /* ---------- 用例 4：弹窗「快捷翻译」在没有任何 AI 服务商时也要能用 ---------- */
  log('=== 用例4：弹窗快捷翻译 · 零配置（只走免费通道）· 真实翻译 ===');
  // 这条守的是一个真 bug：弹窗顶部写着「免费引擎已就绪」，
  // 但它自己的翻译按钮以前只认 AI 服务商 —— 新用户一个 Key 都没配时直接报 401。
  await sw.evaluate(async () => {
    await chrome.storage.local.set({ providers: [], providerStats: {} });
  });

  // 从真正的弹窗页面点按钮，走的就是用户那条路（扩展页 → 后台）
  const popupPage = await ctx.newPage();
  await popupPage.goto(`chrome-extension://${extId}/popup/popup.html`, { waitUntil: 'load' });
  await popupPage.waitForTimeout(1500);
  // 句子必须是用例 1/2/3 没翻过的 —— 否则命中缓存，
  // 看着有译文，其实根本没走到免费通道
  await popupPage.fill('#quickInput', '周末去哪里玩比较好');
  await popupPage.click('#quickGo');
  await popupPage.waitForTimeout(8000);

  const quickState = await popupPage.evaluate(() => ({
    out: document.getElementById('quickOutput')?.textContent.trim() || '',
    status: document.getElementById('quickStatus')?.textContent.trim() || ''
  }));

  check(
    '零配置时弹窗快捷翻译也能出译文',
    hasEnglish(quickState.out),
    '译文: ' + JSON.stringify(quickState.out) + ' 状态: ' + quickState.status
  );
  check(
    '译文不是缓存命中（得真的走到免费通道）',
    !/缓存命中/.test(quickState.status),
    '状态: ' + quickState.status
  );
  log('    译文:', JSON.stringify(quickState.out), '| 状态:', quickState.status);
  await popupPage.close();

  const shot = path.join(os.tmpdir(), 'shunshou-reddit-e2e.png');
  await page.screenshot({ path: shot });
  log('截图:', shot);

  log('');
  log(`通过 ${passed} 项，失败 ${failures.length} 项`);
  if (failures.length) {
    for (const f of failures) log('  - ' + f);
  } else {
    log('✅ 真机端到端全部通过');
  }

  try { await browser.close(); } catch (_) { /* ignore */ }
  child.kill();
  server.close();
  process.exit(failures.length ? 1 : 0);
})().catch((e) => {
  console.error('测试异常:', e);
  process.exit(1);
});
