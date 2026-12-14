/**
 * 生成 README 里用的弹窗截图：docs/screenshots/4-popup.png
 *
 * 为什么不能用「把 popup.html 当普通标签页打开」来截？
 * 因为 chrome.tabs.query({active:true, currentWindow:true}) 返回的是**当前窗口里
 * 那个被激活的标签页** —— 弹窗页自己被激活时，它读到的是自己，
 * 于是界面上会显示「此页面不支持翻译」，跟用户实际看到的不一样。
 *
 * 这里的做法：同一个窗口开两个标签页
 *   标签页 A：一个真实的本地网页（当作「用户正在看的页面」，保持激活）
 *   标签页 B：popup.html（放后台，不激活）
 * 弹窗在标签页 B 里读到 currentWindow 的激活标签页 = A，
 * 于是显示的就是「example.local 这个站已就绪」的真实状态。
 *
 * 关键细节：截完图之前千万别把 popup 页 bringToFront ——
 * 一激活，弹窗读到的当前标签页就变成它自己了。
 *
 * 依赖：playwright-core
 * 运行：
 *   NODE_PATH="<node工作区>/node_modules" \
 *   CHROME_PATH="C:/Program Files/Google/Chrome/Application/chrome.exe" \
 *   node tools/make_popup_shot.cjs "<插件目录绝对路径>"
 */

const path = require('path');
const http = require('http');
const os = require('os');
const fs = require('fs');
const { spawn } = require('child_process');
const { chromium } = require('playwright-core');

const EXT = process.argv[2] || path.resolve(__dirname, '..');
const OUT = path.join(EXT, 'docs', 'screenshots');
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

