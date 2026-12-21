const BTN_CLASS = "jk-yt-transcribe-btn";
const STATUS_TOAST_ID = "jk-yt-transcribe-toast";
// Shorts cards link to /shorts/<id>; the anchor is usually aria-hidden, so the
// mic is mounted inside the card's thumbnail host, never on the title link.
const SHORTS_ANCHOR_SELECTOR =
  "a.reel-item-endpoint[href*='/shorts/'], a#thumbnail[href*='/shorts/']";
// Every card kind YouTube uses for a single video: search results and history
// (ytd-video-renderer), the home grid and channel pages (ytd-rich-item-renderer),
// the watch sidebar (ytd-compact-video-renderer), playlists (both the legacy
// renderer and yt-lockup-view-model rows), and Shorts shelves.
const CARD_SELECTOR =
  "ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, " +
  "ytd-grid-video-renderer, ytd-playlist-video-renderer, ytd-reel-item-renderer, " +
  "ytd-playlist-panel-video-renderer, ytm-shorts-lockup-view-model-v2, " +
  "ytm-shorts-lockup-view-model, yt-lockup-view-model";
// Anchors that point at a video thumbnail. Matching the thumbnail anchor (not
// every watch link) keeps the mic off title, channel and action links. The
// thumbnail wrapper's exact anchor class/id varies between layouts and browser
// experiments, so match it through its wrapper as well.
const CARD_ANCHOR_SELECTOR =
  SHORTS_ANCHOR_SELECTOR +
  ", ytd-thumbnail a#thumbnail[href*='watch?v=']" +
  ", a.ytLockupViewModelContentImage[href*='watch?v=']" +
  ", a.yt-lockup-view-model__content-image[href*='watch?v=']" +
  ", a#thumbnail[href*='watch?v=']" +
  ", a[href*='watch?v='] > yt-thumbnail-view-model" +
  ", a[href*='watch?v='] > ytd-thumbnail";
const IS_SAFARI = /\bVersion\/[\d.]+.*\bSafari\//.test(navigator.userAgent);
// Long videos transcribed by Whisper on CPU can take well over 30 minutes;
// keep the client watchdog longer than the native host's transcription limit
// so the host's specific error (with its override hint) is what the user sees.
const OPERATION_TIMEOUT_MS = 2 * 60 * 60 * 1000;

function micSvg(size) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("width", String(size)); s.setAttribute("height", String(size));
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("fill", "none"); s.setAttribute("stroke", "#fff");
  s.setAttribute("stroke-width", "2");
  s.setAttribute("stroke-linecap", "round");
  s.setAttribute("stroke-linejoin", "round");
  const d1 = document.createElementNS("http://www.w3.org/2000/svg", "path");
  d1.setAttribute("d", "M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z");
  s.appendChild(d1);
  const d2 = document.createElementNS("http://www.w3.org/2000/svg", "path");
  d2.setAttribute("d", "M19 10v2a7 7 0 0 1-14 0v-2");
  s.appendChild(d2);
  const l1 = document.createElementNS("http://www.w3.org/2000/svg", "line");
  l1.setAttribute("x1", "12"); l1.setAttribute("y1", "19");
  l1.setAttribute("x2", "12"); l1.setAttribute("y2", "23");
  s.appendChild(l1);
  const l2 = document.createElementNS("http://www.w3.org/2000/svg", "line");
  l2.setAttribute("x1", "8"); l2.setAttribute("y1", "23");
  l2.setAttribute("x2", "16"); l2.setAttribute("y2", "23");
  s.appendChild(l2);
  return s;
}

function checkSvg() {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("width", "24"); s.setAttribute("height", "24");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("fill", "none"); s.setAttribute("stroke", "#4caf50");
  s.setAttribute("stroke-width", "3");
  s.setAttribute("stroke-linecap", "round");
  s.setAttribute("stroke-linejoin", "round");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
  p.setAttribute("points", "20 6 9 17 4 12");
  s.appendChild(p);
  return s;
}

function thumbnailLink(el) {
  return el.closest(
    "a.ytLockupViewModelContentImage, a#thumbnail, a[href*='watch?v='], " +
    "a.reel-item-endpoint[href*='/shorts/']",
  );
}

function getVideoUrl(el) {
  try {
    const anchor = thumbnailLink(el);
    if (!anchor) return null;
    const href = anchor.getAttribute("href");
    if (!href) return null;
    const url = new URL(href, location.origin);
    const videoId = url.pathname === "/watch"
      ? url.searchParams.get("v")
      : url.pathname.match(/^\/(?:shorts|live)\/([\w-]{11})\/?$/)?.[1];
    return videoId ? "https://www.youtube.com/watch?v=" + videoId : null;
  } catch { return null; }
}

function getCurrentVideoUrl() {
  try {
    const url = new URL(location.href);
    const videoId = url.pathname === "/watch"
      ? url.searchParams.get("v")
      : url.pathname.match(/^\/(?:live|shorts)\/([\w-]{11})\/?$/)?.[1];
    return videoId ? "https://www.youtube.com/watch?v=" + videoId : null;
  } catch { return null; }
}

