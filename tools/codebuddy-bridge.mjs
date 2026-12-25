#!/usr/bin/env node
/* WorkBuddy 本机桥接：把划词译扩展的 HTTP 请求转成 codebuddy CLI 调用。
   MV3 service worker 不能起子进程，所以由这个常驻脚本代为 spawn CLI。

   启动（终端里跑，token 自动从 .zshrc 继承）：
     node tools/codebuddy-bridge.mjs
   默认监听 127.0.0.1:34578，可用环境变量 ST_BRIDGE_PORT 覆盖。

   协议：
     GET  /health    -> {ok:true}
     POST /translate -> 入参 {text, targetLang, kind?}（kind='word' 出三行词典格式），
                       出参 {ok:true,text} 或 {ok:false,error}
                       入参 {sentences:[...], targetLang} 为逐句批量：
                       CLI 一次调用逐行翻，行数对齐则出参带 texts 数组，否则 texts 为 null
*/
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function envInt(name, fallback) {
  const value = Number(process.env[name] || fallback);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// VS Code Copilot 扩展会往终端注入 NODE_OPTIONS --require=<扩展目录>/node-language-shim.cjs。
// 扩展升级后旧 shim 路径会失效，spawn 出来的 CLI 直接崩在 preload 上（Cannot find module）。
// 这个 shim 只给扩展宿主做安全删除钩子，独立 CLI 用不到，启动子进程前把它剔除。
function childEnv() {
  const env = { ...process.env };
  const raw = env.NODE_OPTIONS;
  if (!raw) return env;
  const tokens = raw.match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s]+/g) || [];
  const unquote = (s) => s.replace(/^["']|["']$/g, '');
  const kept = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const hit = /^--(?:require|import)=(.*)$/.exec(token);
    let arg = hit ? unquote(hit[1]) : null;
    if (!hit && (token === '--require' || token === '--import') && i + 1 < tokens.length) {
      arg = unquote(tokens[++i]);
    }
    if (arg && /node-language-shim\.cjs|coding-copilot/i.test(arg)) continue;
    kept.push(token);
  }
  const clean = kept.join(' ').trim();
  if (clean) env.NODE_OPTIONS = clean;
  else delete env.NODE_OPTIONS;
  return env;
}

const PORT = envInt('ST_BRIDGE_PORT', 34578);
// 模型可用环境变量 ST_BRIDGE_MODEL 覆盖（可用值见 codebuddy --help 的 --model 说明）
const MODEL = process.env.ST_BRIDGE_MODEL || 'deepseek-v4.1-flash';
// 独立空目录作为 cwd：避免 codebuddy 加载当前项目的记忆 / AGENTS.md，白花积分
const WORKDIR = path.join(os.tmpdir(), 'st-codebuddy-bridge');
mkdirSync(WORKDIR, { recursive: true });

const LANGS = {
  'zh-CN': '简体中文',
  'zh-TW': '繁体中文',
  en: '英语',
  ja: '日语',
  ko: '韩语',
  fr: '法语',
  de: '德语',
  es: '西班牙语',
  ru: '俄语',
};

const TIMEOUT_MS = envInt('ST_BRIDGE_TIMEOUT_MS', 180000); // 包含排队与 CLI 的总 deadline
const BODY_TIMEOUT_MS = envInt('ST_BRIDGE_BODY_TIMEOUT_MS', 10000);
const QUEUE_TIMEOUT_MS = envInt('ST_BRIDGE_QUEUE_TIMEOUT_MS', 30000);
const MAX_CONCURRENT = 2;
const MAX_WAITING = 8;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_OUTPUT_CHARS = 2 * 1024 * 1024;
const MAX_SENTENCES = 24;
let running = 0;
const waiting = [];

function cancelError(signal) {
  return new Error(signal && signal.reason === 'TIMEOUT' ? '请求超时，已停止 CLI' : '请求已取消');
}

