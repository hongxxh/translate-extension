#!/usr/bin/env node
/* WorkBuddy 桥接进程管理：不依赖固定 PID。
   pidfile 优先，回退到 pgrep / 端口探测，所以桥接被谁重启过、PID 怎么变都能找到。

     node tools/bridge-ctl.mjs status     # 看状态
     node tools/bridge-ctl.mjs restart    # 停掉再起（最常用）
     node tools/bridge-ctl.mjs stop
     node tools/bridge-ctl.mjs start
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

async function start() {
  if (await health()) {
    console.log(`桥接已在运行 pid=${findPids().join(',')}`);
    return;
  }
  const log = fs.openSync(LOG_FILE, 'a');
  const child = spawn(process.execPath, [BRIDGE], {
    cwd: ROOT,
    env: cleanEnv(),
    detached: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  fs.closeSync(log);
  fs.writeFileSync(PID_FILE, String(child.pid));
  for (let i = 0; i < 50; i++) {
    if (await health()) {
      console.log(`桥接已启动 pid=${child.pid} port=${PORT} log=${LOG_FILE}`);
      return;
    }
    await sleep(100);
  }
  console.error(`桥接启动失败，请查看日志：${LOG_FILE}`);
  process.exitCode = 1;
}

async function stop() {
  const pids = findPids();
  if (!pids.length) {
    console.log('桥接未运行');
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
  console.log(`桥接已停止 pid=${pids.join(',')}`);
}

async function status() {
  const ok = await health();
  const pids = findPids();
  console.log(`桥接 ${ok ? '运行中' : '未运行'} pid=${pids.join(',') || '-'} port=${PORT} log=${LOG_FILE}`);
}

const command = process.argv[2] || 'status';
if (command === 'start') await start();
else if (command === 'stop') await stop();
else if (command === 'restart') { await stop(); await start(); }
else if (command === 'status') await status();
else {
  console.error('用法: node tools/bridge-ctl.mjs {start|stop|restart|status}');
  process.exitCode = 1;
}
