#!/usr/bin/env node
/* WorkBuddy 桥接进程管理：不依赖固定 PID。
   pidfile 优先，回退到 pgrep / 端口探测，所以桥接被谁重启过、PID 怎么变都能找到。

     node tools/bridge-ctl.mjs              # 默认确保桥接在运行（没起就拉起）
     node tools/bridge-ctl.mjs install      # 注册 macOS LaunchAgent：登录自启 + 崩溃自动拉起
     node tools/bridge-ctl.mjs uninstall    # 取消自启并停止
     node tools/bridge-ctl.mjs status       # 看状态
     node tools/bridge-ctl.mjs restart      # 停掉再起
     node tools/bridge-ctl.mjs stop
*/
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.ST_BRIDGE_PORT || 34578);
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BRIDGE = path.join(ROOT, 'tools', 'codebuddy-bridge.mjs');
const PID_FILE = path.join(os.tmpdir(), `st-codebuddy-bridge-${PORT}.pid`);
const LOG_FILE = path.join(os.tmpdir(), `st-codebuddy-bridge-${PORT}.log`);
const LAUNCH_LABEL = `com.selecttrans.codebuddy-bridge${PORT === 34578 ? '' : '-' + PORT}`;
const AGENT_DIR = path.join(os.homedir(), 'Library', 'LaunchAgents');
const AGENT_PLIST = path.join(AGENT_DIR, LAUNCH_LABEL + '.plist');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function cmdlineHas(pid, needle) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).includes(needle);
  } catch { return false; }
}

function fromPidfile() {
  try {
    const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    if (pid > 0 && isAlive(pid) && cmdlineHas(pid, 'codebuddy-bridge.mjs')) return [pid];
  } catch { /* 没有或已过期 */ }
  return [];
}

function fromPgrep() {
  try {
    const out = execFileSync('pgrep', ['-f', 'codebuddy-bridge.mjs'], { encoding: 'utf8' });
    return out.trim().split('\n').filter(Boolean).map(Number)
      .filter((pid) => pid !== process.pid && cmdlineHas(pid, 'codebuddy-bridge.mjs'));
  } catch { return []; }
}

function fromPort() {
  try {
    const out = execFileSync('lsof', ['-ti', `tcp:${PORT}`], { encoding: 'utf8' });
    return out.trim().split('\n').filter(Boolean).map(Number).filter(isAlive);
  } catch { return []; }
}

/** 动态发现，不缓存、不写死 PID。 */
function findPids() {
  for (const found of [fromPidfile(), fromPgrep(), fromPort()]) {
    if (found.length) return [...new Set(found)];
  }
  return [];
}

function health() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PORT}/health`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.setTimeout(500, () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

/** 启动桥接时彻底去掉 NODE_OPTIONS：扩展升级后残留的 shim 连桥接自身都能卡死。 */
function cleanEnv() {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  return env;
}

function xml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function launchctl(...args) {
  try {
    execFileSync('launchctl', args, { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

function agentPlist() {
  // 交互式 login zsh 才能加载 ~/.zshrc 里的 CODEBUDDY_API_KEY 等凭据
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(LAUNCH_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>-l</string>
    <string>-i</string>
    <string>-c</string>
    <string>exec "$0" "$1"</string>
    <string>${xml(process.execPath)}</string>
    <string>${xml(BRIDGE)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ST_BRIDGE_PORT</key><string>${PORT}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(LOG_FILE)}</string>
  <key>StandardErrorPath</key><string>${xml(LOG_FILE)}</string>
</dict></plist>
`;
}

async function waitHealth(label) {
  for (let i = 0; i < 50; i++) {
    if (await health()) {
      console.log(`${label} port=${PORT} log=${LOG_FILE}`);
      return true;
    }
    await sleep(100);
  }
  return false;
}