/** 有界队列：排队也有 deadline；客户端取消时，未启动任务直接出队。 */
function schedule(fn, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let started = false;
    const entry = { run: null };
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback(value);
    };
    const onAbort = () => {
      if (started) return; // 已启动任务由 runCli 的 signal 监听负责 kill
      const index = waiting.indexOf(entry);
      if (index >= 0) waiting.splice(index, 1);
      finish(reject, cancelError(signal));
    };
    const timer = setTimeout(() => {
      if (started) return;
      const index = waiting.indexOf(entry);
      if (index >= 0) waiting.splice(index, 1);
      finish(reject, new Error('桥接排队超时，已取消请求'));
    }, QUEUE_TIMEOUT_MS);

    entry.run = () => {
      if (settled) return;
      clearTimeout(timer);
      if (signal && signal.aborted) {
        onAbort();
        return;
      }
      started = true;
      running++;
      Promise.resolve().then(fn).then(
        (value) => finish(resolve, value),
        (err) => finish(reject, err),
      ).finally(() => {
        running--;
        const next = waiting.shift();
        if (next) next.run();
      });
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (signal && signal.aborted) {
      onAbort();
    } else if (running < MAX_CONCURRENT) {
      entry.run();
    } else if (waiting.length >= MAX_WAITING) {
      finish(reject, new Error('桥接队列已满，请稍后重试'));
    } else {
      waiting.push(entry);
    }
  });
}

