/* 设置页与弹窗的加载冒烟：改动 options.js / popup.js 后最容易踩的是
   「HTML 里删了某个 id，JS 还在 $('xxx')」—— 这里直接把两个页面打开跑一遍，
   断言关键控件存在且没有脚本报错。 */

export const meta = { name: 'selecttrans · 设置页与弹窗' };

export default async function (t) {
  const { launch, captureConsole, getExtensionId, expect, waitFor, options, log } = t;

  const context = await launch({
    headless: options.headless !== false,
    channel: options.channel,
    extensions: options.extensions && options.extensions.length ? options.extensions : ['dist'],
  });

  const id = await getExtensionId(context);
  log('extension id: ' + id);

  const errors = [];
  const open = async (path) => {
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(path + ' → ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(path + ' → ' + m.text()); });
    await page.goto('chrome-extension://' + id + path, { waitUntil: 'load' });
    captureConsole(page, { label: path });
    return page;
  };

  /* ---- 设置页 ---- */
  const opt = await open('/options/index.html');
  await waitFor(() => opt.evaluate(() => !!document.getElementById('sentPick')),
    { timeout: 5000, message: '设置页加载' });

  const optInfo = await opt.evaluate(() => {
    const ids = ['provider', 'targetLang', 'trigger', 'azKey', 'azRegion', 'ggKey', 'lbBase',
      'lbKey', 'deeplKey', 'wbBase', 'sentPick', 'sentPerSentence', 'sentDict',
      'src-youdao', 'src-collins', 'src-sentences', 'src-wiktionary', 'src-freedict', 'src-ydsimple',
      'azureCard', 'googleCard', 'libreCard', 'deeplCard', 'openaiCard', 'workbuddyCard'];
    const missing = ids.filter((i) => !document.getElementById(i));
    return {
      missing,
      hasLegacySentProvider: !!document.getElementById('sentProvider'),
      hasSentModeSelect: !!document.getElementById('sentMode'),
      providers: Array.from(document.getElementById('provider').options).map((o) => o.value),
      cmpPick: Array.from(document.querySelectorAll('#cmpPick input')).map((i) => i.value),
      sentPick: Array.from(document.querySelectorAll('#sentPick input')).map((i) => i.type + ':' + i.value),
      cards: ids.filter((i) => /Card$/.test(i))
        .map((i) => i + '=' + (document.getElementById(i).hidden ? 'hidden' : 'shown')),
      logo: (() => {
        const el = document.querySelector('.logo');
        return el ? { tag: el.tagName, src: el.getAttribute('src'),
          ok: el.tagName === 'IMG' && el.complete && el.naturalWidth > 0 } : null;
      })(),
    };
  });
  expect.equal(optInfo.missing.length, 0, '设置页缺少控件：' + optInfo.missing.join(', '));
  expect.equal(optInfo.providers.length, 8, '通道下拉 8 项：' + optInfo.providers.join('/'));
  expect.truthy(optInfo.providers.indexOf('azure') >= 0
    && optInfo.providers.indexOf('google') >= 0
    && optInfo.providers.indexOf('libre') >= 0, '主通道含 azure / google / libre');
  expect.equal(optInfo.hasLegacySentProvider, false, '句子专用通道下拉已删除');
  expect.equal(optInfo.hasSentModeSelect, false, '显示方式下拉已删除，只留说明与面板按钮');
  expect.equal(optInfo.sentPick.length, 8, '句子专用通道复选框 8 项：' + optInfo.sentPick.join('/'));
  expect.truthy(optInfo.sentPick.every((x) => x.indexOf('checkbox:') === 0), '句子通道全部是复选框形式');
  expect.equal(optInfo.cmpPick.length, 8, '并列勾选 8 项：' + optInfo.cmpPick.join('/'));
  expect.truthy(optInfo.cmpPick.indexOf('libre') >= 0, 'LibreTranslate 可勾进并排');
  expect.truthy(optInfo.providers.indexOf('workbuddy') >= 0, 'WorkBuddy 本机桥接通道在列');
  expect.truthy(optInfo.logo && optInfo.logo.ok && optInfo.logo.src === '../icons/icon48.png',
    '设置页标题 logo 为水彩字标图片');
  log('卡片显隐：' + optInfo.cards.join(' '));

  /* 主通道下拉与所选通道凭据卡紧挨着：位于当前激活卡片内部，切换时跟随移动 */
  const placement = await opt.evaluate(async () => {
    const sel = document.getElementById('provider');
    const move = async (v) => {
      sel.value = v;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      const card = sel.closest('.card');
      return {
        value: sel.value,
        cardId: card && card.id,
        cardHidden: card && card.hidden,
        visibleCards: Array.from(document.querySelectorAll('.card')).filter((c) => !c.hidden).map((c) => c.id),
      };
    };
    const results = [];
    for (const v of ['azure', 'deepl', 'chrome-ai', 'free-mt', 'openai']) results.push(await move(v));
    return results;
  });
  const expectCardOf = { azure: 'azureCard', deepl: 'deeplCard', 'chrome-ai': 'chromeAiCard', 'free-mt': 'freeMtCard', openai: 'openaiCard' };
  for (const r of placement) {
    expect.equal(r.cardId, expectCardOf[r.value], `主通道下拉位于 ${r.value} 对应卡片内`);
    expect.truthy(r.cardHidden === false, `当前通道卡片 ${r.cardId} 可见`);
  }
  log('主通道下拉跟随卡片验证通过：' + placement.map((r) => r.value + '→' + r.cardId).join(', '));

  /* 句子专用通道复选框：0/1/多条分别保存为 sentence.providers */
  const sentPick = await opt.evaluate(async () => {
    const boxes = Array.from(document.querySelectorAll('#sentPick input'));
    const pick = async (values) => {
      boxes.forEach((b) => {
        b.checked = values.indexOf(b.value) >= 0;
        b.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await new Promise((r) => setTimeout(r, 60));
      const s = (await chrome.storage.local.get('settings')).settings;
      return { providers: s.sentence.providers || [], provider: s.sentence.provider };
    };
    return {
      one: await pick(['workbuddy']),
      many: await pick(['deepl', 'workbuddy']),
      none: await pick([]),
    };
  });
  expect.equal(sentPick.one.providers.join(','), 'workbuddy', '勾选 1 条 → sentence.providers=[workbuddy]');
  expect.equal(sentPick.one.provider, 'workbuddy', '单条时同步 provider 字段');
  expect.equal(sentPick.many.providers.join(','), 'deepl,workbuddy', '勾选多条 → 按 DOM 顺序保存');
  expect.equal(sentPick.none.providers.join(','), '', '清空勾选 → 跟随主通道');
  log('句子专用通道复选框保存验证通过');

  /* ---- 弹窗 ---- */
  const pop = await open('/popup/index.html');
  await waitFor(() => pop.evaluate(() => !!document.getElementById('provider')),
    { timeout: 5000, message: '弹窗加载' });

  const popInfo = await pop.evaluate(() => {
    const logo = document.querySelector('.logo');
    return {
      providers: Array.from(document.getElementById('provider').options).map((o) => o.value),
      note: document.getElementById('authNote').textContent.trim(),
      box: document.getElementById('authBox').textContent.trim(),
      logo: logo ? { tag: logo.tagName, src: logo.getAttribute('src'),
        ok: logo.tagName === 'IMG' && logo.complete && logo.naturalWidth > 0 } : null,
    };
  });
  expect.equal(popInfo.providers.length, 8, '弹窗通道 8 项：' + popInfo.providers.join('/'));
  expect.truthy(popInfo.box.length > 0, '授权区有内容：' + popInfo.box);
  expect.truthy(popInfo.logo && popInfo.logo.ok && popInfo.logo.src === '../icons/icon48.png',
    '弹窗标题 logo 为水彩字标图片');
  log('弹窗提示：' + popInfo.note);

  await waitFor(() => errors.length >= 0, { timeout: 200 });
  if (errors.length) throw new Error('页面报错：\n' + errors.join('\n'));
  log('两个页面均无脚本报错');

  await context.testkit.cleanup();
}
