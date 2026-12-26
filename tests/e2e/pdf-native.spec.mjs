/* Chrome 原生 PDF 预览页翻译 E2E（不跳转、不替换阅读器、不读剪贴板、不轮询、无快捷键）：
   1) .pdf 直链保留在 Chrome 原生 PDF 查看器（URL 不变，document.contentType 为 application/pdf）；
   2) content script 在顶层 PDF 壳文档挂载（data-st-pdf=1），展示提示条与常驻「译」浮标；
   3) 无 pdf-translate 快捷键、无 st-pdf-translate 剪贴板菜单、无 clipboardRead 权限；
   4) 剪贴板变化不会自动弹面板；点常驻「译」浮标在无原生桥接时给出右键兜底提示，不读剪贴板；
   5) background 发 st:open（右键菜单 selectionText）弹的是选区文字而非剪贴板；
   6) 面板打开时挂遮罩，真实点击 PDF 空白处与右上角 × 都能关闭并撤掉遮罩。 */
import http from 'node:http';

export const meta = { name: 'selecttrans · 原生 PDF 预览翻译' };

function buildPdf() {
  const content = 'BT /F1 20 Tf 50 720 Td (Serendipity guides curious learners forward.) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefPos = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

function panelInfo(page) {
  return page.evaluate(() => {
    const host = document.getElementById('st-root-host');
    if (!host || !host.shadowRoot) return null;
    const card = host.shadowRoot.querySelector('.st-card');
    const word = host.shadowRoot.querySelector('.st-word');
    if (!card || !word) return null;
    const r = card.getBoundingClientRect();
    return { text: word.textContent || '', x: r.x, y: r.y, w: r.width, h: r.height };
  });
}

const backdropCount = (page) => page.evaluate(() => document.querySelectorAll('[data-st-pdf-backdrop="1"]').length);

function pdfBtnBox(page) {
  return page.evaluate(() => {
    const host = document.getElementById('st-root-host-pdf-btn');
    const btn = host && host.shadowRoot && host.shadowRoot.querySelector('.st-tip');
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: btn.textContent.trim(), w: r.width };
  });
}

function hintText(page) {
  return page.evaluate(() => {
    const host = document.getElementById('st-root-host-hint');
    const span = host && host.shadowRoot && host.shadowRoot.querySelector('.pill span');
    return span ? span.textContent || '' : '';
  });
}

