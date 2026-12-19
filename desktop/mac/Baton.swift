import AppKit
import Foundation
import WebKit

private let loaderScheme = "baton-app"
private let loaderHost = "local"
private let loaderURL = URL(string: "\(loaderScheme)://\(loaderHost)/opening.html")!
private let loopbackHosts: Set<String> = ["127.0.0.1", "localhost", "::1", "[::1]"]

private func isLoopbackURL(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
        return false
    }
    guard let host = url.host?.lowercased() else { return false }
    return loopbackHosts.contains(host)
}

private func parseSidebarArg(_ args: [String]) -> URL? {
    var index = 1
    while index < args.count {
        let arg = args[index]
        let candidate: String?
        if arg == "--sidebar", index + 1 < args.count {
            candidate = args[index + 1]
            index += 2
        } else if arg.hasPrefix("--sidebar=") {
            candidate = String(arg.dropFirst("--sidebar=".count))
            index += 1
        } else {
            index += 1
            continue
        }
        if let raw = candidate, let url = URL(string: raw), isLoopbackURL(url) {
            return url
        }
    }
    return nil
}

private func authority(of url: URL) -> String? {
    guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else {
        return nil
    }
    if let port = url.port {
        return "\(scheme)://\(host):\(port)"
    }
    return "\(scheme)://\(host)"
}

private func mimeType(for pathExtension: String) -> String {
    switch pathExtension.lowercased() {
    case "html", "htm": return "text/html; charset=utf-8"
    case "js", "mjs": return "text/javascript; charset=utf-8"
    case "css": return "text/css; charset=utf-8"
    case "json": return "application/json; charset=utf-8"
    case "png": return "image/png"
    case "jpg", "jpeg": return "image/jpeg"
    case "svg": return "image/svg+xml"
    case "ico": return "image/x-icon"
    case "woff": return "font/woff"
    case "woff2": return "font/woff2"
    case "wasm": return "application/wasm"
    case "txt": return "text/plain; charset=utf-8"
    default: return "application/octet-stream"
    }
}

private final class StaticSchemeHandler: NSObject, WKURLSchemeHandler {
    private let webDir: URL
    private var stoppedTasks = Set<ObjectIdentifier>()

    init(webDir: URL) {
        self.webDir = webDir.standardizedFileURL
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        let taskId = ObjectIdentifier(urlSchemeTask)
        stoppedTasks.remove(taskId)
        guard let requestURL = urlSchemeTask.request.url else {
            fail(urlSchemeTask, code: 400, message: "Missing URL")
            return
        }
        var relPath = requestURL.path
        if relPath.isEmpty || relPath == "/" {
            relPath = "/opening.html"
        }
        let trimmed = relPath.hasPrefix("/") ? String(relPath.dropFirst()) : relPath
        let target = webDir.appendingPathComponent(trimmed).standardizedFileURL
        let basePath = webDir.path.hasSuffix("/") ? webDir.path : webDir.path + "/"
        guard target.path.hasPrefix(basePath) || target.path == webDir.path else {
            fail(urlSchemeTask, code: 403, message: "Forbidden")
            return
        }
        guard let data = try? Data(contentsOf: target) else {
            fail(urlSchemeTask, code: 404, message: "Not found")
            return
        }
        guard !stoppedTasks.contains(taskId) else { return }
        let headers = [
            "Content-Type": mimeType(for: target.pathExtension),
            "Content-Length": String(data.count),
        ]
        guard let response = HTTPURLResponse(
            url: requestURL,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        ) else {
            fail(urlSchemeTask, code: 500, message: "Response error")
            return
        }
        urlSchemeTask.didReceive(response)
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        stoppedTasks.insert(ObjectIdentifier(urlSchemeTask))
    }

