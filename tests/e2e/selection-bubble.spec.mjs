/* 划词译 · 划词气泡与面板的端到端冒烟。
   用法：testkit run tests/e2e/selection-bubble.spec.mjs --extension=.
   覆盖三个历史上出过问题的场景：
     1) 选区贴着页面顶部 —— 旧版 top 算成负数，气泡被顶出视口，看起来「没反应」；
     2) 跨行选区末尾落在下一行行首 —— 最后一个 client rect 是零宽的，旧版直接放弃；
     3) 点中气泡要能真的打开面板（命中区够大、不被 mousedown 提前撤掉）。 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const meta = { name: 'selecttrans · 划词气泡' };

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
  body { margin: 0; font: 16px/1.8 -apple-system, sans-serif; }
  /* 第一段故意顶在页面最上面，用来复现负 top 的 bug */
  #top { position: absolute; top: 4px; left: 16px; }
  #mid { position: absolute; top: 300px; left: 16px; width: 320px; }
  #multi { position: absolute; top: 620px; left: 16px; width: 600px; }
</style></head>
<body>
  <p id="top">Serendipity is the art of finding something good without looking for it.</p>
  <p id="mid">The committee deferred its decision pending further evidence, and the chairman asked everyone to wait quietly until the next meeting was finally convened.</p>
  <p id="multi">Hello world. How are you today? The weather is nice.</p>
  <p id="word">defer</p>
