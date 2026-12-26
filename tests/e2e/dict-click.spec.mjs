/* 词典区单击取词：在例句/释义里单击某个单词，面板切换成该词的翻译。
   词典接口用本地路由桩返回，避免外网波动影响 E2E。 */

export const meta = { name: 'selecttrans · 词典区单击查词' };

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
  body { margin: 0; font: 16px/1.8 -apple-system, sans-serif; }
  #word { margin: 20px; }
</style></head><body>
  <p id="word">serendipity</p>
</body></html>`;

const YOUDAO = {
  ec: {
    word: [{
      ukphone: 'ˌserənˈdɪpəti', usphone: 'ˌserənˈdɪpəti',
      trs: [{ tr: [{ l: { i: ['n. 意外发现美好事物的运气'] } }] }],
    }],
  },
  collins: {
    collins_entries: [{
      star: 3,
      entries: { entry: [{ tran_entry: [{
        pos_entry: { pos: 'N-UNCOUNT' },
        tran: 'Serendipity is the luck some people have in finding interesting things by chance.',
        exam_sents: { sent: [{
          eng_sent: 'To move through something such as a hole, opening, or pipe means to move directly from one side or end of it to the other.',
          chn_sent: '穿过',
        }] },
      }] }] },
    }],
  },
  blng_sents_part: {
    'sentence-pair': [{
      'sentence-eng': 'Some of the best effects in my garden have been the result of serendipity.',
      'sentence-translation': '我花园里最珍贵的几件物品是机缘巧合之下意外所得。',
    }],
  },
};

const box = (page) => page.evaluate(() => {
  const host = document.getElementById('st-root-host');
  if (!host || !host.shadowRoot) return null;
  const w = host.shadowRoot.querySelector('.st-word');
  return w ? w.textContent.trim() : null;
});

const tipBox = (page) => page.evaluate(() => {
  const host = document.getElementById('st-root-host-tip');
  if (!host || !host.shadowRoot) return null;
  const btn = host.shadowRoot.querySelector('.st-tip');
  if (!btn) return null;
  const r = btn.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height };
});

export default async function (t) {
  const { launch, serve, captureConsole, expect, waitFor, options, log } = t;
  const server = await serve({ title: 'dict dblclick', body: HTML });
  const context = await launch({
    headless: options.headless !== false,
    channel: options.channel,
    extensions: options.extensions && options.extensions.length ? options.extensions : ['dist'],
  });
  // 拦截 service worker 发出的词典请求，返回固定例句
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (url.indexOf('dict.youdao.com/jsonapi') >= 0) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(YOUDAO) });
    }
    if (url.indexOf('api.dictionaryapi.dev') >= 0 || url.indexOf('freedictionaryapi.com') >= 0
      || url.indexOf('dict.youdao.com/suggest') >= 0) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    return route.continue();
  });

  const page = context.pages()[0] || (await context.newPage());
  captureConsole(page, { label: 'page' });
  await page.goto(server.url, { waitUntil: 'domcontentloaded' });
  await waitFor(() => page.evaluate(() => document.documentElement.getAttribute('data-st-ready') === '1'),
    { timeout: 8000, message: 'content script 注入完成' });

  // 选中 serendipity → 点气泡开面板
  await page.evaluate(() => {
    const el = document.getElementById('word');
    const r = document.createRange();
    r.selectNodeContents(el);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(r);
    const b = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: b.left + 20, clientY: b.top + 5 }));
  });
  const tip = await waitFor(() => tipBox(page), { timeout: 4000, message: '气泡出现' });
  await page.mouse.move(tip.x + tip.w / 2, tip.y + tip.h / 2);
  await page.mouse.down();
  await page.mouse.up();
  await waitFor(async () => (await box(page)) === 'serendipity' ? true : null,
    { timeout: 4000, message: '面板打开' });

  // 在柯林斯例句里定位单词「something」的独立可点击 span，并真实单击
  const target = await waitFor(() => page.evaluate(() => {
    const sr = document.getElementById('st-root-host')?.shadowRoot;
    if (!sr) return null;
    const el = Array.from(sr.querySelectorAll('.st-ex-en, .st-sent-en'))
      .filter((x) => (x.textContent || '').indexOf('move through something') >= 0)[0];
    if (!el) return null;
    const span = Array.from(el.querySelectorAll('.st-lookup-word'))
      .filter((x) => x.textContent === 'something')[0];
    if (!span) return null;
    span.scrollIntoView({ block: 'center' });
    const r = span.getBoundingClientRect();
    return {
      word: 'something', x: r.x + r.width / 2, y: r.y + r.height / 2,
      w: r.width, h: r.height, from: el.className,
      cursor: getComputedStyle(span).cursor,
      hoverBg: getComputedStyle(span).backgroundColor,
      title: span.title,
      cnWrapped: Array.from(sr.querySelectorAll('.st-def-t'))
        .some((d) => (d.textContent || '').indexOf('意外发现') >= 0
          && Array.from(d.querySelectorAll('.st-lookup-word')).some((s) => /[\u4e00-\u9fff]/.test(s.textContent || ''))),
    };
  }), { timeout: 8000, message: '词典英文例句加载并定位到目标词' });
  expect.equal(target.cursor, 'pointer', '英文单词光标为可点击式样');
  expect.equal(target.title, '单击查词', '英文单词带单击查词提示');
  expect.equal(target.cnWrapped, false, '中文释义未被包成可点击单词');
  log('单击例句中的单词：' + target.word + '（' + target.from + '，x=' + Math.round(target.x) + ' y=' + Math.round(target.y) + ' ' + Math.round(target.w) + '×' + Math.round(target.h) + '，cursor=' + target.cursor + '）');

  await page.mouse.move(target.x, target.y);
  const hovered = await page.evaluate(() => {
    const sr = document.getElementById('st-root-host')?.shadowRoot;
    const span = Array.from(sr.querySelectorAll('.st-lookup-word')).filter((x) => x.textContent === 'something')[0];
    return span ? getComputedStyle(span).backgroundColor : '';
  });
  expect.equal(hovered !== target.hoverBg, true, '悬停英文单词时出现高亮背景');
  log('悬停高亮：' + target.hoverBg + ' → ' + hovered);

  await page.mouse.click(target.x, target.y);
  await waitFor(async () => (await box(page)) === target.word ? true : null,
    { timeout: 5000, message: '面板切换成被单击的单词' });
  expect.equal(await box(page), target.word, '面板标题变为单击的单词：' + target.word);
  log('已切换为「' + target.word + '」的翻译');
}