    private func fail(_ task: WKURLSchemeTask, code: Int, message: String) {
        let taskId = ObjectIdentifier(task)
        guard !stoppedTasks.contains(taskId) else { return }
        let body = Data(message.utf8)
        if let url = task.request.url,
           let response = HTTPURLResponse(
               url: url,
               statusCode: code,
               httpVersion: "HTTP/1.1",
               headerFields: ["Content-Type": "text/plain; charset=utf-8"]
           ) {
            task.didReceive(response)
            task.didReceive(body)
            task.didFinish()
        } else {
            let error = NSError(
                domain: NSURLErrorDomain,
                code: NSURLErrorResourceUnavailable,
                userInfo: [NSLocalizedDescriptionKey: message]
            )
            task.didFailWithError(error)
        }
    }
}

private enum BatonHostError: LocalizedError {
    case olderService
    case daemonFailed

    var errorDescription: String? {
        switch self {
        case .olderService:
            return "An older Baton service is running. Close it and reopen Baton."
        case .daemonFailed:
            return "Baton could not start its local service. See the logs in ~/.local/state/baton/logs."
        }
    }
}

private final class BatonAppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate {
    private let sidebarURL: URL?
    private let origin: URL
    private let rootURL: URL
    private let session: URLSession

    private var window: NSWindow!
    private var webView: WKWebView!
    private var statusLabel: NSTextField!
    private var pageReady = false
    private var daemonReady = false
    private var failure: String?

