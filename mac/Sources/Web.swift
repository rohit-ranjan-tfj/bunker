// The window's web view: Bunker's own pages inside, everything else handed to the Mac.

import AppKit
import UniformTypeIdentifiers
import WebKit

final class Web: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    let view: WKWebView
    private let port: Int

    init(port: Int) {
        self.port = port
        let configuration = WKWebViewConfiguration()
        // Sign-in and settings are kept between launches, as in a browser.
        configuration.websiteDataStore = .default()
        configuration.preferences.isElementFullscreenEnabled = true
        view = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsMagnification = true
        view.isInspectable = true
        view.customUserAgent = nil
    }

    /// Bunker's own pages are the ones this Mac serves on Bunker's port.
    private func own(_ url: URL?) -> Bool {
        guard let url, let host = url.host else { return false }
        return (host == "127.0.0.1" || host == "localhost") && (url.port ?? 80) == port
    }

    /// Signs the window in with a one-time link. The extra query makes it a fresh page load even when the
    /// window already shows Bunker, where a changed `#…` alone would load nothing.
    func open(link: URL) {
        guard var parts = URLComponents(url: link, resolvingAgainstBaseURL: false) else { return }
        parts.queryItems = [URLQueryItem(name: "app", value: String(Int(Date().timeIntervalSince1970)))]
        if let url = parts.url { view.load(URLRequest(url: url)) }
    }

    // MARK: Where a click may go

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload { return decisionHandler(.download) }
        let url = action.request.url
        let scheme = url?.scheme?.lowercased() ?? ""
        if own(url) || scheme == "blob" || scheme == "about" || scheme == "data" { return decisionHandler(.allow) }
        // A page somewhere else (a source in a report, a model's page) opens in the user's browser.
        if let url, scheme == "http" || scheme == "https" || scheme == "mailto", action.navigationType == .linkActivated {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(action.targetFrame?.isMainFrame == false ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let http = response.response as? HTTPURLResponse
        let attached = (http?.value(forHTTPHeaderField: "Content-Disposition") ?? "").lowercased().hasPrefix("attachment")
        decisionHandler(attached || !response.canShowMIMEType ? .download : .allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        // "Open in a new tab": Bunker's own pages stay in this window, others go to the browser.
        guard let url = action.request.url else { return nil }
        if own(url) {
            webView.load(action.request)
        } else if ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    // MARK: Files in and out

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        panel.begin { result in completionHandler(result == .OK ? panel.urls : nil) }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedFilename
        panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
        panel.canCreateDirectories = true
        panel.begin { result in
            guard result == .OK, let url = panel.url else { return completionHandler(nil) }
            // The save panel has already asked about replacing a file of the same name.
            try? FileManager.default.removeItem(at: url)
            completionHandler(url)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let alert = NSAlert()
        alert.messageText = "The file could not be saved"
        alert.informativeText = error.localizedDescription
        alert.runModal()
    }

    // MARK: What a page may ask of the Mac

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        // Dictation. macOS still asks the user once whether Bunker may use the microphone.
        let ours = (origin.host == "127.0.0.1" || origin.host == "localhost") && origin.port == port
        decisionHandler(ours && type == .microphone ? .grant : .deny)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.runModal()
        completionHandler()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        completionHandler(alert.runModal() == .alertFirstButtonReturn ? field.stringValue : nil)
    }
}
