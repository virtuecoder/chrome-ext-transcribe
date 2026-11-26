// Last known summary model ("provider/id"). Resolved from the native host's
// persisted selection on every transcribe - never a hardcoded default, so the
// popup's "Use selected" choice is what actually gets used.
let model = null;
const FALLBACK_MODEL = "opencode-go/step-5-preview-free";

// Safari has no connectNative-style long-lived ports for this pattern; its
// supported request/reply path is sendNativeMessage, which routes to the
// containing app's SafariWebExtensionHandler (the host name is ignored).
const IS_SAFARI = (() => {
  try {
    const ua = navigator.userAgent;
    return /\bSafari\//.test(ua) && !/\bChrom(e|ium)\b|Edg(e|ium)\//.test(ua);
  } catch {
    return false;
  }
})();

// Parallel transcription jobs. The native host handles exactly one request
// per connection, and Chrome spawns one host process per connectNative call,
// so each job gets its own connection and several transcriptions can run at
// the same time. Each job keeps its sender's response channel open until it
// finishes. A click on a video that is already transcribing is rejected so
// two jobs never race on the same output files.
const jobs = new Set();
let jobSeq = 0;

function queryHost(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendNativeMessage(
      "com.jk.just_transcribe",
      message,
      (response) => {
        if (chrome.runtime.lastError) {
          resolve({
            status: "error",
            message: chrome.runtime.lastError.message,
          });
        } else {
          resolve(response);
        }
      },
    );
  });
}

function notifyTab(job, stage, extra) {
  if (job.tabId == null) return;
  try {
    chrome.tabs.sendMessage(
      job.tabId,
      { type: "transcribe_status", clientId: job.clientId, stage, ...(extra || {}) },
      () => void chrome.runtime.lastError,
    );
  } catch {
    // Tab closed or navigated away; the final response still resolves.
  }
}

function startJob(job) {
  notifyTab(job, "transcribing");

  // Resolve the persisted model first so a stale default can never
  // override the popup selection host-side.
  queryHost({ action: "get_model" }).then((res) => {
    if (job.settled) return;
    const current =
      (res && res.status !== "error" && res.current) ||
      model ||
      FALLBACK_MODEL;
    model = current;

    const finish = (response) => {
      if (job.settled) return;
      job.settled = true;
      jobs.delete(job);
      try {
        job.respond(response);
      } catch {
        // Channel already closed (tab closed); nothing else to do.
      }
      if (job.port) {
        try {
          job.port.disconnect();
        } catch {}
        job.port = null;
      }
    };

    if (IS_SAFARI) {
      // One request per sendNativeMessage call; the handler completes the
      // reply whenever the transcription finishes. Safari ignores the name.
      chrome.runtime.sendNativeMessage(
        "com.jk.just_transcribe",
        { url: job.url, model: current },
        (response) => {
          if (chrome.runtime.lastError) {
            finish({
              status: "error",
              message: chrome.runtime.lastError.message,
            });
          } else {
            finish(response);
          }
        },
      );
      return;
    }

    const port = chrome.runtime.connectNative("com.jk.just_transcribe");
    job.port = port;

    port.onMessage.addListener((response) => finish(response));

    port.onDisconnect.addListener(() => {
      if (chrome.runtime.lastError) {
        finish({ status: "error", message: chrome.runtime.lastError.message });
      } else {
        finish({
          status: "error",
          message: "Native host disconnected without a reply",
        });
      }
    });

    port.postMessage({ url: job.url, model: current });
  });
}

function enqueueTranscribe(msg, sender, sendResponse) {
  const url = msg.url;
  const duplicate = [...jobs].find((j) => j.url === url);
  if (duplicate) {
    sendResponse({
      status: "error",
      message: "This video is already transcribing — wait for it to finish.",
    });
    return;
  }

  const job = {
    id: "job-" + ++jobSeq,
    url,
    clientId: typeof msg.clientId === "string" ? msg.clientId : null,
    tabId: sender?.tab?.id ?? null,
    respond: sendResponse,
    settled: false,
    port: null,
  };
  jobs.add(job);
  startJob(job);
  return true; // keep the response channel open until this job finishes
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // One-shot native-host queries (model list / get / set) for the popup.
  if (
    msg.action === "list_models" ||
    msg.action === "get_model" ||
    msg.action === "set_model"
  ) {
    queryHost(msg).then((response) => {
      if (response && response.status !== "error" && response.current) {
        model = response.current;
      }
      sendResponse(response);
    });
    return true;
  }

  if (msg.action === "transcribe") {
    return enqueueTranscribe(msg, sender, sendResponse);
  }
});
