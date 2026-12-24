/* Chrome 原生 PDF 预览页翻译 E2E（不使用内置 PDF.js 阅读器、不跳转）：
   1) .pdf 直链保留在 Chrome 原生 PDF 查看器（URL 不变，document.contentType 为 application/pdf）；
   2) content script 在顶层 PDF 壳文档挂载（data-st-pdf=1），并展示操作提示条；
   3) 原生 PDF 页聚焦时，复制新文本（模拟用户在 PDF 里 ⌘C/Ctrl+C）自动弹出覆盖在 PDF 上的翻译面板；
   4) 关闭面板后同一份剪贴板不反复弹出，复制新内容才再次弹出；
   5) 后台转发 st:pdf-clipboard（对应 commands 快捷键 pdf-translate）可立即翻译当前剪贴板。 */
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

    /* ---- 快捷键命令注册检查 ---- */
    const sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 8000 });
    const cmds = await sw.evaluate(() => chrome.commands.getAll());
    const pdfCmd = cmds.filter((c) => c.name === 'pdf-translate')[0];
    expect.truthy(pdfCmd && pdfCmd.shortcut, '快捷键命令 pdf-translate 已注册：' + (pdfCmd && pdfCmd.shortcut));
    log('快捷键已注册：pdf-translate = ' + (pdfCmd && pdfCmd.shortcut));

    const hintVisible = await page.evaluate(() => {
      const host = document.getElementById('st-root-host-hint');
      return Boolean(host && host.shadowRoot && host.shadowRoot.querySelector('.pill'));
    });
    expect.truthy(hintVisible, '原生 PDF 页展示划词操作提示条');

    /* ---- 场景 2：复制即自动弹出覆盖面板 ---- */
    log('场景 2 · 聚焦状态下复制 PDF 文本后自动弹出翻译面板');
    await page.bringToFront();
    const writeClip = (text) => page.evaluate((t) => navigator.clipboard.writeText(t), text);
    const focusState = await page.evaluate(() => document.hasFocus());
    log('PDF 页 document.hasFocus() = ' + focusState);
    expect.truthy(focusState, 'PDF 标签页处于聚焦状态（复制监听仅在聚焦时启用）');

    await writeClip('baseline clipboard marker text');
    await page.waitForTimeout(1000); // 等轮询把哨兵写进基线
    const target1 = 'Serendipity guides curious learners forward.';
    await writeClip(target1);

    await waitFor(async () => {
      const info = await panelInfo(page);
      return Boolean(info && info.text === target1);
    }, { timeout: 10000, message: 'PDF 页自动弹出翻译面板且原文匹配' });
    const p1 = await panelInfo(page);
    expect.truthy(p1.w > 240 && p1.h > 100 && p1.y >= 0, '面板渲染在 PDF 视口内：' + JSON.stringify(p1));
    log('PDF 页上面板位置与尺寸：' + JSON.stringify(p1));

    /* ---- 场景 3：真实鼠标点击 PDF 空白处关闭面板 + 遮罩撤掉 ---- */
    log('场景 3 · 真实点击 PDF 空白处与右上角 × 都能关闭面板');
    expect.equal(await backdropCount(page), 1, '面板打开时挂上点击关闭遮罩');
    await page.mouse.click(1000, 700); // 面板之外的 PDF 内容区
    await page.waitForTimeout(900);
    expect.equal(await panelInfo(page), null, '点击 PDF 空白处关闭了面板');
    expect.equal(await backdropCount(page), 0, '关闭后遮罩已撤掉，不再挡 PDF 交互');
    expect.equal(await panelInfo(page), null, '关闭后同一份剪贴板未触发重弹');

    const target2 = 'Evidence and patience build strong minds.';
    await writeClip(target2);
    await waitFor(async () => {
      const info = await panelInfo(page);
      return Boolean(info && info.text === target2);
    }, { timeout: 10000, message: '新复制内容再次弹出面板' });
    const closeAt = await closeBtnCenter(page);
    expect.truthy(closeAt, '找到面板右上角关闭按钮');
    await page.mouse.click(closeAt.x, closeAt.y);
    await page.waitForTimeout(900);
    expect.equal(await panelInfo(page), null, '真实点击 × 关闭了面板');
    expect.equal(await backdropCount(page), 0, '关闭后遮罩已撤掉');

    /* ---- 场景 4：快捷键路径 st:pdf-clipboard 直接翻当前剪贴板 ---- */
    log('场景 4 · 手动命令路径（st:pdf-clipboard）翻译当前剪贴板');
    await sw.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      await chrome.tabs.sendMessage(tab.id, { type: 'st:pdf-clipboard' });
    });
    await waitFor(async () => {
      const info = await panelInfo(page);
      return Boolean(info && info.text === target2);
    }, { timeout: 8000, message: 'st:pdf-clipboard 立即打开剪贴板翻译面板' });
    expect.equal(await backdropCount(page), 1, '快捷键打开面板后同样挂上关闭遮罩');
    await page.mouse.click(1000, 700);
    await page.waitForTimeout(400);
    expect.equal(await panelInfo(page), null, '快捷键打开的面板也能点 PDF 空白处关闭');
    log('快捷键手动触发与关闭路径均通过');

    log('浏览器日志：\n' + (logs.text() || '（无）'));
  } finally {
    await context.testkit.cleanup();
    await new Promise((resolve) => server.close(resolve));
  }
}
