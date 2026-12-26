/**
 * A WKWebView standing in for the phone app around the MCP card shell, for
 * phone-shell-webkit.test.ts. It answers the shell as react-native-webview does
 * on iOS: `evaluateJavaScript` dispatching a `message` event, which WebKit
 * counts as a user gesture. It refuses every chat message, then taps once.
 *
 * Usage: phone-shell-webkit <shell.html>. Prints what reached the app, as JSON.
 */
import AppKit
import WebKit

final class Host: NSObject, WKScriptMessageHandler {
  var got: [[String: Any]] = []
  weak var web: WKWebView?

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let raw = message.body as? String,
      let data = raw.data(using: .utf8),
      var body = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return }
    body["fromShell"] = message.frameInfo.isMainFrame
    got.append(body)
    guard body["kind"] as? String == "chat", let id = body["id"] else { return }
    // What RNCWebViewImpl.postMessage runs.
    let reply: [String: Any] = ["kind": "rpc", "id": id, "error": "Message sending denied"]
    let event: [String: Any] = ["data": String(data: try! JSONSerialization.data(withJSONObject: reply), encoding: .utf8)!]
    let json = String(data: try! JSONSerialization.data(withJSONObject: event), encoding: .utf8)!
    web?.evaluateJavaScript("window.dispatchEvent(new MessageEvent('message', \(json)));", completionHandler: nil)
  }
}

let page = try! String(contentsOfFile: CommandLine.arguments[1], encoding: .utf8)
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let host = Host()
let configuration = WKWebViewConfiguration()
configuration.userContentController.add(host, name: "app")
configuration.userContentController.addUserScript(
  WKUserScript(
    source: "window.ReactNativeWebView={postMessage:function(s){webkit.messageHandlers.app.postMessage(s)}}",
    injectionTime: .atDocumentStart, forMainFrameOnly: true))
let web = WKWebView(frame: NSRect(x: 0, y: 0, width: 400, height: 300), configuration: configuration)
host.web = web
let window = NSWindow(
  contentRect: NSRect(x: -2000, y: -2000, width: 400, height: 300), styleMask: [.borderless], backing: .buffered,
  defer: false)
window.contentView = web
window.orderFrontRegardless()
web.loadHTMLString(page, baseURL: URL(string: "https://localhost/"))

func pump(_ seconds: Double) { RunLoop.main.run(until: Date(timeIntervalSinceNow: seconds)) }
func wait(for count: Int) {
  for _ in 0..<100 where host.got.count < count { pump(0.1) }
}

func tap() {
  let point = NSPoint(x: 200, y: 150)
  for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
    let event = NSEvent.mouseEvent(
      with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
      windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
    if type == .leftMouseDown { web.hitTest(point)?.mouseDown(with: event) } else { web.hitTest(point)?.mouseUp(with: event) }
    pump(0.2)
  }
}

wait(for: 1)
pump(3)  // everything the card does on its own, replies included
var before = host.got.count
tap()
wait(for: before + 1)
pump(2)
let output: [String: Any] = ["beforeTap": before, "got": host.got]
print(String(data: try! JSONSerialization.data(withJSONObject: output), encoding: .utf8)!)
exit(0)