const MAX_TOAST_SHORT = 280;
const MAX_TOAST_FULL = 8000;
let toastTimer = null;

// Buttons awaiting a transcribe result, keyed by the client id sent to the
// background script. Lets async status updates find the right button.
const pendingButtons = new Map();

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== "transcribe_status") return;
  const entry = pendingButtons.get(msg.clientId);
  if (!entry) return;
  if (msg.stage === "transcribing") {
    showWorking(entry.btn);
  }
  entry.armTimeout();
});

function summarizeError(raw) {
  const full = String(raw ?? "");
  let s = full.replace(/\s+/g, " ").trim();
  // Cut off noisy machine details — keep the first human-readable part.
  const cutMarkers = [
    "Traceback:", "Traceback ", "  File \"", 'File "/',
    "Diagnostic:", "diagnostic:", "recipe `transcribe` failed",
  ];
  let cut = s.length;
  for (const m of cutMarkers) {
    const i = s.indexOf(m);
    if (i >= 0 && i < cut) cut = i;
  }
  s = s.slice(0, cut).trim();
  // Collapse repeated "Error:" prefixes ("Error: ... Error: ..." -> one).
  s = s.replace(/^(Error:\s*)+/i, "Error: ");
  s = s.replace(/(\bError:\s*){2,}/gi, "Error: ");

  // Friendly mapping for known failures.
  if (/YouTube is blocking automated requests/i.test(full)) {
    // Our own actionable message (429 / bot check): keep the cookie advice.
    const blocked = full.match(/YouTube is blocking automated requests[^)]*\)[^.]*\./i);
    return {
      short: blocked
        ? blocked[0].trim()
        : "YouTube is blocking automated requests from this network. Wait a few minutes and retry.",
      full,
    };
  }
  if (/HTTP Error 429|Too Many Requests/i.test(full)) {
    return {
      short: "YouTube rate-limited caption download (HTTP 429). Wait a bit and retry.",
      full,
    };
  }
  const subMatch = full.match(/Unable to download video subtitles[^.]*\.?/i);
  if (subMatch) {
    return { short: "Captions unavailable: " + subMatch[0].trim(), full };
  }
  if (/CaptionsBlocked/i.test(full)) {
    return { short: "Captions blocked/unavailable for this video.", full };
  }
  if (!s) s = "Transcription failed (unknown error)";
  if (s.length > MAX_TOAST_SHORT) s = s.slice(0, MAX_TOAST_SHORT - 1).trimEnd() + "…";
  return { short: s, full };
}

function showToast(message, isError) {
  const { short, full } = isError
    ? summarizeError(message)
    : { short: String(message), full: String(message) };
  const fullCapped =
    full.length > MAX_TOAST_FULL ? full.slice(0, MAX_TOAST_FULL) + "…[truncated]" : full;

  let t = document.getElementById(STATUS_TOAST_ID);
  if (!t) {
    t = document.createElement("div");
    t.id = STATUS_TOAST_ID;
    t.style.cssText =
      "position:fixed;bottom:24px;right:24px;z-index:99999;" +
      "padding:10px 14px;border-radius:8px;" +
      "font:500 13px/1.4 system-ui,sans-serif;" +
      "transition:opacity .3s;cursor:pointer;" +
      "max-width:min(380px,calc(100vw - 48px));box-sizing:border-box;" +
      "overflow-wrap:anywhere;word-break:break-word;white-space:normal;";
    t.title = "Click to dismiss";
    t.addEventListener("click", (e) => {
      // Let button clicks inside the toast do their own thing.
      if (e.target.closest("button")) return;
      t.style.opacity = "0";
    });
    document.body.appendChild(t);
  }
  t.replaceChildren();
  t.title = fullCapped;

  const msgEl = document.createElement("div");
  msgEl.textContent = short;
  t.appendChild(msgEl);

  if (isError) {
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:6px;margin-top:8px;";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.textContent = "Copy";
    copyBtn.title = "Copy full error";
    copyBtn.style.cssText =
      "cursor:pointer;padding:2px 8px;font-size:12px;color:#fff;" +
      "background:rgba(255,255,255,.2);border:0;border-radius:4px;";
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const done = () => {
        copyBtn.textContent = "Copied!";
        setTimeout(() => { copyBtn.textContent = "Copy"; }, 2000);
      };
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(fullCapped).then(done, () => {
          copyBtn.textContent = "Copy failed";
        });
      } else {
        copyBtn.textContent = "Copy failed";
      }
    });
    const detailsBtn = document.createElement("button");
    detailsBtn.type = "button";
    detailsBtn.textContent = "Details";
    detailsBtn.title = "Show full error";
    detailsBtn.style.cssText = copyBtn.style.cssText;
    const pre = document.createElement("pre");
    pre.textContent = fullCapped;
    pre.style.cssText =
      "display:none;margin:8px 0 0;padding:8px;border-radius:4px;" +
      "background:rgba(0,0,0,.35);font:400 11px/1.4 ui-monospace,monospace;" +
      "white-space:pre-wrap;max-height:200px;overflow:auto;" +
      "overflow-wrap:anywhere;word-break:break-word;";
    detailsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const open = pre.style.display !== "none";
      pre.style.display = open ? "none" : "block";
      detailsBtn.textContent = open ? "Details" : "Hide";
    });
    row.appendChild(copyBtn);
    row.appendChild(detailsBtn);
    t.appendChild(row);
    t.appendChild(pre);
  }

  t.style.background = isError ? "rgba(200,0,0,.92)" : "rgba(0,0,0,.85)";
  t.style.color = "#fff";
  t.style.opacity = "1";
  clearTimeout(toastTimer);
  if (isError) {
    toastTimer = null;
  } else {
    toastTimer = setTimeout(() => { t.style.opacity = "0"; }, 4000);
  }
}