</body></html>`;

async function tipBox(page) {
  return page.evaluate(() => {
    const host = document.getElementById('st-root-host-tip');
    if (!host || !host.shadowRoot) return null;
    const btn = host.shadowRoot.querySelector('.st-tip');
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    const img = btn.querySelector('img.st-tip-logo');
    return { x: r.x, y: r.y, w: r.width, h: r.height,
      text: btn.textContent,
      logo: !!img && img.src.startsWith('data:image/png') && img.complete && img.naturalWidth > 0,
      alt: img ? img.alt : '' };
  });
}

async function panelBox(page) {
  return page.evaluate(() => {
    const host = document.getElementById('st-root-host');
    if (!host || !host.shadowRoot) return null;
    const card = host.shadowRoot.querySelector('.st-card');
    if (!card) return null;
    const r = card.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
}

async function headBtns(page) {
  return page.evaluate(() => {
    const host = document.getElementById('st-root-host');
    if (!host || !host.shadowRoot) return [];
    return Array.from(host.shadowRoot.querySelectorAll('.st-sec-hd button'))
      .map((b) => ({ text: b.textContent.trim(), title: b.title || '' }));
  });
}

async function clickHead(page, label) {
  return page.evaluate((want) => {
    const host = document.getElementById('st-root-host');
    if (!host || !host.shadowRoot) return false;
    const btn = Array.from(host.shadowRoot.querySelectorAll('.st-sec-hd button'))
      .filter((b) => b.textContent.trim() === want)[0];
    if (!btn) return false;
    btn.click();
    return true;
  }, label);
}

export default async function (t) {
  const { launch, serve, captureConsole, expect, waitFor, options, getExtensionId, log } = t;

  const server = await serve({ title: 'selecttrans smoke', body: HTML });
  const context = await launch({
    headless: options.headless !== false,
    channel: options.channel,
    // --extension=<dir> 只进了 options，launch 需要显式带上
    extensions: options.extensions && options.extensions.length ? options.extensions : ['dist'],
  });
  const page = context.pages()[0] || (await context.newPage());
  const logs = captureConsole(page, { label: 'page' });

  await page.goto(server.url, { waitUntil: 'domcontentloaded' });
  // content script 在 document_idle 注入，等它把监听挂上
  await waitFor(() => page.evaluate(() => document.documentElement.getAttribute('data-st-ready') === '1'),
    { timeout: 8000, message: 'content script 注入完成' });

  /* ------- 场景 1：顶部选区也要能看到气泡 ------- */
  log('场景 1 · 贴顶选区');
  {
    const box = await page.locator('#top').boundingBox();
    await page.mouse.move(box.x + 10, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 20, box.y + box.height / 2, { steps: 10 });
    await page.mouse.up();

    const tip = await waitFor(() => tipBox(page), { timeout: 4000, message: '顶部选区的气泡出现' });
    expect.truthy(tip.logo, '气泡显示水彩 logo');
    expect.equal(tip.alt, '译', '气泡保留「译」无障碍标签');
    expect.truthy(tip.y >= 0, `气泡必须在视口内（y=${tip.y}）`);
    expect.truthy(tip.y + tip.h <= 900, '气泡不能跑到视口下方');
    expect.truthy(tip.w >= 24, '按钮本体不小于 24px');
  }

  /* ------- 场景 2：跨行选区（末尾零宽矩形） ------- */
  log('场景 2 · 跨行选区，末尾落在下一行行首');
  {
    await page.mouse.click(5, 5);           // 先清掉上一个选区
    const box = await page.locator('#mid').boundingBox();
    await page.mouse.move(box.x + 8, box.y + 8);
    await page.mouse.down();
    // 拖到第二行行首：range 的最后一个 rect 会是零宽的
    await page.mouse.move(box.x + 8, box.y + box.height - 6, { steps: 12 });
    await page.mouse.up();

    const tip = await waitFor(() => tipBox(page), { timeout: 4000, message: '跨行选区的气泡出现' });
    expect.truthy(tip.y >= 0 && tip.y + tip.h <= 900, `跨行气泡也在视口内（y=${tip.y}）`);

    /* ------- 场景 3：点中气泡要打开面板 ------- */
    log('场景 3 · 点击气泡打开面板');
    await page.mouse.move(tip.x + tip.w / 2, tip.y + tip.h / 2);
    await page.mouse.down();
    await page.mouse.up();

    const card = await waitFor(() => panelBox(page), { timeout: 4000, message: '面板打开' });
    expect.truthy(card.w > 200 && card.h > 60, `面板尺寸正常（${card.w}×${card.h}）`);
    expect.truthy(card.x >= 0 && card.y >= 0, `面板在视口内（${card.x}, ${card.y}）`);

    // 气泡开完面板就该消失，不要留两个浮层
    expect.equal(await tipBox(page), null, '打开面板后气泡移除');

    /* ------- 场景 4：句子模式要有「译文 / 双语 / 原文」开关 ------- */
    log('场景 4 · 句子显示方式开关');
    // 句子开关的 title 以「句子显示方式」开头，据此与「单条 / 对照」区分
    const sentBtn = async () => (await headBtns(page)).filter((b) => b.title.indexOf('句子显示方式') === 0)[0] || null;

    if ((await headBtns(page)).some((b) => b.text === '单条')) await clickHead(page, '单条');
    const before = await waitFor(async () => (await sentBtn()) || null,
      { timeout: 4000, message: '单条模式下出现句子显示方式开关' });
    expect.equal(before.text, '译文', '句子开关默认「译文」');

    await clickHead(page, '译文');
    const after = await waitFor(async () => {
      const b = await sentBtn();
      return b && b.text === '双语' ? b : null;
    }, { timeout: 4000, message: '点击后切到「双语」' });
    log('切换后：' + after.text + '（' + after.title + '）');
    expect.equal((await headBtns(page)).filter((b) => b.text === '对照').length, 1,
      '「对照」只剩通道并列按钮，不再与显示方式重名');

    await page.keyboard.press('Escape');
    await waitFor(async () => (await panelBox(page)) === null, { timeout: 3000, message: 'Esc 关闭面板' });
  }

  /* ------- 场景 4b：显示方式对所有句子场景无条件生效 ------- */
  log('场景 4b · 显示方式=逐句双语对照（单句 / 单条 / 并列通道）');
  {
    const opt = await context.newPage();
    await opt.goto(`chrome-extension://${await getExtensionId(context)}/options/index.html`, { waitUntil: 'domcontentloaded' });
    await opt.selectOption('#provider', 'free-mt');

    const openSelection = async (sel) => {
      await page.mouse.click(5, 5);
      const box = await page.locator(sel).boundingBox();
      await page.mouse.move(box.x + 8, box.y + 8);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - 20, box.y + box.height - 6, { steps: 12 });
      await page.mouse.up();
      const tip = await waitFor(() => tipBox(page), { timeout: 4000, message: `${sel} 的气泡出现` });
      await page.mouse.move(tip.x + tip.w / 2, tip.y + tip.h / 2);
      await page.mouse.down();
      await page.mouse.up();
    };
    const esc = async () => {
      await page.keyboard.press('Escape');
      await waitFor(async () => (await panelBox(page)) === null, { timeout: 3000, message: 'Esc 关闭面板' });
    };
    const readPairs = (colSel = '') => waitFor(async () => page.evaluate((sel) => {
      const host = document.getElementById('st-root-host');
      if (!host || !host.shadowRoot) return null;
      const roots = sel ? Array.from(host.shadowRoot.querySelectorAll(sel)) : [host.shadowRoot];
      const rows = roots.flatMap((r) => Array.from(r.querySelectorAll('.st-pair')));
      return rows.length ? rows.map((r) => ({
        src: (r.querySelector('.st-pair-src') || {}).textContent || '',
        dst: (r.querySelector('.st-pair-dst') || {}).textContent || '',
      })) : null;
    }, colSel), { timeout: 15000, message: '逐句双语对照对出现' });

    // 多句 + 单条通道：用面板标题栏按钮切到「双语」，逐句成对
    await opt.waitForTimeout(300);
    await openSelection('#multi');
    if ((await headBtns(page)).some((b) => b.text === '译文')) {
      await clickHead(page, '译文');
      await waitFor(async () => (await headBtns(page)).some((b) => b.text === '双语'),
        { timeout: 4000, message: '面板按钮切到「双语」' });
    }
    const pairs = await readPairs();
    expect.truthy(pairs.length >= 3, '多句逐句对照至少 3 组');
    expect.truthy(pairs.every((p) => p.src.trim() && p.dst.trim()), '每组都含原文与译文');
    log('多句逐句对照：' + JSON.stringify(pairs));
    await esc();

    // 单句：也显示一组原文/译文，不再静默退化为「只显示译文」
    await openSelection('#top');
    const one = await readPairs();
    expect.equal(one.length, 1, '单句也出 1 组原文/译文');
    expect.truthy(one[0].src.trim() && one[0].dst.trim(), '单句组含原文与译文');
    await esc();

    // 句子并列通道（≥2 条）：标题栏仍有「双语」按钮，每列各自出对照对
    await opt.locator('#sentPick input[value="free-mt"]').check();
    await opt.locator('#sentPick input[value="deepl"]').check();
    await opt.waitForTimeout(300);
    await openSelection('#multi');
    const colPairs = await readPairs('.st-col');
    expect.truthy(colPairs.length >= 3, '并列列也出逐句对照对');
    expect.equal((await headBtns(page)).filter((b) => b.text === '双语').length, 1,
      '并列模式下仍有句子显示方式按钮');
    log('并列列逐句对照：' + JSON.stringify(colPairs));
    await esc();
    await opt.close();
  }

  /* 在任意 Page 或 Frame 里选中目标段落并等它的气泡出现 */
  const readyIn = (frame) => waitFor(
    () => frame.evaluate(() => document.documentElement.getAttribute('data-st-ready') === '1').catch(() => false),
    { timeout: 8000, message: `子文档注入完成 (${frame.url()})` },
  );
  const selectIn = async (frame, selector) => {
    await frame.evaluate((sel) => {
      const el = document.querySelector(sel);
      const range = document.createRange();
      range.selectNodeContents(el);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(range);
    }, selector);
    const tip = await waitFor(() => tipBox(frame), { timeout: 4000, message: `${selector} 的气泡出现` });
    expect.truthy(tip.logo, `${frame.url()} 的气泡显示水彩 logo`);
    return tip;
  };

  /* ------- 场景 5：跨域子 iframe 与 data: iframe 里也能出气泡 ------- */
  log('场景 5 · 跨域 iframe / data: iframe 覆盖');
  const subHtml = '<!doctype html><html><body style="margin:0;font:16px/1.8 sans-serif"><p id="sub-text">Cross origin frame bubble works nicely.</p></body></html>';
  const subServer = await serve({ title: 'sub-frame', body: subHtml });
  {
    const handle = await page.evaluateHandle((src) => {
      const f = document.createElement('iframe');
      f.id = 'cross-frame';
      f.src = src;
      f.style.cssText = 'position:fixed;left:0;top:0;width:800px;height:300px;border:0;z-index:1';
      document.body.appendChild(f);
      return f;
    }, subServer.url);
    const crossFrame = await handle.contentFrame();
    await readyIn(crossFrame);
    await selectIn(crossFrame, '#sub-text');
    await page.keyboard.press('Escape');
    await handle.dispose();

    const dataHtml = '<!doctype html><p id="data-text">Data frame bubble works nicely too.</p>';
    const dataHandle = await page.evaluateHandle((src) => {
      const f = document.createElement('iframe');
      f.id = 'data-frame';
      f.src = src;
      f.style.cssText = 'position:fixed;left:0;top:0;width:800px;height:300px;border:0;z-index:1';
      document.body.appendChild(f);
      return f;
    }, 'data:text/html;charset=utf-8,' + encodeURIComponent(dataHtml));
    const dataFrame = await dataHandle.contentFrame();
    await readyIn(dataFrame);
    await selectIn(dataFrame, '#data-text');
    await page.keyboard.press('Escape');
    await dataHandle.dispose();

    // 过小的 iframe 不应挂控制器
    await page.evaluate(() => {
      const f = document.createElement('iframe');
      f.id = 'tiny-frame';
      f.srcdoc = '<p>tiny</p>';
      f.style.cssText = 'width:100px;height:60px';
      document.body.appendChild(f);
    });
    await new Promise((r) => setTimeout(r, 500));
    const tiny = await (await page.locator('#tiny-frame').elementHandle()).contentFrame();
    expect.equal(await tiny.evaluate(() => document.documentElement.getAttribute('data-st-ready')), null, '过小 iframe 不挂监听');
  }
  await subServer.close();

  /* ------- 场景 6：file:// 本地网页划词出气泡 ------- */
  log('场景 6 · file:// 本地网页');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-file-e2e-'));
  try {
    const filePath = path.join(tmpDir, 'page.html');
    fs.writeFileSync(filePath, '<!doctype html><html><body><p id="file-text">Local file page bubble works.</p></body></html>');
    await page.goto(pathToFileURL(filePath).href, { waitUntil: 'domcontentloaded' });
    await readyIn(page.mainFrame());
    await selectIn(page.mainFrame(), '#file-text');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  log('浏览器日志：\n' + (logs.text() || '（无）'));
  await context.testkit.cleanup();
  await server.close();
}