async function start() {
  if (await health()) {
    console.log(`桥接已在运行 pid=${findPids().join(',')}`);
    return;
  }
  if (process.platform === 'darwin' && fs.existsSync(AGENT_PLIST)) {
    const uid = String(process.getuid());
    if (launchctl('kickstart', '-k', `gui/${uid}/${LAUNCH_LABEL}`)
      && await waitHealth('桥接已通过 LaunchAgent 启动')) return;
  }
  const log = fs.openSync(LOG_FILE, 'a');
  // 用交互式 login zsh 拉起，确保 ~/.zshrc 里的 CODEBUDDY_API_KEY 等凭据被继承；
  // 直接 spawn node 不会加载 .zshrc，CLI 会报 Authentication required
  const child = spawn('/bin/zsh', ['-l', '-i', '-c', 'exec "$0" "$1"', process.execPath, BRIDGE], {
    cwd: ROOT,
    env: cleanEnv(),
    detached: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  fs.closeSync(log);
  fs.writeFileSync(PID_FILE, String(child.pid));
  if (!await waitHealth(`桥接已启动 pid=${child.pid}`)) {
    console.error(`桥接启动失败，请查看日志：${LOG_FILE}`);
    process.exitCode = 1;
  }
}

async function stop(quiet = false) {
  if (process.platform === 'darwin' && fs.existsSync(AGENT_PLIST)) {
    launchctl('bootout', `gui/${process.getuid()}`, AGENT_PLIST);
  }
  const pids = findPids();
  if (!pids.length) {
    if (!quiet) console.log('桥接未运行');
    return;
  }
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ }
  }
  for (let i = 0; i < 30; i++) {
    if (!pids.some(isAlive)) break;
    await sleep(100);
  }
  for (const pid of pids) {
    if (isAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ } }
  }
  try { fs.unlinkSync(PID_FILE); } catch { /* 本来就没有 */ }
  if (!quiet) console.log(`桥接已停止 pid=${pids.join(',')}`);
}

async function install() {
  if (process.platform !== 'darwin') {
    console.error('LaunchAgent 登录自启仅支持 macOS');
    process.exitCode = 1;
    return;
  }
  const uid = String(process.getuid());
  launchctl('bootout', `gui/${uid}`, AGENT_PLIST);
  await stop(true);
  fs.mkdirSync(AGENT_DIR, { recursive: true });
  fs.writeFileSync(AGENT_PLIST, agentPlist(), { mode: 0o644 });
  if (!launchctl('bootstrap', `gui/${uid}`, AGENT_PLIST)) {
    console.error(`launchctl bootstrap 失败，请手动执行：launchctl bootstrap gui/${uid} ${AGENT_PLIST}`);
    process.exitCode = 1;
    return;
  }
  if (!await waitHealth('桥接已设为登录自启并启动')) {
    console.error(`LaunchAgent 已注册但尚未就绪，请查看日志：${LOG_FILE}`);
    process.exitCode = 1;
  }
}

async function uninstall() {
  if (process.platform !== 'darwin') {
    console.error('LaunchAgent 登录自启仅支持 macOS');
    process.exitCode = 1;
    return;
  }
  launchctl('bootout', `gui/${process.getuid()}`, AGENT_PLIST);
  await stop(true);
  try { fs.unlinkSync(AGENT_PLIST); } catch { /* 本来就没有 */ }
  console.log('已取消桥接自启并停止服务');
}

async function status() {
  const ok = await health();
  const pids = findPids();
  const auto = process.platform !== 'darwin' ? '登录自启仅支持 macOS'
    : !fs.existsSync(AGENT_PLIST) ? '登录自启未安装'
      : launchctl('print', `gui/${process.getuid()}/${LAUNCH_LABEL}`) ? '登录自启已加载' : '登录自启已安装但未加载';
  console.log(`桥接 ${ok ? '运行中' : '未运行'} pid=${pids.join(',') || '-'} port=${PORT} ${auto} log=${LOG_FILE}`);
}

const command = process.argv[2] || 'start';
if (command === 'start') await start();
else if (command === 'stop') await stop();
else if (command === 'restart') { await stop(); await start(); }
else if (command === 'status') await status();
else if (command === 'install') await install();
else if (command === 'uninstall') await uninstall();
else {
  console.error('用法: node tools/bridge-ctl.mjs {start|stop|restart|status|install|uninstall}');
  process.exitCode = 1;
}