function resetBtn(btn) {
  delete btn.dataset.transcribing;
  delete btn.dataset.result;
  btn.style.transform = "";
  btn.style.background = btn.dataset.restBg || "rgba(0,0,0,.3)";
  btn.setAttribute("aria-label", "Transcribe");
  btn.title = "Transcribe";
  btn.replaceChildren(micSvg(24));
  refreshCardMic(btn);
}

function spinnerEl() {
  const styleId = "jk-yt-transcribe-spinner-style";
  if (!document.getElementById(styleId)) {
    const style = document.createElement("style");
    style.id = styleId;
    style.textContent =
      "@keyframes jk-yt-transcribe-spin { to { transform: rotate(360deg); } }";
    (document.head || document.documentElement).appendChild(style);
  }

  const spinner = document.createElement("span");
  spinner.style.cssText =
    "display:block;width:20px;height:20px;border:3px solid rgba(255,255,255,.35);" +
    "border-top-color:#fff;border-radius:50%;" +
    "animation:jk-yt-transcribe-spin .8s linear infinite;";
  return spinner;
}

function showWorking(btn) {
  btn.setAttribute("aria-label", "Transcribing");
  btn.title = "Transcribing";
  btn.replaceChildren(spinnerEl());
  refreshCardMic(btn);
}

function requestTranscription(url, clientId, finish) {
  if (!IS_SAFARI) {
    chrome.runtime.sendMessage(
      { action: "transcribe", url, clientId, browser: "chrome" },
      finish,
    );
    return;
  }

  const receive = (response) => {
    if (chrome.runtime.lastError || response?.status !== "pending") {
      finish(response);
      return;
    }

    const jobId = response.jobId;
    if (typeof jobId !== "string" || !jobId) {
      finish({ status: "error", message: "Safari returned no transcription job ID" });
      return;
    }

    setTimeout(() => {
      if (!pendingButtons.has(clientId)) return;
      try {
        chrome.runtime.sendMessage({ action: "safari_transcribe_status", jobId }, receive);
      } catch (error) {
        finish({ status: "error", message: error.message });
      }
    }, 3000);
  };

  chrome.runtime.sendMessage(
    { action: "safari_start_transcribe", url, browser: "safari" },
    receive,
  );
}

// A button outlives the YouTube renderer it was added to: the feed reuses a
// thumbnail/lockup for a different video, and SPA navigation updates anchors in
// place. The URL captured when the button was created can therefore point at
// the previous video, which made the background reject a click on a new video
// as a duplicate of the job already running. Resolve it from the live DOM.
function currentUrlFor(btn) {
  if (
    btn.dataset.watchPlayer === "1" ||
    btn.dataset.shortsPlayer === "1" ||
    btn.dataset.shortsOverlay === "1"
  ) {
    return getCurrentVideoUrl();
  }
  // Card mics live inside the card's thumbnail host, which is not always
  // inside the thumbnail anchor (legacy ytd-thumbnail puts the anchor inside
  // the host). Resolve from the live card so a recycled card keeps pointing at
  // the video it currently shows.
  if (thumbnailLink(btn)) return getVideoUrl(btn);
  const card = btn.closest(CARD_SELECTOR) || btn.parentElement;
  const anchor = card?.querySelector(CARD_ANCHOR_SELECTOR);
  return anchor ? getVideoUrl(anchor) : null;
}

// Keep the cached URL in sync with the card the button is currently on. Drop
// buttons whose slot no longer holds a watchable video.
function syncButtonUrl(btn) {
  const url = currentUrlFor(btn);
  if (!url) {
    btn.remove();
    return false;
  }
  btn.dataset.url = url;
  return true;
}