function runCli(prompt, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(cancelError(signal));
      return;
    }
    // 防循环调用三件套：
    //   --tools ""           禁用全部内置工具 → CLI 只做纯文本生成，不可能执行命令
    //                        反过来调用桥接/扩展/自身（之前 num_turns 里出现的工具轮次随之消失）
    //   --setting-sources user 只加载用户级设置；配合独立 cwd 不读任何项目记忆/AGENTS.md
    //   外层总超时 kill + 客户端断连 kill，进程失控也不会挂死扩展
    const child = spawn('codebuddy', [
      '-p', prompt,
      '--output-format', 'json',
      '--tools', '',
      '--setting-sources', 'user',
      '--model', MODEL,
    ], {
      cwd: WORKDIR,
      env: childEnv(),
    });
    let out = '';
    let err = '';
    let done = false;
    const finish = (callback, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      callback(value);
    };
    const stop = (error) => {
      child.kill('SIGKILL');
      finish(reject, error);
    };
    const onAbort = () => stop(cancelError(signal));
    const timer = setTimeout(() => {
      stop(new Error('codebuddy CLI 超时（' + Math.round(TIMEOUT_MS / 1000) + 's），已终止进程'));
    }, TIMEOUT_MS);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (d) => {
      out += d;
      if (out.length > MAX_OUTPUT_CHARS) stop(new Error('CLI 输出过大，已终止进程'));
    });
    child.stderr.on('data', (d) => { err += d.slice(0, MAX_OUTPUT_CHARS - err.length); });
    child.on('error', (e) => {
      finish(reject, new Error('无法启动 codebuddy CLI：' + e.message));
    });
    child.on('close', (code) => {
      if (done) return;
      if (code !== 0 && !out.trim()) {
        finish(reject, new Error('codebuddy CLI 退出码 ' + code + (err ? '：' + err.trim().slice(0, 300) : '')));
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(out);
      } catch {
        // CLI 遇到登录失效/限流时可能以退出码 0 结束、stdout 为空，真正原因在 stderr
        const detail = (out.trim() || err.trim()).slice(0, 300);
        finish(reject, new Error('CLI 输出不是 JSON' + (detail ? '：' + detail : '（stdout 与 stderr 均为空）')));
        return;
      }
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const result = list.find((x) => x && x.type === 'result');
      if (!result) {
        finish(reject, new Error('CLI 输出里没有 result 条目'));
        return;
      }
      if (result.is_error) {
        finish(reject, new Error(String(result.result || 'codebuddy CLI 执行失败')));
        return;
      }
      const text = String(result.result || '').trim();
      if (!text) {
        finish(reject, new Error('CLI 返回了空译文'));
        return;
      }
      finish(resolve, text);
    });
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    let done = false;
    const cleanup = () => {
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
    };
    const finish = (callback, value) => {
      if (done) return;
      done = true;
      cleanup();
      callback(value);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        finish(reject, new Error('请求体超过 256KB 上限'));
        req.resume();
        return;
      }
      data += chunk;
    };
    const onEnd = () => {
      try { finish(resolve, data ? JSON.parse(data) : {}); } catch (e) { finish(reject, e); }
    };
    const onError = (err) => finish(reject, err);
    const onAborted = () => finish(reject, new Error('客户端已断开'));
    const timer = setTimeout(() => finish(reject, new Error('读取请求体超时')), BODY_TIMEOUT_MS);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function respond(res, status, payload) {
  if (res.destroyed || res.writableEnded) return;
  res.statusCode = status;
  res.end(JSON.stringify(payload));
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (req.method === 'GET' && req.url === '/health') {
    respond(res, 200, { ok: true, workdir: WORKDIR });
    return;
  }
  if (req.method === 'POST' && req.url === '/translate') {
    const t0 = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('TIMEOUT'), TIMEOUT_MS);
    const onClose = () => {
      if (!res.writableEnded) controller.abort('ABORTED');
    };
    res.once('close', onClose);
    try {
      const body = await readBody(req);
      const n = Array.isArray(body.sentences) ? body.sentences.length : 1;
      console.log('[codebuddy-bridge] /translate '
        + new Date().toISOString().slice(11, 19)
        + ' sentences=' + n
        + ' lang=' + (body.targetLang || ''));
      const lang = LANGS[body.targetLang] || body.targetLang || '简体中文';

      // 逐句批量：N 行一次调用，要求输出同样 N 行；行数不齐就只回整段 text，texts 置 null
      if (Array.isArray(body.sentences) && body.sentences.length > 0) {
        if (body.sentences.length > MAX_SENTENCES) throw new Error('单次最多翻译 24 句');
        const sentences = body.sentences.map((s) => String(s).replace(/\s*\n\s*/g, ' ').trim()).filter(Boolean);
        if (sentences.length !== body.sentences.length) throw new Error('sentences 含空句');
        const prompt = '你是翻译引擎，只输出译文本身，不要任何解释或前后缀。'
          + '下面给你 ' + sentences.length + ' 行文本（用换行分隔），请逐行翻译成' + lang + '。'
          + '要求：输出同样 ' + sentences.length + ' 行，每行一条译文，保持原有顺序；'
          + '保留原句语气与标点风格；不要编号，不要合并行，不要输出空行，除译文外不要输出任何内容。'
          + '文本：\n' + sentences.join('\n');
        const out = await schedule(() => runCli(prompt, controller.signal), controller.signal);
        const texts = out.split('\n').map((l) => l.trim().replace(/^\d+[.、:：]\s*/, ''))
          .filter((l) => l.length > 0);
        const aligned = texts.length === sentences.length;
        respond(res, 200, { ok: true, text: out, texts: aligned ? texts : null });
        return;
      }

      const text = String(body.text || '').trim();
      if (!text) throw new Error('没有可翻译的文本');
      // kind='word' 走词典三行格式（与面板逐行高亮对应）；句子保留换行/段落，只出译文
      const prompt = body.kind === 'word'
        ? '你是专业词典与翻译引擎。请处理下面这个词或短语，翻译为' + lang + '。\n'
          + '严格按以下格式输出，不要任何多余说明、不要 Markdown 标题：\n'
          + '第1行：最贴切的译文\n'
          + '第2行：词性 + 简明释义；有多个常见义项时用 ① ② ③ 并列\n'
          + '第3行：一个例句 + 对照译文，格式「例句 | 对照」\n\n原文：' + text
        : '你是翻译引擎，只输出译文本身，不要任何解释或前后缀。'
          + '把以下文本翻译成' + lang + '，完整保留原文的换行与段落结构：\n' + text;
      const out = await schedule(() => runCli(prompt, controller.signal), controller.signal);
      respond(res, 200, { ok: true, text: out });
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      const status = /超时/.test(message) ? 504 : (/队列已满/.test(message) ? 503 : 500);
      console.log('[codebuddy-bridge] /translate FAILED(' + status + ') '
        + ((Date.now() - t0) / 1000).toFixed(1) + 's: ' + message);
      respond(res, status, { ok: false, error: message });
    } finally {
      clearTimeout(timer);
      res.removeListener('close', onClose);
    }
    return;
  }
  respond(res, 404, { ok: false, error: 'not found' });
});

server.requestTimeout = BODY_TIMEOUT_MS + 5000;
server.headersTimeout = BODY_TIMEOUT_MS;
server.keepAliveTimeout = 5000;
server.listen(PORT, '127.0.0.1', () => {
  console.log('[codebuddy-bridge] listening on http://127.0.0.1:' + PORT
    + '  (model=' + MODEL + ', cwd=' + WORKDIR + ', max_concurrent=' + MAX_CONCURRENT
    + ', max_waiting=' + MAX_WAITING + ', timeout=' + TIMEOUT_MS + 'ms)');
});