/** 当作「用户正在看的页面」：一个普通的博客页 */
const PAGE_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<title>一个普通网页</title>
<style>
  body { font: 15px/1.7 -apple-system, "Segoe UI", "PingFang SC", sans-serif; margin: 40px; color: #222; }
  input { width: 520px; padding: 10px; font-size: 15px; border: 1px solid #ccc; border-radius: 8px; }
</style>
</head><body>
<h1>一个普通网页</h1>
<p>弹窗的「当前网站」读的就是这个标签页。</p>
<input type="text" placeholder="随便写点什么">
</body></html>`;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });

  /* ---------- 本地页面服务 ---------- */
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(PAGE_HTML);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const pageUrl = 'http://127.0.0.1:' + server.address().port + '/';
  log('演示页:', pageUrl);

  /* ---------- 起 Chrome ---------- */
  const userDataDir = path.join(os.tmpdir(), 'pw-shot-' + Date.now());
  const port = 9600 + Math.floor(Math.random() * 300);

  const child = spawn(
    CHROME,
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

  let ready = false;
  for (let i = 0; i < 60; i += 1) {
    await sleep(500);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) { ready = true; break; }
    } catch (_) { /* 还没起来 */ }
  }
  if (!ready) throw new Error('Chrome 调试端口没起来');

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const session = await browser.newBrowserCDPSession();

  const { id: extId } = await session.send('Extensions.loadUnpacked', { path: EXT });
  log('Extension ID:', extId);

  const ctx = browser.contexts()[0];
  const isOurs = (w) => !!w && w.url().startsWith('chrome-extension://' + extId + '/');

  let sw = ctx.serviceWorkers().find(isOurs);
  if (!sw) {
    const deadline = Date.now() + 20000;
    while (!sw && Date.now() < deadline) {
      sw = ctx.serviceWorkers().find(isOurs);
      if (!sw) {
        try {
          const w = await ctx.waitForEvent('serviceworker', { timeout: 3000 });
          if (isOurs(w)) sw = w;
        } catch (_) { /* 继续等 */ }
      }
    }
  }
  if (!sw) throw new Error('service worker 没起来');

  /* ---------- 灌一份演示配置：两家服务商 + 实测延迟 ---------- */
  const now = Date.now();
  const stat = (emaMs, samples) => ({
    emaMs, samples, fails: 0, failStreak: 0, cooldownUntil: 0,
    lastOkAt: now, lastCode: '', probedAt: now, probeCode: '', updatedAt: now
  });

  await sw.evaluate(async (demo) => {
    await chrome.storage.local.clear();
    await chrome.storage.local.set(demo);
  }, {
    enabled: true,
    targetLang: 'en',
    tone: 'natural',
    triggerCount: 3,
    triggerWindow: 500,
    blacklist: [],
    siteWhitelist: [],
    cacheEnabled: true,
    engines: { google: true, local: false },
    providers: [
      {
        id: 'groq', name: 'Groq',
        endpoint: 'https://api.groq.com/openai/v1/chat/completions',
        model: 'openai/gpt-oss-120b',
        apiKey: 'gsk_demo_0000000000000000000000000000', enabled: true
      },
      {
        id: 'agnes', name: 'Agnes AI',
        endpoint: 'https://apihub.agnes-ai.com/v1/chat/completions',
        model: 'agnes-2.5-flash',
        apiKey: 'sk_demo_0000000000000000000000000000', enabled: true
      }
    ],
    providerStats: { groq: stat(734, 10), agnes: stat(1180, 8) }
  });
  log('已灌入演示配置');

  /* ---------- 标签页 A：真实网页，保持激活 ---------- */
  const tabPage = await ctx.newPage();
  await tabPage.goto(pageUrl, { waitUntil: 'load' });
  await sleep(600);

  /* ---------- 标签页 B：弹窗（后台，不激活） ---------- */
  const popupUrl = `chrome-extension://${extId}/popup/popup.html`;
  const popup = await ctx.newPage();
  await popup.goto(popupUrl, { waitUntil: 'load' });

  // 关键：把激活权还回给真实网页，弹窗才能读到「当前站点是它」
  await tabPage.bringToFront();
  await sleep(600);
  // 弹窗的 init() 在打开那一刻就已经问过一次「当前标签页是谁」，
  // 那时它自己还是激活的 —— 必须重载一次，让它重新问
  await popup.reload({ waitUntil: 'load' });
  await sleep(1200);

  /* ---------- 在弹窗里真翻一次，让截图里有真实译文 ---------- */
  try {
    await popup.fill('#quickInput', '这个功能很好用');
    await popup.click('#quickGo');
    await popup.waitForTimeout(4000);
    const st = await popup.evaluate(() => ({
      out: document.getElementById('quickOutput')?.textContent.trim() || '',
      status: document.getElementById('quickStatus')?.textContent.trim() || ''
    }));
    log('弹窗内译文:', st.out || '(空)', '| 状态:', st.status);
  } catch (e) {
    log('⚠️ 翻译没成功（网络不通？），仍继续截图:', e.message);
  }

  // 确认弹窗读到的是那个真实网页，而不是它自己
  const siteHost = await popup.evaluate(() => document.getElementById('siteHost')?.textContent.trim() || '');
  log('弹窗读到的当前站点:', siteHost);
  if (/popup\.html/.test(siteHost)) {
    throw new Error('弹窗把当前标签页认成了自己，截图不是真实状态');
  }

  /* ---------- 截 2x 图 ---------- */
  const cdp = await ctx.newCDPSession(popup);
  const box = await popup.evaluate(() => ({
    w: document.body.scrollWidth,
    h: document.body.scrollHeight
  }));
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: box.w,
    height: box.h,
    deviceScaleFactor: 2,
    mobile: false
  });
  await sleep(300);

  const shot = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: true
  });
  const file = path.join(OUT, '4-popup.png');
  fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
  log('✅ 已保存', file, `(${box.w}×${box.h} @2x)`);

  await browser.close();
  child.kill();
  server.close();
})().catch((e) => {
  console.error('异常:', e.message);
  process.exit(1);
});
