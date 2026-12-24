/* Content Script 入口：幂等注入 —— 重复注入时先把旧实例销毁，
   保证同页面永远只有一个控制器、一套监听。 */
import { TranslationController } from './TranslationController';

declare global {
  interface Window {
    __selectTrans?: TranslationController;
  }
}

if (window.__selectTrans) window.__selectTrans.destroy();

// Chrome 原生 PDF 预览页（document.contentType === 'application/pdf'）保留原生查看器不跳转，
// 控制器会在顶层壳文档挂载 PDF 剪贴板翻译（浮层可覆盖在原生 PDF 之上）。
// 过小的子 iframe（广告条、统计像素框）里塞不下面板，不挂划词监听
const tooSmallFrame = window !== window.top
  && (window.innerWidth < 240 || window.innerHeight < 120);

if (!tooSmallFrame) {
  const controller = new TranslationController();
  window.__selectTrans = controller;
  void controller.start();
}