    init(sidebarURL: URL?) {
        self.sidebarURL = sidebarURL
        if let sidebar = sidebarURL, let auth = authority(of: sidebar), let base = URL(string: auth + "/") {
            self.origin = base
        } else {
            let port = Int(ProcessInfo.processInfo.environment["BATON_PORT"] ?? "") ?? 7777
            self.origin = URL(string: "http://127.0.0.1:\(port)/")!
        }
        if let resources = Bundle.main.resourceURL {
            self.rootURL = resources
        } else {
            self.rootURL = Bundle.main.bundleURL.deletingLastPathComponent()
        }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 2
        config.timeoutIntervalForResource = 2
        config.connectionProxyDictionary = [:]
        self.session = URLSession(configuration: config)
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMainMenu()
        buildWindow()
        open()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    private func installMainMenu() {
        let mainMenu = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit Baton", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        NSApp.mainMenu = mainMenu
    }

    private func buildWindow() {
        let styleMask: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
        let rect: NSRect
        if sidebarURL != nil, let visible = NSScreen.main?.visibleFrame {
            let width = min(420, visible.width)
            rect = NSRect(x: visible.maxX - width, y: visible.minY, width: width, height: visible.height)
        } else {
            rect = NSRect(x: 0, y: 0, width: 1280, height: 800)
        }

        window = NSWindow(contentRect: rect, styleMask: styleMask, backing: .buffered, defer: false)
        window.title = sidebarURL != nil ? "Baton Sidebar" : "Baton"
        window.minSize = sidebarURL != nil ? NSSize(width: 320, height: 400) : NSSize(width: 640, height: 480)
        window.backgroundColor = NSColor(calibratedRed: 23.0 / 255.0, green: 21.0 / 255.0, blue: 22.0 / 255.0, alpha: 1.0)
        if sidebarURL == nil {
            window.center()
        }

        let contentView = NSView(frame: rect)
        contentView.wantsLayer = true
        window.contentView = contentView

        statusLabel = NSTextField(labelWithString: "Opening Baton…")
        statusLabel.textColor = NSColor(calibratedRed: 245.0 / 255.0, green: 222.0 / 255.0, blue: 179.0 / 255.0, alpha: 1.0)
        statusLabel.alignment = .center
        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(statusLabel)
        NSLayoutConstraint.activate([
            statusLabel.centerXAnchor.constraint(equalTo: contentView.centerXAnchor),
            statusLabel.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
            statusLabel.widthAnchor.constraint(lessThanOrEqualTo: contentView.widthAnchor, constant: -48),
        ])

        let webDir = rootURL.appendingPathComponent("apps/web/dist", isDirectory: true)
        let webConfig = WKWebViewConfiguration()
        let contentController = WKUserContentController()
        contentController.add(self, name: "baton")
        // Shim window.chrome.webview solely on the baton-app:// opening page so opening.html works unchanged.
        let shimSource = """
        (function () {
          if (window.location.protocol !== '\(loaderScheme):') return;
          if (window.chrome && window.chrome.webview) return;
          var listeners = new Set();
          var bridge = {
            postMessage: function (msg) {
              var payload = typeof msg === 'string' ? msg : JSON.stringify(msg);
              window.webkit.messageHandlers.baton.postMessage(payload);
            },
            addEventListener: function (type, fn) {
              if (type === 'message' && typeof fn === 'function') listeners.add(fn);
            },
            removeEventListener: function (type, fn) {
              if (type === 'message') listeners.delete(fn);
            }
          };
          window.addEventListener('message', function (e) {
            listeners.forEach(function (fn) { fn(e); });
          });
          window.chrome = Object.assign(window.chrome || {}, { webview: bridge });
        })();
        """
        contentController.addUserScript(WKUserScript(source: shimSource, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        webConfig.userContentController = contentController
        webConfig.setURLSchemeHandler(StaticSchemeHandler(webDir: webDir), forURLScheme: loaderScheme)

        webView = WKWebView(frame: contentView.bounds, configuration: webConfig)
        webView.navigationDelegate = self
        webView.autoresizingMask = [.width, .height]
        webView.setValue(false, forKey: "drawsBackground")
        contentView.addSubview(webView)

        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func open() {
        if let sidebar = sidebarURL {
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self = self else { return }
                do {
                    try self.startDaemonIfNeeded()
                    DispatchQueue.main.async {
                        self.statusLabel.isHidden = true
                        self.webView.load(URLRequest(url: sidebar))
                    }
                } catch {
                    self.showFailure(error.localizedDescription)
                }
            }
            return
        }

        let openingFile = rootURL.appendingPathComponent("apps/web/dist/opening.html")
        let hasLoader = FileManager.default.fileExists(atPath: openingFile.path)
        if !hasLoader {
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self = self else { return }
                do {
                    try self.startDaemonIfNeeded()
                    let launchURL = URL(string: "?launch", relativeTo: self.origin)?.absoluteURL ?? self.origin
                    DispatchQueue.main.async {
                        self.statusLabel.isHidden = true
                        self.webView.load(URLRequest(url: launchURL))
                    }
                } catch {
                    self.showFailure(error.localizedDescription)
                }
            }
            return
        }

        statusLabel.isHidden = true
        webView.load(URLRequest(url: loaderURL))
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            do {
                try self.startDaemonIfNeeded()
                DispatchQueue.main.async {
                    self.daemonReady = true
                    self.announce()
                }
            } catch {
                DispatchQueue.main.async {
                    self.failure = error.localizedDescription
                    self.announce()
                }
            }
        }
    }

    private func showFailure(_ message: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.webView.isHidden = true
            self.statusLabel.isHidden = false
            self.statusLabel.stringValue = "Baton could not open.\n\n\(message)"
        }
    }

