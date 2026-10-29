let port = null;
// Last known summary model ("provider/id"). Resolved from the native host's
// persisted selection on every transcribe - never a hardcoded default, so the
// popup's "Use selected" choice is what actually gets used.
let model = null;
const FALLBACK_MODEL = "opencode-go/step-5-preview-free";

// Serial transcription queue. The native host handles exactly one request per
// connection, so jobs run one at a time; extra clicks wait their turn instead
// of being rejected. Each job keeps its sender's response channel open and is
// told its position via a status message to its tab.
const queue = [];
let activeJob = null;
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
    const current =
      (res && res.status !== "error" && res.current) ||
      model ||
      FALLBACK_MODEL;
    model = current;

    let settled = false;
    const finish = (response) => {
      if (settled) return;
      settled = true;
      try {
        job.respond(response);
      } catch {
        // Channel already closed (tab closed); nothing else to do.
      }
      if (port) {
        try {
          port.disconnect();
        } catch {}
        port = null;
      }
      if (activeJob === job) activeJob = null;
      pump();
    };

    port = chrome.runtime.connectNative("com.jk.just_transcribe");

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

function pump() {
  if (activeJob || queue.length === 0) return;
  activeJob = queue.shift();
  startJob(activeJob);
}

function enqueueTranscribe(msg, sender, sendResponse) {
  const job = {
    id: "job-" + ++jobSeq,
    url: msg.url,
    clientId: typeof msg.clientId === "string" ? msg.clientId : null,
    tabId: sender?.tab?.id ?? null,
    respond: sendResponse,
  };
  queue.push(job);
  if (activeJob) {
    notifyTab(job, "queued", { position: queue.length });
  }
  pump();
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