function handleClick(btn, fallbackUrl) {
  if (btn.dataset.transcribing) return;
  const url = currentUrlFor(btn) || fallbackUrl || btn.dataset.url;
  if (!url) {
    showToast("Could not find this video's URL — reload the page", true);
    return;
  }
  btn.dataset.url = url;
  btn.dataset.transcribing = "1";
  btn.style.transform = "scale(0.9)";
  showWorking(btn);

  try {
    if (!chrome.runtime?.id) {
      showToast("Extension context lost — reload the page", true);
      resetBtn(btn);
      return;
    }
  } catch {
    showToast("Extension context lost — reload the page", true);
    resetBtn(btn);
    return;
  }

  const clientId =
    "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  let timer = null;
  const armTimeout = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      pendingButtons.delete(clientId);
      resetBtn(btn);
      const limit = OPERATION_TIMEOUT_MS / (60 * 60 * 1000);
      const limitText = limit === 1 ? "1 hour" : `${limit} hours`;
      showToast(`Operation timed out after ${limitText}`, true);
    }, OPERATION_TIMEOUT_MS);
  };
  armTimeout();
  pendingButtons.set(clientId, { btn, armTimeout });

  try {
    requestTranscription(url, clientId, (response) => {
      const runtimeError = chrome.runtime.lastError;
      if (!pendingButtons.has(clientId)) return;
      clearTimeout(timer);
      pendingButtons.delete(clientId);
      resetBtn(btn);

      if (runtimeError || response?.status !== "ok") {
        const message = response?.message || runtimeError?.message || "No transcription result received";
        showToast("Error: " + message, true);
      } else {
        btn.dataset.result = "1";
        btn.replaceChildren(checkSvg());
        btn.style.background = "rgba(76,175,80,.9)";
        const modelName = response?.model_display || response?.model;
        const modelSuffix = modelName ? " · " + modelName : "";
        let msg = "Transcription done ✓";
        if (response?.summary_path) {
          msg = "Transcription + summary ✓" + modelSuffix;
          if (response?.model_fallback && response?.requested_model) {
            msg += " (requested " + response.requested_model + " unavailable)";
          }
          if (response?.html_error) {
            msg += " · HTML preview failed: " + response.html_error;
          }
        } else if (response?.summary_error) {
          msg = "Transcription ✓ · summary failed: " + response.summary_error;
        }
        showToast(msg, Boolean(response?.summary_error || response?.html_error));
        setTimeout(() => {
          resetBtn(btn);
        }, 2000);
      }
    });
  } catch (e) {
    clearTimeout(timer);
    pendingButtons.delete(clientId);
    resetBtn(btn);
    showToast("Extension error: " + (e.message || "context invalidated") + " — reload the page", true);
  }
}

function makeBtn(url) {
  const btn = document.createElement("button");
  btn.className = BTN_CLASS;
  btn.dataset.url = url;
  btn.setAttribute("aria-label", "Transcribe");
  btn.title = "Transcribe";
  btn.style.cssText =
    "all:unset;cursor:pointer;display:flex;" +
    "align-items:center;justify-content:center;" +
    "width:32px;height:32px;border-radius:50%;" +
    "background:rgba(0,0,0,.3);" +
    "transition:transform .2s,background .3s;";

  btn.appendChild(micSvg(24));

  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    handleClick(btn, url);
  });
  return btn;
}

// YouTube's #movie_player is a custom element that replaces addEventListener
// with its internal player API, so DOM listeners attached to it never fire.
// Walk up to the nearest element with the native implementation.
function nativeListenerHost(el) {
  while (el && el.addEventListener !== EventTarget.prototype.addEventListener) {
    el = el.parentElement;
  }
  return el || document.body;
}

// Touch screens have no hover, so the mic must stay visible there.
const NO_HOVER = typeof matchMedia === "function"
  ? matchMedia("(hover: none)")
  : null;

function setBtnVisible(btn, visible) {
  const shown = NO_HOVER?.matches ? true : visible;
  btn.style.opacity = shown ? "1" : "0";
  btn.style.pointerEvents = shown ? "auto" : "none";
}

function showOnHover(btn, container) {
  const host = nativeListenerHost(container);
  btn.style.transition = "opacity .15s,transform .2s,background .3s";

  const setVisible = (visible) => {
    btn.style.opacity = visible ? "1" : "0";
    btn.style.pointerEvents = visible ? "auto" : "none";
  };
  setVisible(host.matches(":hover"));
  host.addEventListener("mouseenter", () => setVisible(true));
  host.addEventListener("mouseleave", () => setVisible(false));
}

// Card mics appear while the pointer is anywhere on the card — thumbnail,
// hover preview, title/description or the action buttons — and hide again when
// it leaves. Hover is resolved from the pointer position instead of per-card
// mouseenter/mouseleave: YouTube replaces the thumbnail with a preview that can
// be hosted outside the card, so the card's own mouseleave fired while the
// pointer was still on the video and hid the mic mid-preview.
const cardHover = new WeakMap();
const cardButtons = new Map();
let hoverCard = null;
let pointer = null;
let pointerFrame = 0;

