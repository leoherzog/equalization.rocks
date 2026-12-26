// One off-screen WebKit page for tools/run-engine-tests.mjs (ARCHITECTURE.md §12). It has no Dock icon, never takes the
// focus, makes no sound and has a data store of its own, so nothing of the user's Safari is read or written.
//
//   engine-host URL WIDTH HEIGHT   loads URL and keeps the page until stdin closes
//   engine-host --forget           deletes the data store
//
// stdout: "PAGE <pid>" for the page's process, "KILLED <reason>" when that process ended, "FAILED <reason>" when URL did not load.
// Exit status 3: this macOS has no longer one of the private WebKit calls that a page in no visible window needs.
import Cocoa
import WebKit

let storeId = UUID(uuidString: "5E551077-0000-4000-8000-0000000000AA")!

func say(_ line: String) {
  FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
}

/// A private setter of WKWebView with one integer or BOOL (0 or 1).
func set(_ view: WKWebView, _ name: String, _ value: Int) {
  let selector = NSSelectorFromString(name)
  guard view.responds(to: selector) else {
    say("FAILED WKWebView has no \(name)")
    exit(3)
  }
  typealias Setter = @convention(c) (AnyObject, Selector, Int) -> Void
  unsafeBitCast(view.method(for: selector), to: Setter.self)(view, selector, value)
}

final class Host: NSObject, NSApplicationDelegate, WKNavigationDelegate {
  let url: URL, size: NSSize
  var window: NSWindow!, view: WKWebView!

  init(url: URL, size: NSSize) {
    self.url = url
    self.size = size
  }

  func applicationDidFinishLaunching(_ note: Notification) {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = WKWebsiteDataStore(forIdentifier: storeId)
    config.applicationNameForUserAgent = "Version/27.3 Safari/605.1.15"
    config.mediaTypesRequiringUserActionForPlayback = []
    config.preferences.inactiveSchedulingPolicy = .none
    view = WKWebView(frame: NSRect(origin: .zero, size: size), configuration: config)
    view.navigationDelegate = self
    // Without this WebKit treats the page as hidden and slows its timers and its sound down.
    set(view, "_setWindowOcclusionDetectionEnabled:", 0)
    set(view, "_setPageMuted:", 1)
    window = NSWindow(contentRect: NSRect(origin: NSPoint(x: -6000, y: -6000), size: size), styleMask: [.borderless], backing: .buffered, defer: false)
    window.contentView = view
    window.alphaValue = 0
    window.ignoresMouseEvents = true
    window.orderBack(nil)
    view.load(URLRequest(url: url))
    FileHandle.standardInput.readabilityHandler = { if $0.availableData.isEmpty { exit(0) } }
  }

  func webView(_ view: WKWebView, didCommit navigation: WKNavigation!) {
    say("PAGE \(view.value(forKey: "_webProcessIdentifier") ?? 0)")
  }

  func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    say("FAILED \(error.localizedDescription)")
  }

  // The private form of webViewWebContentProcessDidTerminate, which gives the reason (_WKProcessTerminationReason).
  @objc(_webView:webContentProcessDidTerminateWithReason:)
  func ended(_ view: WKWebView, reason: Int) {
    let reasons = ["over its memory limit", "over its processor limit", "ended by request", "crashed"]
    say("KILLED \(reasons.indices.contains(reason) ? reasons[reason] : "reason \(reason)")")
  }
}

let args = CommandLine.arguments
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
if args.count == 2, args[1] == "--forget" {
  _ = WKWebViewConfiguration()  // remove() crashes in a process that has not used WebKit yet
  WKWebsiteDataStore.remove(forIdentifier: storeId) { error in
    if let error { say("FAILED \(error.localizedDescription)") }
    exit(error == nil ? 0 : 1)
  }
  app.run()
}
guard args.count == 4, let url = URL(string: args[1]), let width = Double(args[2]), let height = Double(args[3]) else {
  say("usage: engine-host URL WIDTH HEIGHT | engine-host --forget")
  exit(2)
}
let host = Host(url: url, size: NSSize(width: width, height: height))
app.delegate = host
app.run()
