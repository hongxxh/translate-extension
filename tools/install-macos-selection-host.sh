#!/usr/bin/env bash
# 安装「划词译」macOS 原生选区桥接（Native Messaging host）
# 用法：bash tools/install-macos-selection-host.sh [扩展目录 ...]
#   默认取项目 dist/；可传多个已加载的扩展目录（如 dist 与解压后的固定目录），
#   脚本会按 Chrome 路径→ID 算法把它们的 origin 全部写进 allowed_origins。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_SUPPORT="$HOME/Library/Application Support/SelectTrans"
BIN="$APP_SUPPORT/selecttrans-selection-host"
HOST_NAME="com.selecttrans.selection_host"
SRC="$ROOT/tools/selecttrans-selection-host.swift"

mkdir -p "$APP_SUPPORT"
echo "[1/3] 编译原生桥接：$SRC -> $BIN"
swiftc -O "$SRC" -o "$BIN"

DIRS=("$@")
if [ "${#DIRS[@]}" -eq 0 ]; then DIRS=("$ROOT/dist"); fi

ORIGINS=$(python3 - "${DIRS[@]}" <<'PY'
import hashlib, os, sys
origins = []
for p in sys.argv[1:]:
    real = os.path.realpath(os.path.abspath(p))
    h = hashlib.sha256(real.encode('utf-8')).digest()[:16]
    eid = ''.join(chr(ord('a') + (b >> 4)) + chr(ord('a') + (b & 15)) for b in h)
    origins.append('chrome-extension://' + eid + '/')
    print('  extension id:', eid, '<-', real, file=sys.stderr)
print('\n'.join(origins))
PY
)

echo "[2/3] 写入 Native Messaging host 清单"
TARGETS=("$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts")
for extra in \
  "$HOME/Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts" \
  "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"; do
  if [ -d "$(dirname "$(dirname "$extra")")" ]; then TARGETS+=("$extra"); fi
done
for dir in "${TARGETS[@]}"; do
  mkdir -p "$dir"
  python3 - "$dir/$HOST_NAME.json" "$BIN" "$HOST_NAME" "$ORIGINS" <<'PY'
import json, sys
path, binary, name, origins = sys.argv[1:5]
data = {
    "name": name,
    "description": "划词译 · macOS 原生 PDF 选区读取",
    "path": binary,
    "type": "stdio",
    "allowed_origins": origins.splitlines(),
}
with open(path, 'w', encoding='utf-8') as f:
    json.dump(data, f, ensure_ascii=False, indent=2)
    f.write('\n')
print('  wrote:', path)
PY
done

echo "[3/3] 完成。请在 macOS「系统设置 → 隐私与安全性 → 辅助功能」里勾选："
echo "      $BIN"
echo "然后回到 chrome://extensions 点「划词译」的「重新加载」。"
echo "若辅助功能未授权，PDF 常驻「译」浮标会提示改用右键菜单翻译。"
