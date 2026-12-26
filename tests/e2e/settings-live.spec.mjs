/* 设置实时生效：在 options 改完设置后，已打开的网页无需刷新立即按新设置工作，
   已打开的面板也随之重建。 */

export const meta = { name: 'selecttrans · 设置实时生效（无需刷新）' };

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
  body { margin: 40px; font: 18px/1.8 -apple-system, sans-serif; }
</style></head><body>
  <p id="phrase">Serendipity is the art of finding something good without looking for it.</p>
</body></html>`;

const panelInfo = (page) => page.evaluate(() => {
  const host = document.getElementById('st-root-host');
  if (!host || !host.shadowRoot) return null;
  const card = host.shadowRoot.querySelector('.st-card');
  if (!card) return null;
  return { text: card.textContent || '', word: (host.shadowRoot.querySelector('.st-word') || {}).textContent || '' };
});

const tipVisible = (page) => page.evaluate(() => !!document.getElementById('st-root-host-tip'));

const stored = (opt, key) => opt.evaluate((k) => new Promise((resolve) => {
  chrome.storage.local.get('settings', ({ settings }) => resolve(settings ? settings[k] : undefined));
}), key);

export default async function (t) {
  const { launch, serve, getExtensionId, captureConsole, expect, waitFor, options, log } = t;
  const server = await serve({ title: 'settings live', body: HTML });
  const context = await launch({
    headless: options.headless !== false,
    channel: options.channel,
    extensions: options.extensions && options.extensions.length ? options.extensions : ['dist'],
  });
  const id = await getExtensionId(context);
  const opt = await context.newPage();
  captureConsole(opt, { label: 'options' });
  await opt.goto('chrome-extension://' + id + '/options/index.html', { waitUntil: 'load' });
  await waitFor(() => opt.evaluate(() => !!document.getElementById('trigger')),
    { timeout: 5000, message: '设置页加载' });

  const page = context.pages()[0] || (await context.newPage());
  captureConsole(page, { label: 'page' });
  await page.goto(server.url, { waitUntil: 'domcontentloaded' });
  await waitFor(() => page.evaluate(() => document.documentElement.getAttribute('data-st-ready') === '1'),
    { timeout: 8000, message: 'content script 注入完成' });

  const box = await page.locator('#phrase').boundingBox();
  const drag = async () => {
    await page.mouse.move(box.x + 4, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 40, box.y + box.height / 2, { steps: 10 });
    await page.mouse.up();
  };

  // 默认 icon 模式：拖选只出浮标
  await drag();
  await waitFor(() => tipVisible(page), { timeout: 4000, message: 'icon 模式浮标出现' });
  expect.equal(await panelInfo(page), null, 'icon 模式不自动开面板');
  log('场景 1 · 默认 icon 模式只出浮标');

  // 在 options 改成 auto：不刷新网页，同一页拖选应直接开面板
  await opt.selectOption('#trigger', 'auto');
  await waitFor(async () => (await stored(opt, 'trigger')) === 'auto',
    { timeout: 4000, message: 'trigger 已保存为 auto' });
  await page.mouse.click(5, 5);
  await drag();
  const panel = await waitFor(() => panelInfo(page), { timeout: 5000, message: 'auto 模式自动开面板' });
  expect.equal(await tipVisible(page), false, 'auto 模式不再显示浮标');
  expect.truthy(panel.word.indexOf('Serendipity') >= 0, '面板显示拖选内容');
  log('场景 2 · options 改为 auto 后，已打开的网页直接自动弹面板（未刷新）');

  // 面板开着时关闭 AI 翻译：已打开的面板也应随之更新
  await opt.uncheck('#aiEnabled');
  await waitFor(async () => (await stored(opt, 'aiEnabled')) === false,
    { timeout: 4000, message: 'aiEnabled 已保存为 false' });
  const refreshed = await waitFor(async () => {
    const p = await panelInfo(page);
    return p && p.text.indexOf('AI 翻译已在设置中关闭') >= 0 ? p : null;
  }, { timeout: 5000, message: '已打开的面板随设置刷新' });
  expect.truthy(refreshed.text.indexOf('AI 翻译已在设置中关闭') >= 0, '面板显示关闭 AI 提示');
  log('场景 3 · 面板开着时改 options，面板实时刷新（未刷新网页）');

  await opt.close();
  await context.testkit.cleanup();
  await server.close();
}
