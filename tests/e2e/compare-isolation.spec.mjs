/* 第 1 节（单词并列）与第 8 节（句子专用通道/并列）互不串写。
   回归场景：第 1 节勾选曾漏到句子并列里，且面板「单条/对照」按钮把
   第 1 节通道写进第 8 节，导致单词设置被句子操作覆盖。 */

export const meta = { name: 'selecttrans · 单词/句子并列隔离' };

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
  body { margin: 0; font: 16px/1.8 -apple-system, sans-serif; }
  #word { margin: 20px; }
  #sent { margin: 40px 20px; }
</style></head><body>
  <p id="word">serendipity</p>
  <p id="sent">It is fine. We can go now.</p>
</body></html>`;

export default async function (t) {
  const { launch, serve, getExtensionId, expect, waitFor, options, log } = t;

  const server = await serve({ title: 'compare isolation', body: HTML });
  const context = await launch({
    headless: options.headless !== false,
    channel: options.channel,
    extensions: options.extensions && options.extensions.length ? options.extensions : ['dist'],
  });

  const id = await getExtensionId(context);
  const opt = await context.newPage();
  await opt.goto('chrome-extension://' + id + '/options/index.html');
  await waitFor(() => opt.evaluate(() => !!document.getElementById('sentPick')),
    { timeout: 5000, message: '设置页加载' });

  const page = context.pages()[0] || (await context.newPage());
  await page.goto(server.url, { waitUntil: 'domcontentloaded' });
  await waitFor(() => page.evaluate(() => document.documentElement.getAttribute('data-st-ready') === '1'),
    { timeout: 8000, message: 'content script 注入完成' });

  const setSettings = async (cmp, sent) => {
    await opt.evaluate(async ({ cmp, sent }) => {
      const cur = (await chrome.storage.local.get('settings')).settings || {};
      await chrome.storage.local.set({ settings: {
        ...cur,
        compare: { enabled: cmp.length >= 2, providers: cmp },
        sentence: { ...cur.sentence, providers: sent, provider: sent.length === 1 ? sent[0] : 'follow' },
      } });
    }, { cmp, sent });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitFor(() => page.evaluate(() => document.documentElement.getAttribute('data-st-ready') === '1'),
      { timeout: 8000, message: '重载后 content script 就绪' });
  };
  const readSettings = () => opt.evaluate(async () => {
    const s = (await chrome.storage.local.get('settings')).settings;
    return { cmp: s.compare.providers, cmpEnabled: s.compare.enabled, sent: s.sentence.providers };
  });
  const select = async (sel) => {
    await page.evaluate((s) => {
      const el = document.querySelector(s);
      const r = document.createRange();
      r.selectNodeContents(el);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(r);
      const b = el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: b.left + 20, clientY: b.top + 5 }));
    }, sel);
    await waitFor(() => page.evaluate(() => {
      const h = document.getElementById('st-root-host-tip');
      return !!(h && h.shadowRoot && h.shadowRoot.querySelector('.st-tip'));
    }), { timeout: 4000, message: `${sel} 气泡出现` });
    await page.evaluate(() => document.getElementById('st-root-host-tip').shadowRoot.querySelector('.st-tip')
      .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    return waitFor(() => page.evaluate(() => {
      const h = document.getElementById('st-root-host');
      return !!(h && h.shadowRoot && h.shadowRoot.querySelector('.st-card'));
    }), { timeout: 4000, message: `${sel} 面板打开` });
  };
  const norm = (cols) => cols.map((c) => c.replace(/(失败|不可用|缓存|本机)$/, '').trim()).join(',');
  const readPanel = () => page.evaluate(() => {
    const h = document.getElementById('st-root-host');
    const sr = h && h.shadowRoot;
    return {
      grid: !!sr && !!sr.querySelector('.st-ai-grid'),
      cols: sr ? Array.from(sr.querySelectorAll('.st-col .st-col-hd')).map((c) => c.textContent.trim()) : [],
      singleSel: sr && sr.querySelector('.st-ch') ? sr.querySelector('.st-ch').value : null,
    };
  });
  const clickHead = async (label) => {
    const ok = await page.evaluate((want) => {
      const h = document.getElementById('st-root-host');
      if (!h || !h.shadowRoot) return false;
      const btn = Array.from(h.shadowRoot.querySelectorAll('.st-sec-hd button'))
        .filter((b) => b.textContent.trim() === want)[0];
      if (!btn) return false;
      btn.click();
      return true;
    }, label);
    expect.truthy(ok, `面板存在「${label}」按钮`);
    await waitFor(async () => (await readPanel()) !== null, { timeout: 3000, message: '面板重开' });
  };
  const close = async () => {
    await page.keyboard.press('Escape');
    await waitFor(async () => !(await page.evaluate(() => !!document.getElementById('st-root-host'))),
      { timeout: 3000, message: 'Esc 关闭面板' });
  };

  /* 第 8 节不勾：第 1 节单词并列生效，但不漏到句子 */
  log('场景 1 · 第 1 节并列只作用于单词');
  await setSettings(['deepl', 'workbuddy'], []);
  await select('#word');
  const w1 = await readPanel();
  expect.equal(norm(w1.cols), 'DeepL,WorkBuddy · 本机桥接', '单词按第 1 节两列并排');
  await close();
  await select('#sent');
  const s1 = await readPanel();
  expect.equal(s1.grid, false, '第 8 节不勾时句子不进入第 1 节的并列');
  expect.equal(s1.singleSel, 'chrome-ai', '句子走第 1 节主通道单条');
  await close();

  /* 第 8 节勾 2 条：句子按第 8 节并列，单词仍按第 1 节 */
  log('场景 2 · 第 8 节句子并列不与第 1 节互相覆盖');
  await setSettings(['deepl', 'workbuddy'], ['chrome-ai', 'deepl']);
  await select('#word');
  expect.equal(norm((await readPanel()).cols), 'DeepL,WorkBuddy · 本机桥接', '单词仍按第 1 节');
  await close();
  await select('#sent');
  const s2 = await readPanel();
  expect.equal(s2.grid, true, '句子按第 8 节进入并列');
  expect.equal(s2.cols.length, 2, '句子并列 2 列');
  expect.truthy(s2.cols[0].indexOf('本地模型') === 0 && s2.cols[1].indexOf('DeepL') === 0,
    '句子列来自第 8 节：' + s2.cols.join(' / '));
  await close();

  /* 句子面板「单条」只清第 8 节，不改第 1 节；单词面板「对照」只改第 1 节 */
  log('场景 3 · 面板单条/对照按钮不跨节串写');
  await select('#sent');
  await clickHead('单条');
  let st = await readSettings();
  expect.equal(st.sent.join(','), '', '句子点「单条」清空 sentence.providers');
  expect.equal(st.cmp.join(','), 'deepl,workbuddy', '第 1 节 compare.providers 未被句子按钮改动');
  await clickHead('对照');
  st = await readSettings();
  expect.equal(st.sent.join(','), 'chrome-ai,deepl', '句子点「对照」写入第 8 节默认两条');
  expect.equal(st.cmp.join(','), 'deepl,workbuddy', '第 1 节仍未被动过');
  await close();

  await select('#word');
  await clickHead('单条');
  st = await readSettings();
  expect.equal(st.cmpEnabled, false, '单词点「单条」关闭第 1 节并列');
  expect.equal(st.sent.join(','), 'chrome-ai,deepl', '第 8 节 sentence.providers 未被单词按钮改动');
  await close();

  log('第 1 节与第 8 节完全隔离');
}
