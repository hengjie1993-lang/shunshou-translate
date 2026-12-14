/**
 * Shadow DOM / Reddit 场景回归测试
 *
 * 背景：v1.12 在 Google 搜索框里能用，在 Reddit 发帖框里完全没反应。
 * 根因不是翻译接口，而是**找不到输入框**：
 * 新版 Reddit（shreddit）整套编辑器都建在 web component 的 open shadow root 里，
 * 事件在 document 层被 retarget，e.target 拿到的是宿主元素而不是真正的 <input>。
 *
 * 本测试用四种真实存在的 DOM 形态验证修复：
 *   ① 标题框：<input> 直接在 open shadow root 里（shreddit-text-field 的典型结构）
 *   ② 正文框：contenteditable 直接在 open shadow root 里
 *   ③ 评论框：contenteditable 在 light DOM，通过 <slot name="rte"> 分配进 shadow root
 *   ④ 普通页面：普通 input / contenteditable（对照组，确保没把老场景改坏）
 *
 * 另外验证：
 *   - 悬浮「译」按钮在 shadow root 输入框聚焦时真的出现、且真的被渲染出来
 *     （按钮如果插在输入框旁边，在 Reddit 上是 unslotted 的 —— 在文档里存在但永不显示）
 *   - contenteditable 回填后不会被「受控组件」的下一次渲染冲掉
 *   - 弹窗的「翻译当前输入框」消息可用
 *
 * 依赖：playwright-core
 * 运行：
 *   NODE_PATH="<node工作区>/node_modules" \
 *   CHROME_PATH="C:/Program Files/Google/Chrome/Application/chrome.exe" \
 *   node tools/shadow-test.cjs "<插件目录绝对路径>"
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const { chromium } = require('playwright-core');

const EXT = process.argv[2];
if (!EXT) {
  console.error('用法: node tools/shadow-test.cjs "<插件目录绝对路径>"');
  process.exit(2);
}
const CONTENT_JS = fs.readFileSync(path.join(EXT, 'content/content.js'), 'utf8');

const HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<title>Reddit 发帖框模拟</title>
<style>
  body { font: 14px/1.5 sans-serif; margin: 24px; }
  shreddit-text-field, shreddit-composer-input, shreddit-comment-editor { display: block; margin-bottom: 16px; }
  #plain, #plain-ce { width: 420px; padding: 8px; }
  #plain-ce { min-height: 60px; border: 1px solid #ccc; }
</style>
</head><body>

<!-- ① 标题框：<input> 在 open shadow root 里 -->
<shreddit-text-field id="title-field"></shreddit-text-field>

<!-- ② 正文框：contenteditable 在 open shadow root 里（且是「受控」的） -->
<shreddit-composer-input id="body-field"></shreddit-composer-input>

<!-- ③ 评论框：contenteditable 在 light DOM，通过 slot 分配进 shadow root -->
<shreddit-comment-editor id="comment-field">
  <div slot="rte" contenteditable="true" id="comment-ce" style="min-height:60px;border:1px solid #ccc"></div>
</shreddit-comment-editor>

<!-- ④ 对照组：普通页面输入框 -->
<input id="plain" type="text" />
<div id="plain-ce" contenteditable="true"></div>

<script>
  // ① 标题框：shadow root 里放一个真正的 <input>
  class ShredditTextField extends HTMLElement {
    connectedCallback() {
      if (this.shadowRoot) return;
      const root = this.attachShadow({ mode: 'open' });
      root.innerHTML =
        '<style>input{width:420px;padding:8px;font:14px sans-serif}</style>' +
        '<input type="text" placeholder="An interesting title" />';
    }
  }
  customElements.define('shreddit-text-field', ShredditTextField);

  // ② 正文框：contenteditable 直接建在 shadow root 里
  class ShredditComposerInput extends HTMLElement {
    connectedCallback() {
      if (this.shadowRoot) return;
      const root = this.attachShadow({ mode: 'open' });
      root.innerHTML =
        '<style>div{min-height:80px;border:1px solid #999;padding:8px}</style>' +
        '<div contenteditable="true" role="textbox" data-placeholder-id="body"></div>';
    }
  }
  customElements.define('shreddit-composer-input', ShredditComposerInput);

  // ③ 评论框：shadow root 里只有一个 <slot name="rte">，编辑器在 light DOM
  class ShredditCommentEditor extends HTMLElement {
    connectedCallback() {
      if (this.shadowRoot) return;
      const root = this.attachShadow({ mode: 'open' });
      root.innerHTML = '<style>:host{display:block}</style><slot name="rte"></slot>';
    }
  }
  customElements.define('shreddit-comment-editor', ShredditCommentEditor);

  // 模拟 React 受控组件：input 事件更新 state，下一帧再把 state 写回 DOM。
  // 如果插件只改 textContent 而不派发 input，state 还是中文，
  // 这次「重渲染」就会把译文冲掉 —— 用户看到的现象是「翻译完又变回中文」。
  (function () {
    const host = document.getElementById('body-field');
    const ce = host.shadowRoot.querySelector('[contenteditable]');
    let state = '';
    let timer = 0;
    ce.addEventListener('input', function () {
      state = ce.innerText;
      clearTimeout(timer);
      timer = setTimeout(function () { ce.innerText = state; }, 30);
    });
  })();
</script>
</body></html>`;

const MOCK = `
window.chrome = {
  storage: {
    local: {
      get: function () {
        return Promise.resolve({
          enabled: true,
          providers: [{
            id: 'test', name: 'Test Provider',
            endpoint: 'https://example.com/v1/chat/completions',
            model: 'test-model', apiKey: 'test-key', enabled: true
          }],
          targetLang: 'en',
          triggerCount: 3, triggerWindow: 500, blacklist: [], siteWhitelist: [],
          floatingButton: true, maxChars: 8000,
          engines: { google: true, local: false }
        });
      }
    },
    onChanged: { addListener: function () {} }
  },
  runtime: {
    sendMessage: function (msg) {
      window.__sent = window.__sent || [];
      window.__sent.push(msg);
      if (msg && msg.type === 'translateFree') {
        return Promise.resolve({ ok: false, code: 'engine_off', error: '测试环境关闭' });
      }
      return Promise.resolve({ ok: true, text: '[EN] ' + msg.text, ms: 120 });
    },
    openOptionsPage: function () {},
    onMessage: {
      addListener: function (fn) { window.__msgListener = fn; }
    }
  },
  i18n: {
    detectLanguage: function (text, cb) {
      const r = { isReliable: true, languages: [{ language: 'zh', percentage: 100 }] };
      if (typeof cb === 'function') cb(r);
      return Promise.resolve(r);
    }
  }
};
`;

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

(async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port + '/';

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH || undefined
  });
  const page = await browser.newPage();
  page.on('console', (m) => log('[page]', m.text()));
  page.on('pageerror', (e) => log('[pageerror]', e.message));

  await page.addInitScript(MOCK);
  await page.goto(url);
  await page.addScriptTag({ content: CONTENT_JS });
  await page.waitForTimeout(300);

  log('content.js 已注入，开始验证 shadow DOM 场景\n');

  async function pressSpaces(n, gap) {
    for (let i = 0; i < n; i += 1) {
      await page.keyboard.press(' ');
      if (i < n - 1) await page.waitForTimeout(gap);
    }
  }

  /* ---------------- 用例 1：shadow root 里的标题框 ---------------- */
  log('=== 用例1：shadow root 内的 <input>（Reddit 标题框）===');
  const titleInput = page.locator('#title-field input');
  await titleInput.click();
  await page.keyboard.type('今天天气很好');
  await page.waitForTimeout(60);
  await pressSpaces(3, 60);
  await page.waitForTimeout(700);
  const titleValue = await titleInput.inputValue();
  check('标题框三连空格触发翻译', titleValue.startsWith('[EN]'), '实际值: ' + JSON.stringify(titleValue));

  /* ---------------- 用例 2：shadow root 里的正文框（受控组件） ---------------- */
  log('=== 用例2：shadow root 内的 contenteditable（Reddit 正文框）===');
  const bodyCe = page.locator('#body-field [contenteditable]');
  await bodyCe.click();
  await page.keyboard.type('这个功能很好用');
  await page.waitForTimeout(60);
  await pressSpaces(3, 60);
  await page.waitForTimeout(700);
  let bodyText = await bodyCe.innerText();
  check('正文框三连空格触发翻译', bodyText.includes('[EN]'), '实际值: ' + JSON.stringify(bodyText));

  // 等过「受控组件」的下一次渲染，确认译文没被冲掉
  await page.waitForTimeout(400);
  bodyText = await bodyCe.innerText();
  check('译文没有被受控组件冲掉', bodyText.includes('[EN]'), '实际值: ' + JSON.stringify(bodyText));

  /* ---------------- 用例 3：light DOM 里、被 slot 分配的评论框 ---------------- */
  log('=== 用例3：slot 分配进 shadow root 的 contenteditable（Reddit 评论框）===');
  const commentCe = page.locator('#comment-ce');
  await commentCe.click();
  await page.keyboard.type('这个帖子讲得很清楚');
  await page.waitForTimeout(60);
  await pressSpaces(3, 60);
  await page.waitForTimeout(700);
  const commentText = await commentCe.innerText();
  check('评论框三连空格触发翻译', commentText.includes('[EN]'), '实际值: ' + JSON.stringify(commentText));

  /* ---------------- 用例 4：对照组，别把老场景改坏 ---------------- */
  log('=== 用例4：普通页面的 input / contenteditable（对照组）===');
  const plain = page.locator('#plain');
  await plain.click();
  await page.keyboard.type('请确认会议时间');
  await page.waitForTimeout(60);
  await pressSpaces(3, 60);
  await page.waitForTimeout(700);
  const plainValue = await plain.inputValue();
  check('普通 input 三连空格仍然可用', plainValue.startsWith('[EN]'), '实际值: ' + JSON.stringify(plainValue));

  const plainCe = page.locator('#plain-ce');
  await plainCe.click();
  await page.keyboard.type('普通富文本');
  await page.waitForTimeout(60);
  await pressSpaces(3, 60);
  await page.waitForTimeout(700);
  const plainCeText = await plainCe.innerText();
  check('普通 contenteditable 三连空格仍然可用', plainCeText.includes('[EN]'), '实际值: ' + JSON.stringify(plainCeText));

  /* ---------------- 用例 5：悬浮按钮真的出现、且真的被渲染 ---------------- */
  log('=== 用例5：悬浮「译」按钮 ===');
  await titleInput.click();
  await page.waitForTimeout(300);

  const fabCount = await page.locator('[data-sst-fab]').count();
  check('聚焦 shadow root 输入框后按钮已插入文档', fabCount === 1, '找到 ' + fabCount + ' 个');

  if (fabCount === 1) {
    const box = await page.locator('[data-sst-fab] button').boundingBox();
    check('按钮有实际尺寸（不是 0×0，说明真的被渲染了）', !!box && box.width > 10 && box.height > 10, JSON.stringify(box));

    const vp = page.viewportSize();
    const inViewport = !!box && box.x >= 0 && box.y >= 0 && box.x < vp.width && box.y < vp.height;
    check('按钮落在视口内（不是被排到屏幕外）', inViewport, JSON.stringify(box));

    // 按钮要落在标题框附近，而不是飘到别处
    const titleBox = await titleInput.boundingBox();
    const near = !!box && !!titleBox && Math.abs(box.y - titleBox.y) < titleBox.height + 30;
    check('按钮定位在输入框附近', near, '按钮 ' + JSON.stringify(box) + ' 输入框 ' + JSON.stringify(titleBox));
  }

  /* ---------------- 用例 6：点按钮翻译（全程不用键盘） ---------------- */
  log('=== 用例6：点悬浮按钮触发翻译 ===');
  await titleInput.click();
  await page.keyboard.type('按钮也能翻译');
  await page.waitForTimeout(80);
  await page.locator('[data-sst-fab] button').click();
  await page.waitForTimeout(800);
  const fabValue = await titleInput.inputValue();
  check('点按钮后标题框内容被替换成译文', fabValue.startsWith('[EN]'), '实际值: ' + JSON.stringify(fabValue));

  /* ---------------- 用例 7：弹窗的「翻译当前输入框」 ---------------- */
  log('=== 用例7：弹窗消息 translateFocused ===');
  await titleInput.click();
  await page.keyboard.type('从弹窗翻译');
  await page.waitForTimeout(80);
  const focusResp = await page.evaluate(async () => {
    if (!window.__msgListener) return { ok: false, error: '没有注册消息监听' };
    return new Promise((resolve) => {
      const r = window.__msgListener({ type: 'translateFocused' }, {}, (res) => resolve(res));
      if (r === undefined) resolve({ ok: false, error: '监听器没有返回 true' });
    });
  });
  check('弹窗消息返回成功', !!(focusResp && focusResp.ok), JSON.stringify(focusResp));
  await page.waitForTimeout(300);
  const focusValue = await titleInput.inputValue();
  check('弹窗消息把译文写进了输入框', focusValue.startsWith('[EN]'), '实际值: ' + JSON.stringify(focusValue));

  /* ---------------- 用例 8：点击富文本内部的子节点，读到的是整篇 ---------------- */
  log('=== 用例8：点击 contenteditable 内部子节点 ===');
  await page.evaluate(() => {
    const ce = document.getElementById('plain-ce');
    ce.innerHTML = '<b>加粗部分</b>后面的普通文字';
  });
  await page.locator('#plain-ce b').click();
  await pressSpaces(3, 60);
  await page.waitForTimeout(700);
  const sent = await page.evaluate(() => window.__sent || []);
  const lastText = sent.length ? sent[sent.length - 1].text : '';
  check(
    '读到的是整个编辑器的文字，而不是只有加粗那几个字',
    String(lastText).includes('后面的普通文字'),
    '实际送出的内容: ' + JSON.stringify(lastText)
  );

  /* ---------------- 汇总 ---------------- */
  log('');
  log(`通过 ${passed} 项，失败 ${failures.length} 项`);
  if (failures.length) {
    log('失败明细:');
    for (const f of failures) log('  - ' + f);
  } else {
    log('✅ shadow DOM / Reddit 场景全部通过');
  }

  await browser.close();
  server.close();
  process.exit(failures.length ? 1 : 0);
})().catch((e) => {
  console.error('异常:', e);
  process.exit(1);
});