    private func checkReady() throws -> Bool {
        let probeURL = origin.appendingPathComponent("local/delegation")
        let semaphore = DispatchSemaphore(value: 0)
        var result: Result<Bool, Error> = .success(false)
        let task = session.dataTask(with: probeURL) { data, response, error in
            defer { semaphore.signal() }
            if error != nil {
                result = .success(false)
                return
            }
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode), let data = data else {
                result = .success(false)
                return
            }
            guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                result = .success(false)
                return
            }
            if obj["version"] == nil {
                result = .failure(BatonHostError.olderService)
                return
            }
            result = .success(true)
        }
        task.resume()
        _ = semaphore.wait(timeout: .now() + 3)
        return try result.get()
    }

    private func startDaemonIfNeeded() throws {
        if try checkReady() { return }
        let nodeURL = rootURL.appendingPathComponent("runtime/node")
        let entryURL = rootURL.appendingPathComponent("packages/daemon/dist/index.js")
        guard FileManager.default.isExecutableFile(atPath: nodeURL.path),
              FileManager.default.fileExists(atPath: entryURL.path) else {
            throw BatonHostError.daemonFailed
        }
        let port = origin.port ?? 7777
        let process = Process()
        process.executableURL = nodeURL
        process.arguments = [entryURL.path, "start", "--port", String(port)]
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
        } catch {
            throw BatonHostError.daemonFailed
        }
        let deadline = Date().addingTimeInterval(35)
        while !(try checkReady()) {
            if Date() >= deadline || !process.isRunning {
                throw BatonHostError.daemonFailed
            }
            Thread.sleep(forTimeInterval: 0.25)
        }
    }

    private func post(_ payload: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8),
              let encoded = try? JSONSerialization.data(withJSONObject: [json]),
              let arrayLiteral = String(data: encoded, encoding: .utf8) else {
            return
        }
        // Extract the quoted JS string literal from JSON array encoding.
        let jsString = String(arrayLiteral.dropFirst().dropLast())
        let script = """
        (function () {
          var data = \(jsString);
          if (typeof window.__batonDesktop === 'function') {
            window.__batonDesktop(data);
          } else {
            window.dispatchEvent(new MessageEvent('message', { data: data }));
          }
        })();
        """
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    private func announce() {
        guard pageReady else { return }
        if let message = failure {
            post(["type": "baton:error", "message": message])
        } else if daemonReady {
            post(["type": "baton:loaded"])
        }
    }

    // MARK: WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if url.absoluteString == "about:blank" || url.absoluteString == "about:srcdoc" {
            decisionHandler(.allow)
            return
        }
        let targetAuth = authority(of: url)
        if targetAuth == authority(of: origin) || targetAuth == "\(loaderScheme)://\(loaderHost)" {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
        }
    }

    // MARK: WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "baton" else { return }
        let dict: [String: Any]?
        if let raw = message.body as? String, let data = raw.data(using: .utf8) {
            dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        } else if let obj = message.body as? [String: Any] {
            dict = obj
        } else {
            dict = nil
        }
        guard let body = dict, let type = body["type"] as? String else { return }
        let purpose = (body["purpose"] as? String) ?? "attach"

        switch type {
        case "opening-ready":
            pageReady = true
            announce()
        case "opening-done":
            webView.load(URLRequest(url: origin))
        case "pick-files":
            pickPaths(folders: false, purpose: purpose)
        case "pick-folder":
            pickPaths(folders: true, purpose: purpose)
        case "open-path":
            if let path = body["path"] as? String, !path.isEmpty {
                revealPath(path)
            }
        default:
            break
        }
    }

    private func pickPaths(folders: Bool, purpose: String) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = !folders
        panel.canChooseDirectories = folders
        panel.allowsMultipleSelection = !folders
        panel.beginSheetModal(for: window) { [weak self] response in
            guard response == .OK else { return }
            let paths = panel.urls.map(\.path).filter { !$0.isEmpty }
            guard !paths.isEmpty else { return }
            self?.post([
                "type": "picked",
                "kind": folders ? "folder" : "files",
                "purpose": purpose,
                "paths": paths,
            ])
        }
    }

    private func revealPath(_ path: String) {
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: path, isDirectory: &isDir) else { return }
        let url = URL(fileURLWithPath: path, isDirectory: isDir.boolValue)
        if isDir.boolValue {
            NSWorkspace.shared.open(url)
        } else {
            NSWorkspace.shared.activateFileViewerSelecting([url])
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = BatonAppDelegate(sidebarURL: parseSidebarArg(CommandLine.arguments))
app.delegate = delegate
app.run()