function closeBtnCenter(page) {
  return page.evaluate(() => {
    const host = document.getElementById('st-root-host');
    const btn = host && host.shadowRoot && host.shadowRoot.querySelector('.st-close');
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
}

export default async function (t) {
  const { launch, captureConsole, expect, waitFor, options, log } = t;
  const pdfBuf = buildPdf();

  const server = http.createServer((req, res) => {
    if ((req.url || '').split('?')[0] === '/book.pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end(pdfBuf);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body>HTML page</body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const context = await launch({
    headless: options.headless !== false,
    channel: options.channel,
    extensions: options.extensions && options.extensions.length ? options.extensions : ['dist'],
  });
  const page = context.pages()[0] || (await context.newPage());
  await page.setViewportSize({ width: 1280, height: 860 });
  const logs = captureConsole(page, { label: 'pdf-native' });

  const gotoPdf = async (url) => {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
    } catch (e) {
      if (!/ERR_ABORTED/.test(e && e.message ? e.message : String(e))) throw e;
    }
  };

  try {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base }).catch(() => {});

    log('场景 1 · .pdf 直链保留在 Chrome 原生预览，不跳转');
    await gotoPdf(`${base}/book.pdf`);
    await waitFor(() => page.evaluate(() => document.contentType === 'application/pdf'
      && document.documentElement.getAttribute('data-st-pdf') === '1'), { timeout: 10000, message: '原生 PDF 壳文档挂载 PDF 模式' });
    const urlNow = page.url();
    expect.truthy(urlNow.startsWith(`${base}/book.pdf`), 'URL 仍是原生 PDF 地址：' + urlNow);
    expect.truthy(!urlNow.includes('pdf-viewer'), '未跳转到内置阅读器');

    const sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 8000 });
    const cmds = await sw.evaluate(() => (chrome.commands && chrome.commands.getAll ? chrome.commands.getAll() : []));
    expect.equal(cmds.filter((c) => c.name === 'pdf-translate').length, 0, '不再注册 pdf-translate 快捷键');
    const menuState = await sw.evaluate(async () => {
      let oldMenu = false;
      try { await chrome.contextMenus.update('st-pdf-translate', { title: 'x' }); oldMenu = true; } catch { /* 已移除 */ }
      let lookupMenu = false;
      try {
        await chrome.contextMenus.update('st-lookup', { title: '用「划词译」翻译选中的内容' });
        lookupMenu = true;
      } catch { /* 不可更新 */ }
      return { oldMenu, lookupMenu };
    });
    expect.equal(menuState.oldMenu, false, '不再注册 st-pdf-translate 剪贴板菜单');
    expect.equal(menuState.lookupMenu, true, '选区右键菜单 st-lookup 已注册');
    const manifest = await sw.evaluate(() => chrome.runtime.getManifest());
    expect.equal((manifest.permissions || []).includes('clipboardRead'), false, 'manifest 不再申请 clipboardRead 权限');
    log('无快捷键 / 无剪贴板权限 / 只保留选区右键菜单');

    const hintVisible = await page.evaluate(() => {
      const host = document.getElementById('st-root-host-hint');
      return Boolean(host && host.shadowRoot && host.shadowRoot.querySelector('.pill'));
    });
    expect.truthy(hintVisible, '原生 PDF 页展示划词操作提示条');
    const pdfBtn = await waitFor(() => pdfBtnBox(page), { timeout: 4000, message: '常驻「译」浮标出现' });
    expect.equal(pdfBtn.text, '译', '常驻浮标上写着「译」');
    expect.truthy(pdfBtn.w >= 24, '常驻浮标命中区足够大');

    /* ---- 场景 2：剪贴板变化不自动弹面板，点浮标不读剪贴板 ---- */
    log('场景 2 · 复制新文本不会自动弹面板，点常驻浮标不读剪贴板');
    await page.bringToFront();
    const writeClip = (text) => page.evaluate((t) => navigator.clipboard.writeText(t), text);
    const sentinel = 'CLIPBOARD_SENTINEL_DO_NOT_TRANSLATE';
    await writeClip(sentinel);
    await page.waitForTimeout(1500);
    expect.equal(await panelInfo(page), null, '剪贴板变化后没有自动弹出面板');
    expect.equal(await backdropCount(page), 0, '无面板时没有挂遮罩');
    await page.mouse.click(pdfBtn.x, pdfBtn.y);
    await page.waitForTimeout(600);
    const afterBtn = await panelInfo(page);
    expect.truthy(!afterBtn || afterBtn.text !== sentinel, '点击常驻浮标没有读剪贴板哨兵');
    expect.equal(afterBtn, null, '无 AX 选区且无原生桥接时不弹面板');
    expect.truthy((await hintText(page)).includes('右键'), '原生桥接不可用时提示改用右键菜单');
    expect.truthy(Boolean(await pdfBtnBox(page)), '浮标点击后仍常驻');

    /* ---- 场景 3：右键菜单 selectionText → st:open，弹选区而非剪贴板 ---- */
    log('场景 3 · 选区右键菜单 st:open 打开选中文本（不是剪贴板）');
    const openSelection = (text) => sw.evaluate(async (t) => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      await chrome.tabs.sendMessage(tab.id, { type: 'st:open', text: t });
    }, text);
    const target1 = 'Serendipity guides curious learners forward.';
    await openSelection(target1);
    await waitFor(async () => {
      const info = await panelInfo(page);
      return Boolean(info && info.text === target1);
    }, { timeout: 8000, message: '选区菜单打开面板' });
    const p1 = await panelInfo(page);
    expect.equal(p1.text, target1, '面板展示的是选区文字');
    expect.truthy(p1.text !== sentinel, '面板没有误读剪贴板哨兵：' + p1.text);
    expect.truthy(p1.w > 240 && p1.h > 100 && p1.y >= 0, '面板渲染在 PDF 视口内：' + JSON.stringify(p1));
    expect.equal(await backdropCount(page), 1, '面板打开时挂上点击关闭遮罩');
    expect.truthy(Boolean(await pdfBtnBox(page)), '面板打开时常驻「译」浮标仍在');
    log('PDF 页上面板位置与尺寸：' + JSON.stringify(p1));

    /* ---- 场景 4：真实鼠标点击 PDF 空白处与右上角 × 都能关闭面板 ---- */
    log('场景 4 · 真实点击 PDF 空白处与右上角 × 都能关闭面板');
    await page.mouse.click(1000, 700); // 面板之外的 PDF 内容区
    await page.waitForTimeout(400);
    expect.equal(await panelInfo(page), null, '点击 PDF 空白处关闭了面板');
    expect.equal(await backdropCount(page), 0, '关闭后遮罩已撤掉，不再挡 PDF 交互');

    const target2 = 'Evidence and patience build strong minds.';
    await openSelection(target2);
    await waitFor(async () => {
      const info = await panelInfo(page);
      return Boolean(info && info.text === target2);
    }, { timeout: 8000, message: '再次右键菜单打开新选区面板' });
    const closeAt = await closeBtnCenter(page);
    expect.truthy(closeAt, '找到面板右上角关闭按钮');
    await page.mouse.click(closeAt.x, closeAt.y);
    await page.waitForTimeout(400);
    expect.equal(await panelInfo(page), null, '真实点击 × 关闭了面板');
    expect.equal(await backdropCount(page), 0, '关闭后遮罩已撤掉');
    log('选区右键翻译、剪贴板隔离与两种关闭路径均通过');

    log('浏览器日志：\n' + (logs.text() || '（无）'));
  } finally {
    await context.testkit.cleanup();
    await new Promise((resolve) => server.close(resolve));
  }
}
