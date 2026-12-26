/* 划词译 · macOS 原生选区桥接（Native Messaging host）
 *
 * 用途：Chrome 原生 PDF 预览（PDFium）不向 content script 暴露 DOM 选区，
 *       但 macOS Accessibility API 能从 Chrome 的 AX 树里读到 PDF 选区文字与屏幕矩形。
 *       本程序由扩展在点击 PDF 常驻「译」浮标时通过 chrome.runtime.sendNativeMessage 拉起，
 *       只读一次当前选区，不常驻、不轮询、不读剪贴板。
 *
 * 编译：swiftc -O tools/selecttrans-selection-host.swift -o ~/Library/Application\\ Support/SelectTrans/selecttrans-selection-host
 * 安装：bash tools/install-macos-selection-host.sh [解压后的扩展目录]
 *
 * 协议（Chrome Native Messaging 标准）：4 字节小端长度 + UTF-8 JSON
 *   请求：{"action":"getSelection"}
 *   响应：{"ok":true,"text":"...","rect":{"x":..,"y":..,"width":..,"height":..}}
 *         {"ok":false,"error":"AX_NOT_TRUSTED|CHROME_NOT_FRONTMOST|NO_SELECTION|AX_UNAVAILABLE|..."}
 */
import AppKit
import ApplicationServices
import Foundation

struct SelectionResult {
  let text: String
  let rect: CGRect
}

func axAttr(_ el: AXUIElement, _ name: String) -> AnyObject? {
  var value: AnyObject?
  let err = AXUIElementCopyAttributeValue(el, name as CFString, &value)
  return err == .success ? value : nil
}

func axParam(_ el: AXUIElement, _ name: String, _ param: AnyObject) -> AnyObject? {
  var value: AnyObject?
  let err = AXUIElementCopyParameterizedAttributeValue(el, name as CFString, param, &value)
  return err == .success ? value : nil
}

func axPoint(_ value: AnyObject?) -> CGPoint? {
  guard let v = value else { return nil }
  var p = CGPoint.zero
  guard AXValueGetValue(v as! AXValue, .cgPoint, &p) else { return nil }
  return p
}

func axSize(_ value: AnyObject?) -> CGSize? {
  guard let v = value else { return nil }
  var s = CGSize.zero
  guard AXValueGetValue(v as! AXValue, .cgSize, &s) else { return nil }
  return s
}

func axRectValue(_ value: AnyObject?) -> CGRect? {
  guard let v = value else { return nil }
  var r = CGRect.zero
  guard AXValueGetValue(v as! AXValue, .cgRect, &r) else { return nil }
  return r
}

func chromePid() -> Int32? {
  guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
  let id = app.bundleIdentifier ?? ""
  let name = app.localizedName ?? ""
  let exe = app.executableURL?.lastPathComponent ?? ""
  let allowedIds = [
    "com.google.Chrome",
    "com.google.Chrome.canary",
    "com.google.Chrome.beta",
    "com.google.Chrome.forTesting",
    "org.chromium.Chromium",
  ]
  let isChrome = allowedIds.contains(id)
    || name.contains("Chrome") || name.contains("Chromium")
    || exe.contains("Chrome") || exe.contains("Chromium")
  return isChrome ? app.processIdentifier : nil
}

/* 从 Chrome 的 AX 树里找当前选中文本与其视口矩形。
   Chromium 正文/PDF 选区走 TextMarker 体系；AXSelectedTextRange / AXBoundsForRange 在 Chrome 上
   返回退化矩形 (0,900 0×0)，因此不要用它们。
   AXWebArea 的 AXPosition 即页面视口在屏幕上的原点，用它把选区矩形换算成视口坐标。 */