// Pure CSS fallback: shows the mic whenever its card itself is :hover, even if
// pointer tracking misses (a preview portal in the hit stack, or a pointer
// event not reaching the content script). Pointer-position tracking below also
// keeps it visible while an external preview is hovered.
let cardHoverStyleAdded = false;
function ensureCardHoverStyle() {
  if (cardHoverStyleAdded) return;
  cardHoverStyleAdded = true;
  const style = document.createElement("style");
  style.id = "jk-yt-transcribe-card-hover-style";
  style.textContent = CARD_SELECTOR.split(",")
    .map((selector) => `${selector.trim()}:hover .${BTN_CLASS}`)
    .join(",") +
    `{opacity:1 !important;pointer-events:auto !important;}`;
  (document.head || document.documentElement).appendChild(style);
}

// The topmost registered card under the pointer. Walks up from every element in
// the hit stack (preview portals included) until it finds a card we own. Falls
// back to the cards' own boxes in case the hit-test list omits the card behind
// a hover-preview portal.
function cardButtonAt(x, y) {
  for (const el of document.elementsFromPoint(x, y)) {
    for (let node = el; node; node = node.parentElement) {
      if (cardButtons.has(node)) return node;
    }
  }
  for (const card of cardButtons.keys()) {
    if (!card.isConnected) continue;
    const rect = card.getBoundingClientRect();
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
      return card;
    }
  }
  return null;
}

function setHoverCard(card) {
  if (card === hoverCard) return;
  const prev = hoverCard && cardButtons.get(hoverCard);
  if (prev && prev.dataset.transcribing !== "1") setBtnVisible(prev, false);
  hoverCard = card;
  const next = card && cardButtons.get(card);
  if (next) setBtnVisible(next, true);
}

function refreshCardMic(btn) {
  const bound = cardHover.get(btn);
  if (!bound) return;
  setBtnVisible(btn, bound.card === hoverCard || btn.dataset.transcribing === "1");
}

function showOnCardHover(btn, card) {
  const bound = cardHover.get(btn);
  if (bound?.card === card) return;
  if (bound) cardButtons.delete(bound.card);
  cardHover.set(btn, { card });
  cardButtons.set(card, btn);
  btn.style.transition = "opacity .15s,transform .2s,background .3s";
  setBtnVisible(btn, card === hoverCard || btn.dataset.transcribing === "1");
}

function trackPointer() {
  const run = () => {
    pointerFrame = 0;
    if (pointer) setHoverCard(cardButtonAt(pointer.x, pointer.y));
  };
  const schedule = () => {
    if (pointer && !pointerFrame) pointerFrame = requestAnimationFrame(run);
  };

  const onMove = (e) => {
    pointer = { x: e.clientX, y: e.clientY };
    schedule();
  };
  document.addEventListener("pointermove", onMove, { passive: true });
  // Older WebKit builds only dispatch mouse events; pointermove is preferred
  // but mousemove is harmless duplication and keeps hover working there too.
  document.addEventListener("mousemove", onMove, { passive: true });
  window.addEventListener("scroll", schedule, { passive: true });
  // mouseout bubbles, mouseleave on document does not.
  document.addEventListener("mouseout", (e) => {
    if (e.relatedTarget) return;
    pointer = null;
    setHoverCard(null);
  });
}

trackPointer();

// The element painting the thumbnail: the new UI uses yt-thumbnail-view-model,
// the legacy renderers use ytd-thumbnail (already position:relative), and a
// fallback covers Shorts anchors without either wrapper.
function thumbHostFor(anchor) {
  if (anchor.matches("yt-thumbnail-view-model")) return anchor;
  return (
    anchor.closest("yt-thumbnail-view-model") ||
    anchor.querySelector("yt-thumbnail-view-model") ||
    anchor.closest("ytd-thumbnail") ||
    anchor
  );
}

// Grid cards get their mic in the card's #content box rather than on the
// thumbnail: the thumbnail's bottom-right corner is taken by the duration badge
// (and the hover preview), so the mic used to cover the timestamp. #content
// spans the whole card, so pinning to its bottom-right leaves the thumbnail
// clear. Shorts lockups in the grid keep the thumbnail mount — their card is a
// tall shelf cell, not a single video.
function richContentHost(anchor) {
  if (
    anchor.closest(
      "ytd-reel-item-renderer, ytm-shorts-lockup-view-model, " +
      "ytm-shorts-lockup-view-model-v2",
    )
  ) return null;
  const card = anchor.closest("ytd-rich-item-renderer");
  return card?.querySelector(":scope > #content") || null;
}

// The card's own "⋮" menu hugs the #content bottom-right corner, so the mic
// must clear it. Measure it instead of hardcoding: the menu's inset differs
// between the lockup UI and the legacy rich-grid markup. Measuring forces
// layout, so cache per host and only re-measure after a resize (the scan runs
// repeatedly while YouTube mutates the page).
let menuInsetVersion = 0;
const menuInsetCache = new WeakMap();
if (typeof addEventListener === "function") {
  addEventListener("resize", () => { menuInsetVersion++; }, { passive: true });
}

