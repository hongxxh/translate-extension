/* 选中文本后的点击交互：单击显示「译」浮标，双击直接打开整段选区的翻译面板。
   双击时浏览器会把选区收成被点中的单词，因此面板必须显示双击前的整段选区。 */

export const meta = { name: 'selecttrans · 划词单击/双击交互' };

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
  body { margin: 40px; font: 18px/1.8 -apple-system, sans-serif; }
</style></head><body>
  <p id="phrase">Serendipity is the art of finding something good without looking for it.</p>
  <p id="word">defer</p>
</body></html>`;

const tipBox = (page) => page.evaluate(() => {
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

const panelWord = (page) => page.evaluate(() => {
  const host = document.getElementById('st-root-host');
  if (!host || !host.shadowRoot) return null;
  const w = host.shadowRoot.querySelector('.st-word');
  return w ? w.textContent.trim() : null;
});

/* 返回段落里某个子串首尾的屏幕坐标，用于真实鼠标拖选 */
const subRange = (page, selector, text) => page.evaluate(({ selector, text }) => {
  const el = document.querySelector(selector);
  const node = el.firstChild;
  const idx = (node.textContent || '').indexOf(text);
  if (idx < 0) return null;
  const r = document.createRange();
  r.setStart(node, idx);
  r.setEnd(node, idx + text.length);
  const rects = Array.from(r.getClientRects());
  const first = rects[0];
  const last = rects[rects.length - 1];
  return {
    from: { x: first.left + 2, y: first.top + first.height / 2 },
    to: { x: last.right - 2, y: last.top + last.height / 2 },
    middle: { x: first.left + first.width / 2, y: first.top + first.height / 2 },
  };
}, { selector, text });

export default async function (t) {
  const { launch, serve, captureConsole, expect, waitFor, options, log } = t;
  const server = await serve({ title: 'select click', body: HTML });
  const context = await launch({
    headless: options.headless !== false,
    channel: options.channel,
    extensions: options.extensions && options.extensions.length ? options.extensions : ['dist'],
  });
  const page = context.pages()[0] || (await context.newPage());
  captureConsole(page, { label: 'page' });
  await page.goto(server.url, { waitUntil: 'domcontentloaded' });
  await waitFor(() => page.evaluate(() => document.documentElement.getAttribute('data-st-ready') === '1'),
    { timeout: 8000, message: 'content script 注入完成' });

  const PHRASE = 'Serendipity is the art of finding something good';
  const r = await subRange(page, '#phrase', PHRASE);
  expect.truthy(Boolean(r), '定位到目标选区');

  // 拖选整段 → 浮标出现
  await page.mouse.move(r.from.x, r.from.y);
  await page.mouse.down();
  await page.mouse.move(r.to.x, r.to.y, { steps: 12 });
  await page.mouse.up();
  const tip = await waitFor(() => tipBox(page), { timeout: 4000, message: '拖选后浮标出现' });
  expect.truthy(tip.logo, '浮标显示水彩 logo');
  expect.equal(tip.alt, '译', '浮标保留「译」无障碍标签');
  log('场景 1 · 拖选后出现浮标');

  // 单击选区内部 → 浮标仍在（浏览器会收起选区，浮标用记住的选区恢复）
  await page.mouse.click(r.middle.x, r.middle.y);
  const tip2 = await waitFor(() => tipBox(page), { timeout: 4000, message: '单击选区后浮标出现' });
  expect.truthy(tip2.logo, '单击后浮标仍显示水彩 logo');
  log('场景 2 · 单击选区显示浮标');

  // 双击选区内部 → 直接打开整段选区的面板，而不是被双击的单词
  await page.mouse.dblclick(r.middle.x, r.middle.y);
  const word = await waitFor(() => panelWord(page), { timeout: 5000, message: '双击后直接打开面板' });
  expect.equal(word, PHRASE, '双击翻译的是整段选区，不是被双击的单词');
  expect.equal(await tipBox(page), null, '打开面板后浮标移除');
  log('场景 3 · 双击直接打开整段选区「' + word + '」的面板');

  // 无选区时双击一个单词 → 直接打开该词的面板
  await page.keyboard.press('Escape');
  await waitFor(async () => (await panelWord(page)) === null, { timeout: 3000, message: 'Esc 关闭面板' });
  const w = await subRange(page, '#word', 'defer');
  await page.mouse.dblclick(w.middle.x, w.middle.y);
  const word2 = await waitFor(() => panelWord(page), { timeout: 5000, message: '双击单词直接打开面板' });
  expect.equal(word2, 'defer', '双击单词打开该词面板');
  log('场景 4 · 双击单词「' + word2 + '」直接打开面板');

  await context.testkit.cleanup();
  await server.close();
}