func readSelection(_ app: AXUIElement) -> (result: SelectionResult?, sawWebArea: Bool) {
  var webOrigin: CGPoint? = nil
  var best: SelectionResult? = nil
  var visited = 0
  var sawWebArea = false

  func walk(_ el: AXUIElement, _ depth: Int) {
    if depth > 30 || visited > 6000 || best != nil { return }
    visited += 1
    let role = axAttr(el, kAXRoleAttribute) as? String ?? ""
    if role == "AXWebArea" {
      sawWebArea = true
      if webOrigin == nil { webOrigin = axPoint(axAttr(el, kAXPositionAttribute)) }
    }

    let marker = axAttr(el, "AXSelectedTextMarkerRange")
    let plain = axAttr(el, kAXSelectedTextAttribute) as? String ?? ""
    if marker != nil || !plain.isEmpty {
      let markerText = marker.flatMap { axParam(el, "AXStringForTextMarkerRange", $0 as AnyObject) as? String } ?? ""
      let text = (markerText.isEmpty ? plain : markerText).trimmingCharacters(in: .whitespacesAndNewlines)
      if !text.isEmpty {
        var rect = marker.flatMap { axRectValue(axParam(el, "AXBoundsForTextMarkerRange", $0 as AnyObject)) }
        if rect == nil || rect!.width <= 0 || rect!.height <= 0 {
          if let p = axPoint(axAttr(el, kAXPositionAttribute)), let s = axSize(axAttr(el, kAXSizeAttribute)) {
            rect = CGRect(origin: p, size: s)
          }
        }
        if let r = rect, r.width > 0, r.height > 0 {
          let origin = webOrigin ?? CGPoint(x: r.origin.x, y: r.origin.y)
          let viewport = CGRect(x: r.origin.x - origin.x, y: r.origin.y - origin.y, width: r.width, height: r.height)
          best = SelectionResult(text: text, rect: viewport)
          return
        }
      }
    }

    guard let children = axAttr(el, kAXChildrenAttribute) as? [AXUIElement] else { return }
    for child in children {
      walk(child, depth + 1)
      if best != nil { return }
    }
  }

  guard let win = axAttr(app, kAXFocusedWindowAttribute) else { return (nil, false) }
  walk(win as! AXUIElement, 0)
  return (best, sawWebArea)
}

func lookupSelection() -> [String: Any] {
  guard AXIsProcessTrusted() else {
    return ["ok": false, "error": "AX_NOT_TRUSTED"]
  }
  guard let pid = chromePid() else {
    return ["ok": false, "error": "CHROME_NOT_FRONTMOST"]
  }
  let app = AXUIElementCreateApplication(pid)
  // Chrome 在检测到持续的 AX 查询后会异步构建渲染器无障碍树；
  // 首次设置 AXManualAccessibility / AXEnhancedUserInterface 也会触发该检测（Chrome 会返回不支持，忽略即可）。
  _ = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, true as CFTypeRef)
  _ = AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, true as CFTypeRef)

  var sawWebArea = false
  for _ in 0..<12 {
    let (result, web) = readSelection(app)
    sawWebArea = sawWebArea || web
    if let r = result {
      return [
        "ok": true,
        "text": r.text,
        "rect": [
          "x": r.rect.origin.x,
          "y": r.rect.origin.y,
          "width": r.rect.width,
          "height": r.rect.height,
        ],
      ]
    }
    Thread.sleep(forTimeInterval: 0.25)
  }
  return ["ok": false, "error": sawWebArea ? "NO_SELECTION" : "AX_UNAVAILABLE"]
}

func sendJSON(_ obj: [String: Any]) {
  var data: Data
  do {
    data = try JSONSerialization.data(withJSONObject: obj, options: [])
  } catch {
    data = Data("{\"ok\":false,\"error\":\"JSON_ENCODE_FAILED\"}".utf8)
  }
  var len = UInt32(data.count).littleEndian
  let header = Data(bytes: &len, count: 4)
  FileHandle.standardOutput.write(header)
  FileHandle.standardOutput.write(data)
}

/* Native Messaging 标准循环：逐条读取 4 字节长度 + JSON */
while true {
  let header = FileHandle.standardInput.readData(ofLength: 4)
  if header.count < 4 { break }
  let len = header.withUnsafeBytes { $0.load(as: UInt32.self).littleEndian }
  if len == 0 || len > 1_048_576 {
    sendJSON(["ok": false, "error": "INVALID_MESSAGE"])
    continue
  }
  let body = FileHandle.standardInput.readData(ofLength: Int(len))
  if body.count < Int(len) { break }
  let req = (try? JSONSerialization.jsonObject(with: body, options: [])) as? [String: Any]
  if req?["action"] as? String != "getSelection" {
    sendJSON(["ok": false, "error": "UNKNOWN_ACTION"])
    continue
  }
  sendJSON(lookupSelection())
}