function cardMenuInset(host) {
  const cached = menuInsetCache.get(host);
  if (cached && cached.version === menuInsetVersion) return cached.inset;
  const menu =
    host.querySelector(".ytLockupMetadataViewModelMenuButton") ||
    host.querySelector("yt-lockup-metadata-view-model ytd-menu-renderer") ||
    host.querySelector("ytd-menu-renderer") ||
    host.querySelector("#menu");
  let inset = 8;
  if (menu) {
    const measured = Math.round(
      host.getBoundingClientRect().right - menu.getBoundingClientRect().left,
    );
    // A menu far in from the edge is not the card action; keep the plain corner.
    if (measured > 0 && measured < 80) inset = measured + 4;
  }
  menuInsetCache.set(host, { version: menuInsetVersion, inset });
  return inset;
}

// Whether we already ensured a positioning context for a host. Querying
// getComputedStyle forces a style recalc, so only do it the first time a host
// gets a button.
const positionedHosts = new WeakSet();
function ensurePositioned(host) {
  if (positionedHosts.has(host)) return;
  if (getComputedStyle(host).position === "static") host.style.position = "relative";
  positionedHosts.add(host);
}

// One mic per card, pinned to the bottom-right corner of its card, hidden until
// the card is hovered. Using our own absolutely positioned button (instead of
// YouTube's hover-overlay action stack) keeps it independent of the renderer
// version and identical in search, home, history, Watch Later and playlists.
function addToCard(anchor) {
  const richHost = richContentHost(anchor);
  const host = richHost || thumbHostFor(anchor);
  // Prefer the outer grid cell where one exists, so the mic also appears while
  // the pointer is on the card's padding, title, metadata or action buttons.
  const card =
    anchor.closest("ytd-rich-item-renderer") ||
    anchor.closest(CARD_SELECTOR) ||
    host;
  const scope = richHost || card;
  let btn = host.querySelector("." + BTN_CLASS);
  if (!btn) {
    // Reuse an existing mic in this card (e.g. one mounted before YouTube
    // swapped the thumbnail wrapper) instead of adding a second one.
    btn = [...scope.querySelectorAll("." + BTN_CLASS)].find(
      (b) => b.dataset.cardThumb === "1",
    );
  }

  if (btn) {
    if (!syncButtonUrl(btn)) return;
  } else {
    const url = getVideoUrl(anchor);
    if (!url) return;
    btn = makeBtn(url);
    btn.dataset.cardThumb = "1";
  }

  // Drop duplicate card mics left in this card by older mounts.
  for (const extra of scope.querySelectorAll("." + BTN_CLASS)) {
    if (extra !== btn && extra.dataset.cardThumb === "1") extra.remove();
  }

  // Off the thumbnail the mic sits on page background rather than a video
  // still, so it needs a darker chip to keep the white icon legible in both
  // themes. Only touch the background when no success check is showing.
  const restBg = richHost ? "rgba(0,0,0,.6)" : "rgba(0,0,0,.3)";
  if (btn.dataset.restBg !== restBg) {
    btn.dataset.restBg = restBg;
    if (!btn.dataset.transcribing && !btn.dataset.result) {
      btn.style.background = restBg;
    }
  }

  ensurePositioned(host);
  btn.style.position = "absolute";
  btn.style.top = "auto";
  btn.style.left = "auto";
  btn.style.bottom = "8px";
  btn.style.right = (richHost ? cardMenuInset(host) : 8) + "px";
  btn.style.zIndex = "1000";
  if (btn.parentElement !== host) host.appendChild(btn);
  showOnCardHover(btn, card);
}

// YouTube renamed the Shorts reel element (ytd-reel-video-renderer became a
// -cow custom element), so match both spellings.
const SHORTS_REEL_SELECTOR =
  "ytd-reel-video-renderer, ytd-reel-video-renderer-cow";

// Shorts reels and their mics are tracked as they appear so scroll handling
// only touches the handful of live reels instead of rescanning the document.
const shortsReels = new Set();
const shortsPlayerBtns = new Set();

const RELEVANT_SELECTOR =
  CARD_ANCHOR_SELECTOR + ", " + SHORTS_REEL_SELECTOR + ", #movie_player";
const OWN_UI_SELECTOR =
  "." + BTN_CLASS +
  ", #" + STATUS_TOAST_ID +
  ", #jk-yt-transcribe-card-hover-style" +
  ", #jk-yt-transcribe-spinner-style";

// The Shorts player stacks its actions (like, comment, share, remix) in a
// right-hand column. Joining that column puts the mic where the other buttons
// are, and lets YouTube's own layout keep it in place. Prepend, not append:
// the column is bottom-anchored, so a leading child extends it upward and the
// mic lands directly above the like button.
const SHORTS_ACTION_BAR_SELECTOR =
  "reel-action-bar-view-model, [class*='ReelActionBarViewModel']";

