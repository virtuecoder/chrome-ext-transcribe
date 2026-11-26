//
//  ViewController.swift
//  Just Transcribe
//
//  Created by Jacek Kołodziejczyk  on 26/11/2026.
//

import Cocoa
import SafariServices
import WebKit

let extensionBundleIdentifier = "com.jk.Just-Transcribe.Extension"

class ViewController: NSViewController, WKNavigationDelegate, WKScriptMessageHandler {

    @IBOutlet var webView: WKWebView!

    override func viewDidLoad() {
        super.viewDidLoad()

        self.webView.navigationDelegate = self

        self.webView.configuration.userContentController.add(self, name: "controller")

        self.webView.loadFileURL(Bundle.main.url(forResource: "Main", withExtension: "html")!, allowingReadAccessTo: Bundle.main.resourceURL!)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: extensionBundleIdentifier) { [weak self] (state, error) in
            // Write the ground-truth state to a file so tooling can read it
            // without any UI access.
            let stateFile = URL(fileURLWithPath: NSTemporaryDirectory())
                .appendingPathComponent("just-transcribe-safari-state.json")
            let payload: [String: Any]
            if let state, error == nil {
                payload = ["enabled": state.isEnabled, "error": NSNull()]
            } else {
                payload = ["enabled": NSNull(), "error": error?.localizedDescription ?? "unknown"]
            }
            if let data = try? JSONSerialization.data(withJSONObject: payload) {
                try? data.write(to: stateFile)
            }

            guard let state = state, error == nil else {
                // Insert code to inform the user that something went wrong.
                return
            }

            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                webView.evaluateJavaScript("show(\(state.isEnabled), true)")
                // Setup convenience: while the extension is still disabled,
                // open Safari's settings right at this extension's pane so
                // all that's left is flipping the enable checkbox.
                if !state.isEnabled {
                    self.openSafariPreferences()
                }
            }
        }
    }

    private func openSafariPreferences() {
        SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier) { _ in }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if (message.body as! String != "open-preferences") {
            return;
        }

        SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier) { error in
            DispatchQueue.main.async {
                NSApplication.shared.terminate(nil)
            }
        }
    }

}