function shortsActionBar(reel) {
  return (
    reel.querySelector(SHORTS_ACTION_BAR_SELECTOR) ||
    reel.parentElement?.querySelector(SHORTS_ACTION_BAR_SELECTOR) ||
    null
  );
}

// Shorts keeps every swiped short mounted in a vertical sequence, so the only
// reel that should carry a mic is the one currently on screen.
function shortsReelOnScreen(el) {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.bottom > 0 && r.top < innerHeight;
}

// The playing short gets a mic in YouTube's right-hand action column, next to
// the like/comment/share buttons, so it behaves like the other actions. Only
// when a layout has no action bar does it fall back to a floating overlay,
// which is pruned again as soon as the column appears.
function styleShortsBarBtn(btn) {
  if (btn.dataset.shortsMode === "bar") return;
  btn.dataset.shortsMode = "bar";
  btn.style.width = "40px";
  btn.style.height = "40px";
  btn.style.margin = "8px 0";
  btn.style.alignSelf = "center";
  btn.style.position = "";
  btn.style.top = "";
  btn.style.left = "";
  btn.style.right = "";
  btn.style.zIndex = "";
  btn.replaceChildren(micSvg(20));
}

function styleShortsOverlayBtn(btn) {
  if (btn.dataset.shortsMode === "overlay") return;
  btn.dataset.shortsMode = "overlay";
  btn.style.width = "32px";
  btn.style.height = "32px";
  btn.style.margin = "";
  btn.style.alignSelf = "";
  btn.replaceChildren(micSvg(24));
}

function addShortsBarBtn(reel, url) {
  const bar = shortsActionBar(reel);
  if (!bar) return false;
  let btn =
    bar.querySelector("[data-shorts-player='1']") ||
    reel.querySelector("[data-shorts-player='1']");
  if (btn) {
    syncButtonUrl(btn);
  } else {
    btn = makeBtn(url);
    btn.dataset.shortsPlayer = "1";
  }
  shortsPlayerBtns.add(btn);
  styleShortsBarBtn(btn);
  if (btn.parentElement !== bar) bar.insertBefore(btn, bar.firstChild);
  reel.querySelector("[data-shorts-overlay='1']")?.remove();
  return true;
}

function addShortsOverlayBtn(reel, url) {
  const host = reel.querySelector("#player-container") || reel;
  let btn =
    host.querySelector("[data-shorts-overlay='1']") ||
    reel.querySelector("[data-shorts-overlay='1']");
  if (btn) {
    syncButtonUrl(btn);
  } else {
    btn = makeBtn(url);
    btn.dataset.shortsOverlay = "1";
  }
  shortsPlayerBtns.add(btn);
  styleShortsOverlayBtn(btn);
  btn.style.position = "absolute";
  btn.style.top = "72px";
  btn.style.right = "12px";
  btn.style.left = "";
  btn.style.zIndex = "1000";
  btn.style.opacity = "1";
  btn.style.pointerEvents = "auto";
  ensurePositioned(host);
  if (btn.parentElement !== host) host.appendChild(btn);
}

// The mics travel with the reel they were added to. Once that reel is swiped
// away, drop them so a session never accumulates hidden buttons.
function pruneShortsPlayerBtns() {
  for (const btn of shortsPlayerBtns) {
    if (!btn.isConnected) {
      shortsPlayerBtns.delete(btn);
      continue;
    }
    if (shortsReelOnScreen(btn)) continue;
    btn.remove();
    shortsPlayerBtns.delete(btn);
  }
}

function addToShortsPlayer(reel) {
  if (!shortsReelOnScreen(reel)) return;
  const url = getCurrentVideoUrl();
  if (!url) return;
  if (!addShortsBarBtn(reel, url)) addShortsOverlayBtn(reel, url);
}

function updateShortsPlayers() {
  pruneShortsPlayerBtns();
  for (const reel of shortsReels) {
    if (!reel.isConnected) {
      shortsReels.delete(reel);
      continue;
    }
    addToShortsPlayer(reel);
  }
}

// Shorts pages and the miniplayer keep an inactive #movie_player with no
// layout box. Adding a button there leaves a dead mic in the DOM, so wait for
// the player to be laid out instead. A ResizeObserver covers the case where
// the player is sized without any DOM mutation (scan would never re-run).
const sizedWatchPlayers = new WeakSet();

function addToWatchPlayerWhenSized(player) {
  if (player.getBoundingClientRect().width > 0) {
    addToWatchPlayer(player);
    return;
  }
  if (sizedWatchPlayers.has(player) || typeof ResizeObserver !== "function") return;
  sizedWatchPlayers.add(player);
  const observer = new ResizeObserver(() => {
    if (player.getBoundingClientRect().width === 0) return;
    observer.disconnect();
    addToWatchPlayer(player);
  });
  observer.observe(player);
}

function addToWatchPlayer(player) {
  const url = getCurrentVideoUrl();
  if (!url) return;

  const existing = player.querySelector("[data-watch-player='1']");
  if (existing?.dataset.url === url) return;
  existing?.remove();

  const btn = makeBtn(url);
  btn.dataset.watchPlayer = "1";
  btn.style.position = "absolute";
  btn.style.top = "16px";
  btn.style.right = "16px";
  btn.style.zIndex = "1000";
  player.style.position = "relative";
  player.appendChild(btn);
  showOnHover(btn, player);
}

function pruneDisconnectedCardButtons() {
  for (const [card, btn] of cardButtons) {
    if (btn.isConnected) continue;
    cardButtons.delete(card);
    if (hoverCard === card) hoverCard = null;
  }
}

function scan() {
  ensureCardHoverStyle();
  // Refresh before adding: a recycled card keeps its old button, so its
  // cached URL must follow the anchor YouTube currently points it at.
  document.querySelectorAll("." + BTN_CLASS).forEach(syncButtonUrl);
  pruneDisconnectedCardButtons();
  document.querySelectorAll(CARD_ANCHOR_SELECTOR).forEach(addToCard);
  document.querySelectorAll(SHORTS_REEL_SELECTOR).forEach((reel) => {
    shortsReels.add(reel);
  });
  updateShortsPlayers();
  document.querySelectorAll("#movie_player").forEach(addToWatchPlayerWhenSized);
}

function isOwnUiNode(node) {
  return node.nodeType === 1 && Boolean(node.closest(OWN_UI_SELECTOR));
}

function handleRelevant(el) {
  if (el.matches(CARD_ANCHOR_SELECTOR)) addToCard(el);
  if (el.matches(SHORTS_REEL_SELECTOR)) {
    shortsReels.add(el);
    addToShortsPlayer(el);
  }
  if (el.id === "movie_player") addToWatchPlayerWhenSized(el);
}

// Walk only a newly added subtree instead of the whole document. YouTube's
// DOM churns constantly (timeline, previews, controls, comments); almost all
// of those mutations add nodes that contain none of our mount points.
function processRoot(node) {
  if (!node || node.nodeType !== 1 || isOwnUiNode(node)) return;
  if (node.matches(RELEVANT_SELECTOR)) handleRelevant(node);
  if (!node.firstElementChild) return;
  node.querySelectorAll(RELEVANT_SELECTOR).forEach(handleRelevant);
}

function processHrefChange(el) {
  if (!el || el.nodeType !== 1 || isOwnUiNode(el)) return;
  // A recycled card keeps its existing button, so resync it (or drop it if
  // the anchor no longer points at a video) before considering a new mount.
  const scope =
    el.closest(CARD_SELECTOR) ||
    el.closest("yt-thumbnail-view-model, ytd-thumbnail") ||
    el;
  scope.querySelectorAll("." + BTN_CLASS).forEach(syncButtonUrl);
  processRoot(el);
}

let lastHref = location.href;
let fullScanTimer = null;

function scheduleFullScan() {
  if (fullScanTimer) return;
  fullScanTimer = setTimeout(() => {
    fullScanTimer = null;
    scan();
  }, 50);
}

function handlePossibleNavigation() {
  if (location.href === lastHref) return;
  lastHref = location.href;
  scheduleFullScan();
}

const obs = new MutationObserver((records) => {
  let ownUiRemoved = false;
  for (const record of records) {
    if (record.target.nodeType === 1 && record.target.closest(OWN_UI_SELECTOR)) continue;
    if (record.type === "attributes") {
      if (record.attributeName === "href") processHrefChange(record.target);
      continue;
    }
    for (const node of record.addedNodes) processRoot(node);
    for (const node of record.removedNodes) {
      if (node.nodeType !== 1) continue;
      if (node.matches(OWN_UI_SELECTOR) || node.querySelector(OWN_UI_SELECTOR)) {
        ownUiRemoved = true;
      }
    }
  }
  if (ownUiRemoved) pruneDisconnectedCardButtons();
  if (location.href !== lastHref) {
    lastHref = location.href;
    scheduleFullScan();
  }
});

scan();
// href changes in place are how YouTube recycles cards; childList alone misses
// them, leaving the button pointing at the previous video.
obs.observe(document.body, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ["href"],
});
document.addEventListener("yt-navigate-finish", handlePossibleNavigation, { passive: true });
window.addEventListener("yt-navigate-finish", handlePossibleNavigation, { passive: true });
window.addEventListener("popstate", handlePossibleNavigation, { passive: true });
// Shorts mics follow the reel on screen; only update our handful of tracked
// reels/buttons per animation frame while scrolling.
let scrollUpdateFrame = 0;
window.addEventListener("scroll", () => {
  if (!shortsReels.size || scrollUpdateFrame) return;
  scrollUpdateFrame = requestAnimationFrame(() => {
    scrollUpdateFrame = 0;
    updateShortsPlayers();
  });
}, { passive: true });
