// Claude Browser Proxy - Background Service Worker
// Uses MQTT.js library for WebSocket connection to Mosquitto broker

importScripts('mqtt.min.js');

const VERSION = chrome.runtime.getManifest().version;
const MQTT_URL = 'ws://localhost:9001';
const TOPICS = {
  command: 'claude/browser/command',
  response: 'claude/browser/response',
  page: 'claude/browser/page',
  answer: 'claude/browser/answer',
  status: 'claude/browser/status',
  state: 'claude/browser/state'  // Loading/tool state
};

let client = null;
let isConnected = false;
let connectedAt = 0; // Track connection time to ignore stale retained messages

// Actions routed to a Messenger tab instead of a Gemini tab
const MESSENGER_ACTIONS = new Set(['list_chats', 'index_chat', 'get_index_status', 'read_chat', 'send_chat_message']);

// Navigate a tab and wait for it to finish loading (no existing helper in this
// file does this — other actions either don't navigate or don't need to wait).
function navigateAndWait(tabId, url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error('Navigation timed out: ' + url));
    }, timeoutMs);
    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.update(tabId, { url });
  });
}

// A synthetic .click() is enough for most of this page, but not for the model
// switcher: measured 2026-08-01, the click lands and Gemini simply does not react
// (aria-expanded stays null, the overlay stays empty). Only a *trusted* event opens
// it, and the one way an extension can produce one is the DevTools protocol.
// The debugger banner is the price; attach for the click and detach immediately.
async function trustedClick(tabId, x, y) {
  const target = { tabId };
  await chrome.debugger.attach(target, '1.3');
  try {
    const base = { x, y, button: 'left', buttons: 1, clickCount: 1 };
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...base, buttons: 0 });
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, buttons: 0 });
  } finally {
    // detach in finally: a failed dispatch must not leave the banner up forever
    try { await chrome.debugger.detach(target); } catch (e) { /* already gone */ }
  }
}

// Last resort for `execute`: some sites block eval outright in their CSP
// (news.ycombinator.com has no 'unsafe-eval'), so MAIN cannot turn a string into
// code no matter what we do there. chrome.userScripts is the MV3-sanctioned path
// for exactly this — the USER_SCRIPT world is not bound by the page's CSP, and
// the code is compiled at injection instead of being eval'd inside the page.
// Availability is checked at call time: the permission alone is not enough on
// newer Chrome, where the user must also allow user scripts for the extension.
// The DevTools protocol is not bound by the page's CSP, so Runtime.evaluate runs
// where eval cannot. Measured 2026-08-01: Brave 151 grants the `userScripts`
// permission (it is in active_permissions and granted_permissions) but never
// exposes `chrome.userScripts` — the API is simply not implemented, so that
// fallback can never fire here. `debugger` is already a permission of this
// extension for the trusted clicks, and it does work.
// Cost: the "is being debugged" banner appears while attached, so attach for the
// call and detach in a finally.
// Shared by `record_video` and `capture_url`. handleCommand publishes its result
// and returns nothing, so calling it recursively would hand back undefined and
// emit a second response on the bus — checked before writing it that way.
async function recordTabVideo(tabId, idx, seconds, save, name) {
        let out = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: async (idx, seconds) => {
      const v = document.querySelectorAll('video')[idx];
      if (!v) return { error: 'no video at index ' + idx };
      if (typeof v.captureStream !== 'function') return { error: 'captureStream not supported on this element' };
      let stream;
      try { stream = v.captureStream(); }
      catch (e) { return { error: 'captureStream failed: ' + String(e && e.message || e) }; }
      const tracks = stream.getTracks().map(t => t.kind);
      if (!tracks.length) return { error: 'stream has no tracks', tracks };

      const pick = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
        .find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m));
      if (!pick) return { error: 'no supported webm mime type' };

      const chunks = [];
      const rec = new MediaRecorder(stream, { mimeType: pick });
      rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
      const stopped = new Promise(r => { rec.onstop = r; });
      rec.start();

      const wasPaused = v.paused;
      // A video that is scrolled off-screen is composited lazily, so
      // captureStream emits almost nothing — the first attempt recorded 32
      // frames over 8 seconds while currentTime advanced the full 8. Bring it
      // into view first, and count real frames so the caller can tell a thin
      // recording from a full one instead of trusting wall-clock seconds.
      try { v.scrollIntoView({ block: 'center' }); } catch (e) {}

      // captureStream stops emitting at a loop point. Three measurements agree:
      // an 11.1s clip entered at 9.2s gave 1.97s; a 10.0s clip entered at 6.3s
      // gave 3.78s; a 27-minute clip that never wrapped gave the full 7.93s.
      // Each capture ended exactly where the video restarted.
      // So when the clip is shorter than the request, rewind and turn looping off
      // — then the whole thing records instead of whatever tail was left.
      const dur = Number.isFinite(v.duration) ? v.duration : null;
      const wholeClip = dur !== null && dur > 0 && dur <= seconds;
      const hadLoop = v.loop;
      if (wholeClip) {
        v.loop = false;
        try { v.currentTime = 0; } catch (e) {}
        await new Promise(r => setTimeout(r, 250));
      }

      if (wasPaused || v.paused) { try { await v.play(); } catch (e) { /* autoplay policy */ } }
      const startedAt = v.currentTime;
      let frames = 0;
      const tick = () => { frames++; if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(tick); };
      if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(tick);
      // Stop at the clip's natural end instead of a wall-clock guess.
      const deadline = Date.now() + seconds * 1000;
      await new Promise(done => {
        const check = () => {
          if (Date.now() >= deadline) return done();
          if (wholeClip && (v.ended || v.currentTime >= dur - 0.05)) return done();
          setTimeout(check, 200);
        };
        check();
      });
      rec.stop();
      await stopped;
      if (wholeClip) v.loop = hadLoop;
      if (wasPaused) v.pause();

      const blob = new Blob(chunks, { type: pick });
      if (!blob.size) return { error: 'recorded 0 bytes — the element may not have been playing', wasPaused, tracks };
      // Shipping a video through the message bus is the wrong seam: a 720x720
      // clip timed out twice at 60s and 120s while the recording itself
      // succeeded. `save:true` writes it to the browser's download folder and
      // sends back only the facts about it.
      // An <a download> clicked from injected script has no user gesture, so
      // the browser drops it without a word — tried it, nothing appeared in
      // ~/Downloads and no error anywhere. chrome.downloads (background, has
      // the permission) needs no gesture, so the page hands the data up and
      // the background writes it. Either way the bytes never touch MQTT.
      const dataUrl = await new Promise(k => { const f = new FileReader(); f.onload = () => k(f.result); f.readAsDataURL(blob); });
      return {
        index: idx, seconds, tracks, mime: pick,
        bytes: blob.size,
        // `frames` counts what the element *rendered*, not what was encoded. A
        // hidden tab fires no requestVideoFrameCallback at all, so it reads 0
        // while the recorder still produces megabytes — measured, 1.8 MB at
        // frames=0. Trust `bytes`; count frames in the file if it matters.
        renderedFrames: frames,
        renderedFps: Math.round((frames / seconds) * 10) / 10,
        wholeClip, clipDuration: dur,
        // MediaRecorder writes a streaming webm with no duration in the
        // header — ffprobe reports ~1s regardless. Frame count is the honest
        // measure; remux with `ffmpeg -fflags +genpts -c copy` to fix the box.
        note: 'webm duration header is unreliable — count frames',
        from: Math.round(startedAt * 10) / 10,
        to: Math.round(v.currentTime * 10) / 10,
        width: v.videoWidth, height: v.videoHeight,
        dataUrl
      };
    },
    args: [idx, seconds]
  });
  const rec = out[0]?.result ?? { error: 'no result' };
  if (rec && rec.dataUrl && save) {
    const filename = (name || ('capture-' + Date.now())) + '.webm';
    try {
      const dlId = await chrome.downloads.download({ url: rec.dataUrl, filename, saveAs: false });
      delete rec.dataUrl;              // keep the payload out of the response
      rec.downloadId = dlId;
      // "I called download()" is not "a file exists". Two downloads sat at
      // state:in_progress with bytesReceived == totalBytes and no filename,
      // because the extension was reloaded moments after they started — the
      // reload takes the owner down with it, silently. Wait for the real state
      // and report the path the browser chose, or say it never finished.
      const deadline2 = Date.now() + 30000;
      let final = null;
      while (Date.now() < deadline2) {
        const [d] = await chrome.downloads.search({ id: dlId });
        if (d && (d.state === 'complete' || d.state === 'interrupted')) { final = d; break; }
        await new Promise(r => setTimeout(r, 400));
      }
      if (final && final.state === 'complete') {
        rec.savedAs = final.filename; rec.saveState = 'complete';
      } else {
        rec.savedAs = null; rec.requestedName = filename;
        rec.saveState = final ? final.state : 'still in_progress after 30s';
        rec.save_error = (final && final.error) || 'download did not finish';
      }
    } catch (e) {
      delete rec.dataUrl;
      rec.savedAs = null;
      rec.save_error = String(e && e.message || e);   // say it, do not drop it
    }
  }
  return rec;

}

async function execViaDebugger(tabId, code) {
  if (!chrome.debugger) return { available: false, why: 'chrome.debugger not present' };
  const target = { tabId };
  let attached = false;
  try {
    await chrome.debugger.attach(target, '1.3');
    attached = true;
    const res = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
      expression: code,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    });
    if (res && res.exceptionDetails) {
      return { available: true, ok: false, error: res.exceptionDetails.text || 'evaluation threw',
               detail: res.exceptionDetails.exception && res.exceptionDetails.exception.description };
    }
    const v = res && res.result ? res.result.value : undefined;
    return { available: true, ok: true, value: v === undefined ? null : v };
  } catch (e) {
    return { available: true, ok: false, error: String(e && e.message || e) };
  } finally {
    if (attached) { try { await chrome.debugger.detach(target); } catch (e) {} }
  }
}

async function execViaUserScripts(tabId, code) {
  if (!chrome.userScripts || typeof chrome.userScripts.execute !== 'function') {
    return { available: false, why: 'chrome.userScripts.execute not present — permission missing, or user scripts not allowed for this extension' };
  }
  try {
    const res = await chrome.userScripts.execute({
      target: { tabId },
      world: 'USER_SCRIPT',
      js: [{ code: 'return (async () => { return (' + code + '); })();' }]
    });
    const r = res && res[0];
    if (r && r.error) return { available: true, ok: false, error: String(r.error) };
    const v = r ? r.result : undefined;
    return { available: true, ok: true, value: v === undefined ? null : v };
  } catch (e) {
    return { available: true, ok: false, error: String(e && e.message || e) };
  }
}

// Connect to MQTT broker with LWT
function connect() {
  console.log('[MQTT] Connecting to', MQTT_URL);

  client = mqtt.connect(MQTT_URL, {
    clientId: 'claude-browser-' + Date.now(),
    keepalive: 15, // 15 seconds - LWT triggers after ~22 sec if no ping
    reconnectPeriod: 5000, // Reconnect every 5 seconds
    will: {
      topic: TOPICS.status,
      payload: JSON.stringify({ status: 'offline', timestamp: Date.now(), version: VERSION }),
      qos: 0,
      retain: true
    }
  });

  client.on('connect', () => {
    console.log('[MQTT] Connected!');
    isConnected = true;
    connectedAt = Date.now(); // Track connection time
    updateBadge(true);

    // Subscribe to command topic
    client.subscribe(TOPICS.command, (err) => {
      if (err) console.error('[MQTT] Subscribe error:', err);
      else console.log('[MQTT] Subscribed to', TOPICS.command);
    });

    // Publish "online" status (retained) - overrides LWT "offline"
    client.publish(TOPICS.status, JSON.stringify({
      status: 'online',
      timestamp: Date.now(),
      version: VERSION
    }), { retain: true });
  });

  client.on('message', (topic, message) => {
    console.log('[MQTT] Received:', topic);
    try {
      const command = JSON.parse(message.toString());

      // Ignore stale retained messages (older than our connection)
      if (command.ts && command.ts < connectedAt) {
        console.log('[MQTT] Ignoring stale message (ts:', command.ts, '< connected:', connectedAt, ')');
        return;
      }

      handleCommand(topic, command);
    } catch (e) {
      handleCommand(topic, message.toString());
    }
  });

  client.on('close', () => {
    console.log('[MQTT] Disconnected');
    isConnected = false;
    updateBadge(false);
  });

  client.on('error', (err) => {
    console.error('[MQTT] Error:', err);
  });
}

// Publish message (with optional retain)
function publish(topic, message, retain = false) {
  if (client && isConnected) {
    const payload = typeof message === 'string' ? message : JSON.stringify(message);
    client.publish(topic, payload, { retain });
    console.log('[MQTT] Published to', topic, retain ? '(retained)' : '');
  }
}

// Update extension badge and storage
async function updateBadge(connected) {
  chrome.storage.local.set({ mqttConnected: connected });
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const onGemini = tab && tab.url && tab.url.includes('gemini.google.com');
    chrome.action.setBadgeText({ text: VERSION }); // Always show full version "2.0.5"
    if (onGemini && connected) {
      chrome.action.setBadgeBackgroundColor({ color: '#22c55e' }); // green
    } else {
      chrome.action.setBadgeBackgroundColor({ color: '#ef4444' }); // red
    }
  } catch (e) {
    chrome.action.setBadgeText({ text: VERSION });
    chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
  }
}

// Broadcast to sidepanel via storage
async function broadcastLog(type, data) {
  try {
    const stored = await chrome.storage.local.get('logs');
    const logs = stored.logs || [];
    logs.push({ type, data, time: Date.now() });
    if (logs.length > 50) logs.shift();
    await chrome.storage.local.set({ logs });
  } catch (e) {
    console.error('[Log] Error:', e);
  }
}

// Handle commands from Claude Code
async function handleCommand(topic, command) {
  console.log('[Claude] Command:', command);
  await broadcastLog('cmd', command);

  let result;
  // NOTE(nexus 2026-07-31): `tab` must be declared OUTSIDE the try block.
  // It was declared with `let` inside try (was line 464) but read at the end of the
  // function (`tabId: tab?.id`) which sits AFTER the catch — a different block scope.
  // That threw `ReferenceError: tab is not defined` *outside* the try/catch, so it was
  // never caught and `publish(TOPICS.response, ...)` at the bottom never ran.
  // `?.` does not help: optional chaining guards null/undefined *values*, not an
  // unresolved *binding*. Every MQTT command that fell through to the second switch
  // (get_url, get_text, screenshot, execute, select_model, chat, ...) went silent.
  // The side panel never hit this — it publishes through chrome.runtime.onMessage
  // ('publish_result'), a completely separate path.
  let tab;

  try {
    // === TAB MANAGEMENT ACTIONS (don't require existing Gemini tab) ===
    switch (command.action) {
      case 'transcribe': {
        // All-in-one: create new tab + wait + send transcribe prompt
        const videoUrl = command.url || command.video;
        if (!videoUrl) {
          result = { error: 'url or video parameter required' };
          publish(TOPICS.response, { ...result, id: command.id, action: command.action });
          return;
        }

        // 1. Create new Gemini tab
        const transcribeTab = await chrome.tabs.create({
          url: 'https://gemini.google.com/app',
          active: true
        });

        // 2. Wait for page to load
        await new Promise(resolve => setTimeout(resolve, 3000));

        // 3. Send chat prompt
        const prompt = command.prompt || `Transcribe this YouTube video with timestamps:

${videoUrl}

Format:

[00:00]
Text spoken here.

[01:00]
Next section.

Use double newlines between timestamps!`;

        await chrome.scripting.executeScript({
          target: { tabId: transcribeTab.id },
          func: (text) => {
            const selectors = [
              'rich-textarea .ql-editor',
              'rich-textarea [contenteditable="true"]',
              '.ql-editor[contenteditable="true"]',
              '[contenteditable="true"]'
            ];
            for (const sel of selectors) {
              const el = document.querySelector(sel);
              if (el) {
                el.focus();
                el.innerHTML = text.replace(/\n/g, '<br>');
                el.dispatchEvent(new Event('input', { bubbles: true }));
                setTimeout(() => {
                  const sendBtn = document.querySelector('button[aria-label*="Send"], button.send-button, button[class*="send"]');
                  if (sendBtn) sendBtn.click();
                }, 500);
                return { success: true };
              }
            }
            return { error: 'Input not found' };
          },
          args: [prompt]
        });

        result = { success: true, tabId: transcribeTab.id, video: videoUrl };
        publish(TOPICS.response, { ...result, id: command.id, action: command.action });
        return;
      }

      case 'create_tab': {
        // Create new Gemini tab and return its ID
        const createdTab = await chrome.tabs.create({
          url: command.url || 'https://gemini.google.com/app',
          active: command.active !== false  // default: make active
        });
        result = {
          tabId: createdTab.id,
          url: createdTab.pendingUrl || createdTab.url,
          success: true
        };
        publish(TOPICS.response, { ...result, id: command.id, action: command.action });
        return;
      }

      case 'list_tabs':
        // List all Gemini tabs
        const geminiTabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
        result = {
          tabs: geminiTabs.map(t => ({
            id: t.id,
            title: t.title,
            url: t.url,
            active: t.active,
            windowId: t.windowId
          })),
          count: geminiTabs.length,
          success: true
        };
        publish(TOPICS.response, { ...result, id: command.id, action: command.action });
        return;

      case 'new_tab': {
        // Create a new Gemini tab
        const url = command.url || 'https://gemini.google.com/app';
        const tab = await chrome.tabs.create({ url, active: true });
        result = {
          success: true,
          tabId: tab.id,
          url,
          message: 'New tab created'
        };
        publish(TOPICS.response, { ...result, id: command.id, action: command.action });
        return;
      }

      case 'focus_tab':
        // Focus a specific tab
        if (!command.tabId) throw new Error('tabId required for focus_tab');
        await chrome.tabs.update(command.tabId, { active: true });
        const focusedTab = await chrome.tabs.get(command.tabId);
        await chrome.windows.update(focusedTab.windowId, { focused: true });
        result = { success: true, tabId: command.tabId };
        publish(TOPICS.response, { ...result, id: command.id, action: command.action });
        return;

      case 'inject_badge':
        // DEBUG: Inject badge into specific tab
        if (!command.tabId) throw new Error('tabId required');
        await chrome.scripting.executeScript({
          target: { tabId: command.tabId },
          func: (id, msg) => {
            let badge = document.getElementById('claude-tab-badge');
            if (!badge) {
              badge = document.createElement('div');
              badge.id = 'claude-tab-badge';
              badge.style.cssText = 'position:fixed;top:10px;right:10px;background:#22c55e;color:white;padding:12px 20px;border-radius:8px;font-family:monospace;font-size:16px;font-weight:bold;z-index:99999;box-shadow:0 4px 12px rgba(0,0,0,0.4);';
              document.body.appendChild(badge);
            }
            badge.textContent = 'TAB ' + id + (msg ? ': ' + msg : '');
          },
          args: [command.tabId, command.text || '']
        });
        result = { success: true, tabId: command.tabId, injected: true };
        publish(TOPICS.response, { ...result, id: command.id, action: command.action });
        return;

      case 'inject_response_actions':
        // Inject custom buttons after the last button in each response
        if (!command.tabId) throw new Error('tabId required');
        result = await chrome.scripting.executeScript({
          target: { tabId: command.tabId },
          func: (actions) => {
            let injected = 0;
            const debug = [];

            // Find all model-response elements
            const modelResponses = document.querySelectorAll('model-response');
            debug.push('Found ' + modelResponses.length + ' model-responses');

            modelResponses.forEach((modelResponse, index) => {
              // Skip if already injected
              if (modelResponse.querySelector('.claude-response-actions')) return;

              // Find ALL buttons, get the last few (action bar is at bottom)
              const allButtons = Array.from(modelResponse.querySelectorAll('button'));
              debug.push('Response ' + index + ': ' + allButtons.length + ' buttons');

              if (allButtons.length < 3) return;

              // Last button should be the ⋮ menu
              const lastBtn = allButtons[allButtons.length - 1];
              const actionBar = lastBtn.parentElement;

              // Create custom buttons container
              const customContainer = document.createElement('div');
              customContainer.className = 'claude-response-actions';
              customContainer.style.cssText = 'display:inline-flex;gap:8px;margin-left:12px;align-items:center;';

              actions.forEach(action => {
                const btn = document.createElement('button');
                btn.textContent = action.label;
                btn.title = action.title || action.label;
                btn.style.cssText = 'background:transparent;border:none;color:#9aa0a6;cursor:pointer;font-size:16px;padding:4px;opacity:0.7;transition:opacity 0.2s;';
                btn.onmouseenter = () => btn.style.opacity = '1';
                btn.onmouseleave = () => btn.style.opacity = '0.7';
                btn.onclick = () => {
                  const msgContent = modelResponse.querySelector('MESSAGE-CONTENT, message-content');
                  window.postMessage({
                    type: 'claude-response-action',
                    action: action.id,
                    responseIndex: index,
                    text: msgContent?.innerText?.substring(0, 500) || ''
                  }, '*');
                };
                customContainer.appendChild(btn);
              });

              // Insert after the last button
              lastBtn.after(customContainer);
              injected++;
              debug.push('Response ' + index + ': injected');
            });

            return { success: true, injected, total: modelResponses.length, debug };
          },
          args: [command.actions || [
            { id: 'save', label: '💾', title: 'Save response' },
            { id: 'copy', label: '📋', title: 'Copy to clipboard' }
          ]]
        });
        result = result[0]?.result;
        publish(TOPICS.response, { ...result, id: command.id, action: command.action });
        return;

      case 'auto_inject_start':
        // Start auto-injection loop using MutationObserver
        if (!command.tabId) throw new Error('tabId required');
        result = await chrome.scripting.executeScript({
          target: { tabId: command.tabId },
          func: (actions) => {
            // Don't start twice
            if (window._claudeAutoInject) return { already: true };

            const injectButtons = () => {
              const modelResponses = document.querySelectorAll('model-response');
              let injected = 0;

              modelResponses.forEach((modelResponse, index) => {
                if (modelResponse.querySelector('.claude-response-actions')) return;

                const allButtons = Array.from(modelResponse.querySelectorAll('button'));
                if (allButtons.length < 3) return;

                const lastBtn = allButtons[allButtons.length - 1];

                const container = document.createElement('div');
                container.className = 'claude-response-actions';
                container.style.cssText = 'display:inline-flex;gap:8px;margin-left:12px;align-items:center;';

                actions.forEach(action => {
                  const btn = document.createElement('button');
                  btn.textContent = action.label;
                  btn.title = action.title || action.label;
                  btn.style.cssText = 'background:transparent;border:none;color:#9aa0a6;cursor:pointer;font-size:16px;padding:4px;opacity:0.7;transition:opacity 0.2s;';
                  btn.onmouseenter = () => btn.style.opacity = '1';
                  btn.onmouseleave = () => btn.style.opacity = '0.7';
                  btn.onclick = () => {
                    const msgContent = modelResponse.querySelector('MESSAGE-CONTENT, message-content');
                    window.postMessage({
                      type: 'claude-response-action',
                      action: action.id,
                      responseIndex: index,
                      text: msgContent?.innerText?.substring(0, 500) || ''
                    }, '*');
                  };
                  container.appendChild(btn);
                });

                lastBtn.after(container);
                injected++;
              });

              return injected;
            };

            // Initial inject
            const initial = injectButtons();

            // Watch for new responses
            const observer = new MutationObserver(() => {
              injectButtons();
            });

            observer.observe(document.body, {
              childList: true,
              subtree: true
            });

            window._claudeAutoInject = { observer, actions };
            return { started: true, initial };
          },
          args: [command.actions || [
            { id: 'save', label: '💾', title: 'Save' },
            { id: 'learn', label: '📚', title: 'Learn' }
          ]]
        });
        result = result[0]?.result;
        publish(TOPICS.response, { ...result, id: command.id, action: command.action });
        return;

      case 'auto_inject_stop':
        // Stop auto-injection
        if (!command.tabId) throw new Error('tabId required');
        result = await chrome.scripting.executeScript({
          target: { tabId: command.tabId },
          func: () => {
            if (window._claudeAutoInject) {
              window._claudeAutoInject.observer.disconnect();
              delete window._claudeAutoInject;
              return { stopped: true };
            }
            return { notRunning: true };
          }
        });
        result = result[0]?.result;
        publish(TOPICS.response, { ...result, id: command.id, action: command.action });
        return;
    }

    // === RESOLVE TARGET TAB ===
    // (`let tab` moved to the top of the function — see NOTE there)
    if (command.tabId) {
      // Use specific tab if provided - simple and direct
      tab = await chrome.tabs.get(command.tabId);
      if (!tab) throw new Error('Tab not found: ' + command.tabId);
      console.log('[Tab] Using specific tab:', command.tabId, tab.url);
      // INJECT TABID INTO PAGE FOR DEBUGGING
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (id) => {
          let badge = document.getElementById('claude-tab-badge');
          if (!badge) {
            badge = document.createElement('div');
            badge.id = 'claude-tab-badge';
            badge.style.cssText = 'position:fixed;top:10px;right:10px;background:#22c55e;color:white;padding:8px 16px;border-radius:8px;font-family:monospace;font-size:14px;z-index:99999;box-shadow:0 2px 8px rgba(0,0,0,0.3);';
            document.body.appendChild(badge);
          }
          badge.textContent = 'TAB: ' + id;
          badge.style.animation = 'none';
          badge.offsetHeight; // Trigger reflow
          badge.style.animation = 'pulse 0.5s';
        },
        args: [tab.id]
      });
    } else if (command.tabId || (command.tab && command.tab !== 'messenger')) {
      // Any site, not just Gemini. Two selectors:
      //   {"tabId": 123}        exact tab, from list_tabs
      //   {"tab": "example.com"} substring of the URL, most recently used wins
      //   {"tab": "active"}      whatever the human is looking at
      // Host access is already `<all_urls>`, so chrome.scripting reaches these.
      if (command.tabId) {
        tab = await chrome.tabs.get(Number(command.tabId));
      } else if (command.tab === 'active') {
        [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      } else {
        const all = await chrome.tabs.query({});
        const hits = all.filter(t => (t.url || '').includes(command.tab));
        hits.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
        tab = hits[0];
      }
      // Fail loudly. Falling back to "some other tab" would run the caller's code
      // somewhere they did not ask for, which is worse than not running it.
      if (!tab) throw new Error('No tab matches ' + JSON.stringify(command.tabId || command.tab));
    } else if (command.tab === 'messenger' || MESSENGER_ACTIONS.has(command.action)) {
      // `command.tab` lets a generic action (execute, get_html, screenshot…) run
      // against Messenger instead of Gemini. Without it every non-Messenger action
      // is pinned to a Gemini tab, so there was no way to inspect the Messenger DOM
      // — which is exactly what is needed to fix a stale Messenger selector.
      // Find most recently active Messenger tab
      const messengerTabs = await chrome.tabs.query({
        url: ['https://www.facebook.com/messages/*', 'https://www.messenger.com/*']
      });
      if (messengerTabs.length > 0) {
        messengerTabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
        tab = messengerTabs[0];
      }
      if (!tab) {
        [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      }
    } else {
      // Find most recently active Gemini tab
      const geminiTabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
      if (geminiTabs.length > 0) {
        // Sort by lastAccessed (most recent first)
        geminiTabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
        tab = geminiTabs[0];
      }
      if (!tab) {
        [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      }
    }

    if (!tab) throw new Error('No tab found');

    const explicitTab = !!(command.tabId || (command.tab && command.tab !== 'messenger'));
    if (explicitTab) {
      // The caller named the tab. Do not second-guess which site it should be —
      // that check exists to stop an *implicit* Gemini lookup landing elsewhere.
    } else if (command.tab === 'messenger' || MESSENGER_ACTIONS.has(command.action)) {
      if (!tab.url?.includes('facebook.com/messages') && !tab.url?.includes('messenger.com')) {
        throw new Error('Tab is not Messenger. Please open facebook.com/messages or messenger.com');
      }
    } else if (!tab.url?.includes('gemini.google.com')) {
      throw new Error('Tab is not Gemini. Please open gemini.google.com or use create_tab');
    }

    // === GEMINI TAB ACTIONS ===
    switch (command.action) {
      case 'get_html':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => document.documentElement.outerHTML
        });
        result = { html: result[0]?.result?.substring(0, 50000) };
        break;

      case 'get_text':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => document.body.innerText
        });
        result = { text: result[0]?.result };
        break;

      case 'get_url':
        result = { url: tab.url, title: tab.title };
        break;

      case 'get_state':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => {
            // Gemini State Detector
            const isLoading = () => {
              // Only check actual progress spinner, NOT avatar animation (always visible)
              const spinner = document.querySelector('mat-mdc-progress-spinner.mdc-circular-progress--indeterminate');
              if (spinner) {
                const rect = spinner.getBoundingClientRect();
                // Must be in response area (not in sidebar/header)
                if (rect.top > 100 && rect.top < window.innerHeight && rect.bottom > 0) return true;
              }
              // Also check for streaming indicator (text being typed)
              const streaming = document.querySelector('.streaming-indicator, [data-streaming="true"]');
              if (streaming) return true;
              return false;
            };

            const getActiveTool = () => {
              if (document.querySelector('img.youtube-icon')) return 'youtube';
              if (document.querySelector('img.tool-logo[src*="youtube"]')) return 'youtube';
              if (document.querySelector('img.tool-logo[src*="search"]')) return 'search';
              if (document.querySelector('img.tool-logo[src*="maps"]')) return 'maps';
              return null;
            };

            return {
              loading: isLoading(),
              tool: getActiveTool(),
              responseCount: document.querySelectorAll('MESSAGE-CONTENT').length,
              timestamp: Date.now()
            };
          }
        });
        result = result[0]?.result;
        // Auto-publish state to dedicated topic
        publish(TOPICS.state, result, false);
        break;

      // DOM exploration that survives a strict CSP. `execute` needs eval and dies on
      // any site without 'unsafe-eval' (chatgpt.com, news.ycombinator.com), but an
      // action's own `func` is compiled by Chrome, never eval'd — so this works
      // everywhere `execute` cannot, which is exactly when you most need to look
      // around before writing a selector.
      case 'query': {
        const selector = command.selector || '*';
        const limit = typeof command.limit === 'number' ? command.limit : 20;
        const attrs = Array.isArray(command.attrs) ? command.attrs : [];
        const textLen = typeof command.text_len === 'number' ? command.text_len : 80;
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: (selector, limit, attrs, textLen) => {
            let nodes;
            try {
              nodes = Array.from(document.querySelectorAll(selector));
            } catch (e) {
              return { error: 'bad selector: ' + String(e && e.message || e), selector };
            }
            return {
              selector,
              total: nodes.length,          // total, not just what fits in `limit`
              shown: Math.min(nodes.length, limit),
              nodes: nodes.slice(0, limit).map((el, i) => {
                const o = {
                  i,
                  tag: el.tagName.toLowerCase(),
                  text: (el.innerText || el.textContent || '').trim().slice(0, textLen)
                };
                const cls = typeof el.className === 'string' ? el.className : '';
                if (cls) o.class = cls.slice(0, 60);
                if (el.id) o.id = el.id;
                for (const a of attrs) {
                  const v = el.getAttribute(a);
                  if (v !== null) o[a] = String(v).slice(0, 80);
                }
                const r = el.getBoundingClientRect();
                if (r.width || r.height) o.box = [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
                return o;
              })
            };
          },
          args: [selector, limit, attrs, textLen]
        });
        result = result[0]?.result ?? { error: 'no result' };
        break;
      }

      // ── ChatGPT ──────────────────────────────────────────────────────────
      // Separate verbs rather than teaching `chat`/`get_response` a second site:
      // those are load-bearing for Gemini and this is a different DOM entirely.
      // Everything here runs through a compiled `func`, never eval, because
      // chatgpt.com's CSP has no 'unsafe-eval' — the same wall `execute` hits.
      // Composer is `#prompt-textarea`, a ProseMirror contenteditable, so the text
      // has to be inserted the way a human would: focus, then execCommand, so the
      // editor's own input handling runs. Assigning textContent leaves ChatGPT
      // believing the box is still empty and the send button stays hidden.
      case 'gpt_chat': {
        const text = command.text || '';
        if (!text) { result = { error: 'text required' }; break; }
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: async (text) => {
            const box = document.querySelector('#prompt-textarea, [contenteditable="true"][role="textbox"]');
            if (!box) return { error: 'composer not found' };
            box.focus();
            const ok = document.execCommand('insertText', false, text);
            if (!ok) {
              box.textContent = text;
              box.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
            }
            await new Promise(r => setTimeout(r, 350));
            const typed = (box.innerText || '').trim();
            if (!typed) return { error: 'text did not land in the composer', usedExecCommand: ok };

            // Prefer the button when it appears — Enter is a fallback because some
            // layouts treat it as newline.
            const btn = document.querySelector('#composer-submit-button, [data-testid="send-button"], [data-testid="composer-send-button"]');
            let how;
            if (btn && !btn.disabled) { btn.click(); how = 'button'; }
            else {
              for (const type of ['keydown', 'keypress', 'keyup']) {
                box.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
              }
              how = 'enter';
            }
            await new Promise(r => setTimeout(r, 600));
            return { sent: true, how, typed: typed.slice(0, 60), composerNowEmpty: !(box.innerText || '').trim() };
          },
          args: [text]
        });
        result = result[0]?.result ?? { error: 'no result' };
        break;
      }

      case 'gpt_state':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: () => {
            const msgs = document.querySelectorAll('[data-message-author-role]');
            // A stop button is the honest signal that generation is still running —
            // "the last message is short" is not.
            const stop = document.querySelector('[data-testid="stop-button"], button[aria-label*="Stop"]');
            return { messages: msgs.length, generating: !!stop };
          }
        });
        result = result[0]?.result ?? { error: 'no result' };
        break;

      // Stop a run that is not going anywhere. Reports whether the button was
      // there at all, so "nothing happened" and "there was nothing to stop" stay
      // distinguishable.
      // Block until the answer is finished, instead of making the caller poll.
      // Timeout is required in spirit: a wait with no deadline turns one stuck run
      // into a stuck caller. On timeout it returns what it has *and says so* —
      // a partial answer labelled complete is the failure this is meant to avoid.
      case 'gpt_wait': {
        const timeoutMs = typeof command.timeout === 'number' ? command.timeout : 120000;
        const started = Date.now();
        let last = null;
        while (Date.now() - started < timeoutMs) {
          const probe = (await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            world: 'MAIN',
            func: () => {
              const all = Array.from(document.querySelectorAll('[data-message-author-role="assistant"]'));
              const el = all[all.length - 1];
              const stop = document.querySelector('[data-testid="stop-button"], button[aria-label*="Stop"]');
              return { generating: !!stop, text: el ? (el.innerText || '').trim() : '', messages: document.querySelectorAll('[data-message-author-role]').length };
            }
          }))[0]?.result;
          last = probe;
          // Finished means: not generating AND there is something to show. Either
          // alone is a gate that fires on an empty screen.
          if (probe && !probe.generating && probe.text) {
            result = { done: true, waited_ms: Date.now() - started, length: probe.text.length, text: probe.text };
            // Opt-in, not automatic: the archive listener turns every `answer` into
            // a file, so publishing on each call would fill the vault with partials
            // and duplicates. `archive:true` says "this one is the finished answer".
            if (command.archive) {
              publish(TOPICS.answer, { answer: probe.text, source: 'chatgpt', timestamp: Date.now() }, true);
              result.archived = true;
            }
            break;
          }
          await new Promise(r => setTimeout(r, 1500));
        }
        if (!result || result.done !== true) {
          result = {
            done: false,
            timed_out: true,
            waited_ms: Date.now() - started,
            still_generating: !!(last && last.generating),
            partial: last ? last.text : '',
            length: last ? last.text.length : 0
          };
        }
        break;
      }

      case 'gpt_stop':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: () => {
            const b = document.querySelector('[data-testid="stop-button"], button[aria-label*="Stop"]');
            if (!b) return { stopped: false, why: 'no stop button — nothing was generating' };
            b.click();
            return { stopped: true };
          }
        });
        result = result[0]?.result ?? { error: 'no result' };
        break;

      case 'gpt_response':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: () => {
            const all = Array.from(document.querySelectorAll('[data-message-author-role="assistant"]'));
            if (!all.length) return { error: 'no assistant message yet', messages: document.querySelectorAll('[data-message-author-role]').length };
            const last = all[all.length - 1];
            const stop = document.querySelector('[data-testid="stop-button"], button[aria-label*="Stop"]');
            return {
              index: all.length - 1,
              generating: !!stop,          // report it; do not pretend a partial answer is final
              text: (last.innerText || '').trim(),
              length: (last.innerText || '').trim().length
            };
          }
        });
        result = result[0]?.result ?? { error: 'no result' };
        // Refuse to archive a half-written answer. Silently archiving the partial
        // would be the worst outcome: a file that looks complete and is not.
        if (command.archive && result && result.text) {
          if (result.generating) {
            result.archived = false;
            result.archive_skipped = 'still generating — call gpt_wait, or retry when done';
          } else {
            publish(TOPICS.answer, { answer: result.text, source: 'chatgpt', timestamp: Date.now() }, true);
            result.archived = true;
          }
        }
        break;

      // Anything, from anywhere, into the archive. `gpt_wait --archive` covers
      // ChatGPT and the Gemini path publishes on its own, but a page that neither
      // of those understands (a docs page, an HN thread) still has text worth
      // keeping — this is the seam for it, and it needs no site-specific code.
      case 'to_oracle': {
        const text = command.text;
        if (!text || !String(text).trim()) { result = { error: 'text required' }; break; }
        publish(TOPICS.answer, {
          answer: String(text),
          source: command.source || 'manual',
          url: command.url || tab.url || '',
          timestamp: Date.now()
        }, true);
        result = { archived: true, source: command.source || 'manual', length: String(text).length };
        break;
      }

      // The old version returned only `src`/`<source>`, which is empty on every
      // MSE player — Facebook, YouTube, most modern video — and an empty string
      // reads as "no video here" when there are two playing on screen. Report what
      // is actually knowable: the poster (a normal URL), the media dimensions, how
      // the bytes arrive, and whether a frame can be grabbed.
      case 'get_videos':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: () => Array.from(document.querySelectorAll('video')).map((v, i) => {
            const src = v.src || v.currentSrc || '';
            let delivery = 'none';
            if (v.srcObject) delivery = 'srcObject';
            else if (src.startsWith('blob:')) delivery = 'mse-or-blob';   // no downloadable URL
            else if (src) delivery = 'direct-url';
            return {
              index: i,
              delivery,
              src,                                   // '' is normal for MSE — not an error
              sources: Array.from(v.querySelectorAll('source')).map(s => s.src),
              poster: v.poster || '',                // usually a plain CDN URL, fetchable
              duration: Number.isFinite(v.duration) ? Math.round(v.duration * 10) / 10 : null,
              currentTime: Math.round(v.currentTime * 10) / 10,
              width: v.videoWidth, height: v.videoHeight,
              paused: v.paused, muted: v.muted,
              readyState: v.readyState,              // >=2 means a frame can be captured
              canGrabFrame: v.readyState >= 2 && v.videoWidth > 0
            };
          })
        });
        result = { count: (result[0]?.result || []).length, videos: result[0]?.result };
        break;

      // A still out of a playing video. MSE means there is no file to download,
      // but the decoded frame is right there in the element, and canvas can read
      // it — the same trick that got Gemini's images out from behind a blob URL.
      // Cross-origin video taints the canvas; that throws, and it is reported.
      // MSE means there is no file to download. What is still possible is recording
      // the player's own output: captureStream() taps the decoded stream and
      // MediaRecorder writes it to a webm. It runs in real time — asking for 10
      // seconds costs 10 seconds — so the deadline is the caller's, not a guess.
      // Not a download of the original file: it is a re-encode of what played,
      // at whatever size the element is playing, and only what plays while we watch.
      // Ask the downloads API what actually happened. "I called download()" and
      // "a file exists" are different claims, and the first one is what the last
      // attempt reported while nothing landed on disk.
      // What this extension can actually do right now, asked of the runtime rather
      // than inferred from the manifest. A permission in the manifest is a request;
      // whether the API object exists is the answer.
      case 'caps': {
        const m = chrome.runtime.getManifest();
        result = {
          version: m.version,
          permissions: m.permissions,
          userScripts: {
            present: typeof chrome.userScripts !== 'undefined',
            keys: typeof chrome.userScripts !== 'undefined' ? Object.keys(chrome.userScripts) : [],
            hasExecute: !!(chrome.userScripts && typeof chrome.userScripts.execute === 'function')
          },
          debugger: typeof chrome.debugger !== 'undefined',
          downloads: typeof chrome.downloads !== 'undefined',
          scripting: typeof chrome.scripting !== 'undefined'
        };
        break;
      }

      // Downloads left at in_progress with all bytes received block later ones.
      // Cancel + erase clears the queue; both are reported per id so a partial
      // cleanup is visible instead of looking like a clean sweep.
      case 'download_cleanup': {
        const stuck = (await chrome.downloads.search({ state: 'in_progress' }));
        const done = [];
        for (const d of stuck) {
          const row = { id: d.id, bytes: d.bytesReceived };
          try { await chrome.downloads.cancel(d.id); row.cancelled = true; }
          catch (e) { row.cancelled = false; row.error = String(e && e.message || e); }
          try { await chrome.downloads.erase({ id: d.id }); row.erased = true; }
          catch (e) { row.erased = false; }
          done.push(row);
        }
        result = { found: stuck.length, cleared: done };
        break;
      }

      case 'download_status': {
        // NOT `command.id` — the client stamps every command with an `id` for
        // correlation, so reading it here turned "list recent downloads" into
        // downloads.search({id: NaN}) and threw. A parameter name shared with the
        // envelope is a collision waiting to happen.
        const items = await chrome.downloads.search(
          command.download_id ? { id: Number(command.download_id) } : { limit: 8, orderBy: ['-startTime'] }
        );
        result = { count: items.length, items: items.map(d => ({
          id: d.id, filename: d.filename, state: d.state, error: d.error,
          // `danger` and `paused` are why a download can sit at bytes == total
          // with no filename: fully received, waiting on a decision.
          danger: d.danger, paused: d.paused, canResume: d.canResume,
          bytes: d.bytesReceived, total: d.totalBytes, exists: d.exists,
          mime: d.mime, url: (d.url||'').slice(0,30)
        })) };
        break;
      }

      // One shot: a URL in, a file on disk out. Opens (or reuses) a tab, waits for
      // load, picks the biggest video that has actually decoded a frame, then
      // records and saves. Every step that can silently do nothing reports what it
      // saw — an empty result here would otherwise be indistinguishable from
      // "that page has no video".
      case 'capture_url': {
        const url = command.url;
        if (!url) { result = { error: 'url required' }; break; }
        const seconds = Math.min(typeof command.seconds === 'number' ? command.seconds : 10, 60);
        const settle = typeof command.settle === 'number' ? command.settle : 6000;
        const steps = [];

        const existing = (await chrome.tabs.query({})).find(t => t.url === url);
        let target = existing;
        if (target) { steps.push('reused tab ' + target.id); }
        else {
          target = await chrome.tabs.create({ url, active: true });
          steps.push('opened tab ' + target.id);
          await navigateAndWait(target.id, url, 30000).catch(e => steps.push('load wait: ' + e.message));
        }
        await chrome.tabs.update(target.id, { active: true });
        try { await chrome.windows.update(target.windowId, { focused: true }); } catch (e) {}
        // Give the player time to attach a source; readyState is the gate, not a hope.
        await new Promise(r => setTimeout(r, settle));

        const pick = (await chrome.scripting.executeScript({
          target: { tabId: target.id }, world: 'MAIN',
          func: () => {
            const vs = Array.from(document.querySelectorAll('video'));
            const ready = vs.map((v, i) => ({ i, w: v.videoWidth, h: v.videoHeight, rs: v.readyState, dur: v.duration }))
                            .filter(x => x.rs >= 2 && x.w > 0);
            ready.sort((a, b) => (b.w * b.h) - (a.w * a.h));
            return { videos: vs.length, ready: ready.length, chosen: ready[0] || null, all: ready.slice(0, 5) };
          }
        }))[0]?.result;
        steps.push(`videos=${pick?.videos} ready=${pick?.ready}`);
        if (!pick || !pick.chosen) {
          result = { error: 'no playable video on that page', url, steps, detail: pick };
          break;
        }

        const rec = await recordTabVideo(target.id, pick.chosen.i, seconds, true, command.name || null);
        result = { url, steps, chose: pick.chosen, recording: rec };
        break;
      }

      case 'record_video': {
        const idx = typeof command.index === 'number' ? command.index : 0;
        const seconds = Math.min(typeof command.seconds === 'number' ? command.seconds : 8, 60);
        result = await recordTabVideo(tab.id, idx, seconds, !!command.save, command.name || null);
        break;
      }

      case 'grab_frame': {
        const idx = typeof command.index === 'number' ? command.index : 0;
        const mime = command.format === 'png' ? 'image/png' : 'image/jpeg';
        const quality = typeof command.quality === 'number' ? command.quality : 0.92;
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: (idx, mime, quality) => {
            const v = document.querySelectorAll('video')[idx];
            if (!v) return { error: 'no video at index ' + idx };
            if (v.readyState < 2) return { error: 'no frame decoded yet', readyState: v.readyState };
            try {
              const c = document.createElement('canvas');
              c.width = v.videoWidth; c.height = v.videoHeight;
              c.getContext('2d').drawImage(v, 0, 0);
              return {
                index: idx, at: Math.round(v.currentTime * 10) / 10,
                width: c.width, height: c.height,
                dataUrl: c.toDataURL(mime, quality)
              };
            } catch (e) {
              return { error: String(e && e.message || e), hint: 'canvas tainted — video served cross-origin without CORS' };
            }
          },
          args: [idx, mime, quality]
        });
        result = result[0]?.result ?? { error: 'no result' };
        break;
      }

      // Gemini's generated images live behind `blob:` URLs, and fetching one from
      // the page fails — measured 2026-08-01: "Failed to fetch", the URL is already
      // revoked by the time we ask. The image is decoded in the DOM though, so draw
      // it to a canvas and export from there. Same-origin blobs do not taint it.
      // Defaults to JPEG because a 1024x559 PNG came back at 1.58 MB over MQTT.
      case 'get_images': {
        const mime = command.format === 'png' ? 'image/png' : 'image/jpeg';
        const quality = typeof command.quality === 'number' ? command.quality : 0.92;
        const withData = command.data !== false;
        const minWidth = typeof command.min_width === 'number' ? command.min_width : 200;
        const scope = command.scope === 'all' ? 'all' : 'last';

        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: (mime, quality, withData, minWidth, scope) => {
            const responses = Array.from(document.querySelectorAll('model-response'));
            const roots = scope === 'all' || responses.length === 0
              ? [document]
              : [responses[responses.length - 1]];
            const seen = new Set();
            const imgs = [];
            for (const root of roots) {
              for (const img of root.querySelectorAll('img')) {
                const src = img.currentSrc || img.src || '';
                if (!src || seen.has(src)) continue;
                if (img.naturalWidth < minWidth) continue;   // skip icons/avatars
                seen.add(src);
                imgs.push(img);
              }
            }
            return imgs.map((img, i) => {
              const out = {
                index: i,
                width: img.naturalWidth,
                height: img.naturalHeight,
                alt: (img.alt || '').slice(0, 80),
                src_kind: img.src.startsWith('blob:') ? 'blob' : 'url'
              };
              if (!withData) return out;
              try {
                const c = document.createElement('canvas');
                c.width = img.naturalWidth;
                c.height = img.naturalHeight;
                c.getContext('2d').drawImage(img, 0, 0);
                out.dataUrl = c.toDataURL(mime, quality);
                out.bytes = out.dataUrl.length;
              } catch (e) {
                // A tainted canvas throws here; say which image and why rather than
                // dropping it from the list, which would read as "there was no image".
                out.error = String(e && e.message || e);
              }
              return out;
            });
          },
          args: [mime, quality, withData, minWidth, scope]
        });
        const images = result[0]?.result ?? [];
        result = { count: images.length, format: mime, scope, images };
        break;
      }

      case 'click':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (sel) => {
            const el = document.querySelector(sel);
            if (el) { el.click(); return { success: true }; }
            return { error: 'Not found' };
          },
          args: [command.selector]
        });
        result = result[0]?.result;
        break;

      case 'clickText':
        // Click element by text content (case-insensitive, partial match)
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (searchText, exactMatch) => {
            const text = searchText.toLowerCase();
            const clickable = document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], a, [onclick], [tabindex]');
            for (const el of clickable) {
              const elText = el.textContent?.trim().toLowerCase() || '';
              const matches = exactMatch ? elText === text : elText.includes(text);
              if (matches) {
                el.click();
                return { success: true, text: el.textContent?.trim().substring(0, 50), tag: el.tagName };
              }
            }
            return { error: 'No element with text: ' + searchText };
          },
          args: [command.text, command.exact || false]
        });
        result = result[0]?.result;
        break;

      case 'type':
        // Smart default selector for Gemini input
        const typeSelector = command.selector || '[contenteditable="true"], textarea, input[type="text"]';
        const typeText = command.text || '';
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (sel, text) => {
            const el = document.querySelector(sel);
            if (el) {
              el.focus();
              if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
                el.value = text;
                el.dispatchEvent(new Event('input', { bubbles: true }));
              } else if (el.isContentEditable || el.getAttribute('contenteditable')) {
                // Clear existing content and use execCommand for rich editors
                el.innerHTML = '';
                document.execCommand('insertText', false, text);
                el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
              } else {
                el.value = text;
                el.dispatchEvent(new Event('input', { bubbles: true }));
              }
              return { success: true, selector: sel };
            }
            return { error: 'Element not found', selector: sel };
          },
          args: [typeSelector, typeText]
        });
        result = result[0]?.result;
        break;

      case 'find':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (sel) => {
            const els = document.querySelectorAll(sel);
            return { count: els.length, found: els.length > 0 };
          },
          args: [command.selector]
        });
        result = result[0]?.result;
        break;

      case 'key':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (key) => {
            const event = new KeyboardEvent('keydown', { key: key, bubbles: true });
            document.activeElement.dispatchEvent(event);
            return { success: true };
          },
          args: [command.key]
        });
        result = result[0]?.result;
        break;

      case 'wait_response':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (timeout) => {
            return new Promise((resolve) => {
              const startTime = Date.now();
              const getResponses = () => document.querySelectorAll('MESSAGE-CONTENT, message-content, [data-message-id], .model-response-text');
              const initialCount = getResponses().length;
              let lastText = '';
              let stableCount = 0;

              const checkResponse = () => {
                const responses = getResponses();
                if (responses.length > initialCount) {
                  const lastResponse = responses[responses.length - 1];
                  const text = (lastResponse.textContent || lastResponse.innerText || '').trim();

                  if (text === lastText && text.length > 5) {
                    stableCount++;
                    if (stableCount >= 3) {
                      resolve({ answer: text, success: true });
                      return true;
                    }
                  } else {
                    lastText = text;
                    stableCount = 0;
                  }
                }

                if (Date.now() - startTime > timeout) {
                  if (lastText.length > 5) {
                    resolve({ answer: lastText, success: true });
                  } else {
                    resolve({ error: 'Timeout waiting for response' });
                  }
                  return true;
                }
                return false;
              };

              const interval = setInterval(() => {
                if (checkResponse()) clearInterval(interval);
              }, 500);
            });
          },
          args: [command.timeout || 15000]
        });
        result = result[0]?.result;
        if (result?.answer) {
          publish(TOPICS.answer, { answer: result.answer, timestamp: Date.now() }, true);
          await broadcastLog('answer', { answer: result.answer });
          // Store directly for sidebar
          await chrome.storage.local.set({ lastAnswer: result.answer, lastAnswerTime: Date.now() });
        }
        break;

      case 'get_response':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => {
            const selectors = [
              'MESSAGE-CONTENT',     // Gemini uses uppercase custom element
              'message-content',     // fallback lowercase
              '[data-message-id]',
              '.model-response-text',
              '.response-container',
              '.markdown-main-panel'
            ];

            let responses = [];
            for (const sel of selectors) {
              const els = document.querySelectorAll(sel);
              if (els.length > 0) {
                responses = els;
                break;
              }
            }

            if (responses.length === 0) {
              return { error: 'No Gemini responses found on page' };
            }

            const lastResponse = responses[responses.length - 1];
            const text = (lastResponse.textContent || lastResponse.innerText || '').trim();

            if (!text || text.length < 5) {
              return { error: 'Response is empty or too short' };
            }

            return { answer: text, success: true, count: responses.length };
          }
        });
        result = result[0]?.result;
        if (result?.answer) {
          publish(TOPICS.answer, { answer: result.answer, timestamp: Date.now() }, true);
          await broadcastLog('answer', { answer: result.answer });
          // Store directly for sidebar
          await chrome.storage.local.set({ lastAnswer: result.answer, lastAnswerTime: Date.now() });
        }
        break;

      case 'screenshot':
        const dataUrl = await chrome.tabs.captureVisibleTab();
        result = { screenshot: dataUrl };
        break;

      case 'download':
        const dlId = await chrome.downloads.download({
          url: command.url,
          filename: command.filename
        });
        result = { downloadId: dlId };
        break;

      // `world: 'MAIN'` is required. Without it the injected function runs in the
      // extension's isolated world, where MV3's CSP forbids turning a string into
      // code — every execute died with "Evaluating a string as JavaScript violates
      // the Content Security Policy" and, before the tab-scope fix, died silently.
      // MV3 does not let an extension relax its own CSP, so the only way to run
      // caller-supplied code is to leave the isolated world. In MAIN the page's CSP
      // applies instead; report that plainly rather than returning undefined.
      case 'execute':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: async (code) => {
            // Gemini enforces Trusted Types (`require-trusted-types-for 'script'`),
            // so even in MAIN a raw string cannot become code. A policy whose
            // createScript is identity is the sanctioned way through; the page's
            // `trusted-types` directive may still refuse the policy name, which is
            // why the failure is reported instead of swallowed.
            const report = { hasTrustedTypes: !!window.trustedTypes };
            let src = code;
            try {
              const tt = window.trustedTypes;
              if (tt && tt.createPolicy) {
                if (!window.__cbpExecPolicy) {
                  window.__cbpExecPolicy = tt.createPolicy('cbp-exec', { createScript: (s) => s });
                }
                src = window.__cbpExecPolicy.createScript(code);
                report.policy = 'cbp-exec';
              }
            } catch (e) {
              report.policyError = String(e && e.message || e);
            }
            try {
              // await, so code that returns a Promise reports its value instead of
              // serialising to `{}` — which reads exactly like "the code returned
              // nothing" and sent me looking in the wrong place once already.
              const out = await (0, eval)(src);
              return { ok: true, value: out === undefined ? null : out, report };
            } catch (e) {
              const msg = String(e && e.message || e);
              return {
                ok: false,
                error: msg,
                report,
                hint: /Trusted Type/i.test(msg)
                  ? 'page enforces Trusted Types and refused the policy — needs chrome.userScripts (manifest change)'
                  : (/Content Security Policy|unsafe-eval/i.test(msg)
                      ? "the page's own CSP blocks eval — the page, not the extension"
                      : undefined)
              };
            }
          },
          args: [command.code]
        });
        result = result[0]?.result ?? { ok: false, error: 'no result from injected script' };
        // MAIN refused (page CSP forbids eval). Try the user-script world before
        // giving up, and report which route produced the answer either way — a
        // result with no provenance is a result you cannot reason about later.
        if (result && result.ok === false && /Content Security Policy|unsafe-eval|Trusted Type/i.test(String(result.error || ''))) {
          const viaUS = await execViaUserScripts(tab.id, command.code);
          if (viaUS.available && viaUS.ok) {
            result = { ok: true, value: viaUS.value, via: 'userScripts' };
          } else {
            const viaDbg = await execViaDebugger(tab.id, command.code);
            if (viaDbg.available && viaDbg.ok) {
              result = { ok: true, value: viaDbg.value, via: 'debugger' };
            } else {
              result = { ...result, via: 'main', fallback: { userScripts: viaUS, debugger: viaDbg } };
            }
          }
        } else if (result && result.ok) {
          result.via = 'main';
        }
        break;

      // Reload the extension itself, so a code change does not need a human to click
      // Reload on the extensions page (or a full browser restart). Answering first is
      // deliberate: chrome.runtime.reload() tears down this service worker, so any
      // publish after it never leaves.
      case 'reload_extension':
        publish(TOPICS.response, {
          action: 'reload_extension',
          reloading: true,
          version: chrome.runtime.getManifest().version,
          id: command.id,
          timestamp: Date.now()
        });
        setTimeout(() => chrome.runtime.reload(), 300);
        return;

      // Rewritten 2026-08-01. Two things were wrong with the old one: it looked for
      // an English label on a page that renders in the user's language, and it used
      // a synthetic click that this particular menu ignores. Now: find the switcher
      // by aria-label in any of the languages seen, open it with a *trusted* click
      // through the DevTools protocol, then pick the option the same way.
      case 'select_model': {
        const want = String(command.model || 'pro');
        const findSwitcher = () => {
          const btns = Array.from(document.querySelectorAll('button'));
          const cls = (b) => (typeof b.className === 'string' ? b.className : '');
          const aria = (b) => b.getAttribute('aria-label') || '';
          let b = btns.find(x => cls(x).includes('input-area-switch'));
          let how = b ? 'input-area-switch' : null;
          if (!b) { b = btns.find(x => /โหมด|\bmode\b|モード|模式|모드/i.test(aria(x))); how = b ? 'aria-label-mode' : how; }
          if (!b) { b = btns.find(x => /^Gemini\s*\w+/i.test(x.textContent.trim())); how = b ? 'text-gemini-prefix' : how; }
          if (!b) { b = btns.find(x => /^(Pro|Fast|Thinking|Flash)$/.test(x.textContent.trim())); how = b ? 'text-match' : how; }
          if (!b) return { error: 'switcher not found', totalButtons: btns.length };
          const r = b.getBoundingClientRect();
          return { how, x: r.x + r.width / 2, y: r.y + r.height / 2,
                   text: b.textContent.trim().slice(0, 40), aria: aria(b).slice(0, 60) };
        };

        // A trusted click only lands if the window is actually frontmost — measured:
        // same code, same coordinates, menu stayed shut while Brave was behind the
        // terminal and opened the moment it was raised. Raise it ourselves so this
        // does not quietly depend on where the human left the focus.
        try { await chrome.windows.update(tab.windowId, { focused: true }); } catch (e) {}
        await new Promise(r => setTimeout(r, 400));

        let step = (await chrome.scripting.executeScript({
          target: { tabId: tab.id }, world: 'MAIN', func: findSwitcher
        }))[0]?.result;
        if (!step || step.error) { result = { error: step?.error || 'switcher probe failed', debug: step }; break; }

        await trustedClick(tab.id, Math.round(step.x), Math.round(step.y));
        await new Promise(r => setTimeout(r, 1200));

        const findOption = (target) => {
          const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
          const pool = Array.from(document.querySelectorAll(
            '[role="option"],[role="menuitem"],[role="menuitemradio"],.mat-mdc-menu-item,.cdk-overlay-container button'
          ));
          // Gemini renamed everything and localises the descriptions: the live menu
          // reads "3.5 Flash-Lite …", "3.5 Flash …", "3.1 Pro …" and a Thinking entry
          // whose label is pure Thai. A bare substring of the caller's word matches
          // the wrong row ("fast" matches nothing, "flash" matches Flash-Lite first),
          // so map friendly names to patterns and try the specific ones first.
          const ALIASES = {
            'flash-lite': /Flash[-\s]?Lite/i,
            'lite': /Flash[-\s]?Lite/i,
            'fast': /\bFlash\b(?![-\s]?Lite)/i,
            'flash': /\bFlash\b(?![-\s]?Lite)/i,
            'pro': /\bPro\b/i,
            'thinking': /Thinking|การคิดที่นานขึ้น|長考|长思考/i
          };
          const rx = ALIASES[String(target).toLowerCase()] || new RegExp(target, 'i');
          const hit = pool.find(o => rx.test(norm(o.textContent)));
          if (!hit) {
            return { error: 'menu did not open or option missing', target,
                     optionCount: pool.length,
                     sample: pool.slice(0, 8).map(o => norm(o.textContent).slice(0, 40)) };
          }
          const r = hit.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: norm(hit.textContent).slice(0, 40) };
        };

        const opt = (await chrome.scripting.executeScript({
          target: { tabId: tab.id }, world: 'MAIN', func: findOption, args: [want]
        }))[0]?.result;
        if (!opt || opt.error) { result = { error: opt?.error || 'option probe failed', switcher: step, debug: opt }; break; }

        await trustedClick(tab.id, Math.round(opt.x), Math.round(opt.y));
        await new Promise(r => setTimeout(r, 900));

        // Do not report success from "we clicked" — read the switcher back.
        const after = (await chrome.scripting.executeScript({
          target: { tabId: tab.id }, world: 'MAIN', func: findSwitcher
        }))[0]?.result;
        result = {
          requested: want, clicked: opt.text,
          nowShowing: after?.text,
          ok: !!after && after.text !== step.text,
          switcher: { foundBy: step.how, was: step.text }
        };
        break;
      }

      case 'select_mode':
        // Select Gemini mode (Deep Research, Canvas, etc)
        // Uses menuitemcheckbox with aria-checked to detect active state
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: async (modeName) => {
            const debug = {};
            const findTools = () => Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Tools');

            // Step 1: Open Tools menu
            let toolsBtn = findTools();
            if (!toolsBtn) return { error: 'Tools button not found' };

            toolsBtn.click();
            await new Promise(r => setTimeout(r, 800));

            // Step 2: Check if target is already active (toggle off) or deselect other mode
            const menuItems = document.querySelectorAll('[role="menuitemcheckbox"]');
            for (const item of menuItems) {
              if (item.getAttribute('aria-checked') === 'true') {
                const checkedName = item.textContent?.trim().split('\n')[0]?.trim();
                debug.deselected = checkedName;
                item.click();
                await new Promise(r => setTimeout(r, 1000));

                // If toggling off the same mode, we're done
                if (checkedName === modeName) {
                  console.log('[Claude Proxy] Toggled off mode:', modeName);
                  return { success: true, mode: modeName, toggled: 'off', debug };
                }

                // Otherwise, re-open Tools to select the new mode
                await new Promise(r => setTimeout(r, 500));
                toolsBtn = findTools();
                if (!toolsBtn) return { error: 'Tools button not found after deselect', debug };
                toolsBtn.click();
                await new Promise(r => setTimeout(r, 1000));
                break;
              }
            }

            // Step 3: Find and click the target mode by matching first line of text
            const items = document.querySelectorAll('[role="menuitemcheckbox"]');
            debug.menuItems = Array.from(items).map(i => i.textContent?.trim().split('\n')[0]?.trim());
            for (const item of items) {
              const text = item.textContent?.trim();
              const firstLine = text?.split('\n')[0]?.trim();
              if (firstLine === modeName) {
                item.click();
                debug.clicked = { tag: item.tagName, text: text.substring(0, 50) };
                console.log('[Claude Proxy] Selected mode:', modeName);
                return { success: true, mode: modeName, debug };
              }
            }

            return { error: modeName + ' not found in menu', debug };
          },
          args: [command.mode || 'Deep Research']
        });
        result = result[0]?.result;
        break;

      case 'get_response':
        // Get Gemini responses (same as sidebar button)
        if (!tab.url?.includes('gemini.google.com')) {
          result = { error: 'Not on Gemini page' };
          break;
        }
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => {
            const all = document.querySelectorAll('MESSAGE-CONTENT, message-content');
            if (all.length === 0) return { error: 'No responses found' };
            // Get latest response (last one)
            const latest = all[all.length - 1];
            const answer = (latest.innerText || '').trim();
            return {
              answer: answer,
              count: all.length,
              timestamp: Date.now()
            };
          }
        });
        result = result[0]?.result;
        // Also publish to answer topic for convenience
        if (result && result.answer) {
          publish(TOPICS.answer, result, true);
        }
        break;

      case 'chat':
        // SMOOTH: Fast chat - direct text insert + Enter
        if (!tab.url?.includes('gemini.google.com')) {
          result = { error: 'Not on Gemini page' };
          break;
        }
        const chatText = command.text || '';
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (text) => {
            try {
              // Try multiple selectors for Gemini input
              const selectors = [
                'rich-textarea .ql-editor',
                'rich-textarea [contenteditable="true"]',
                '.ql-editor[contenteditable="true"]',
                'div[aria-label="Enter a prompt here"]',
                '[data-placeholder*="prompt"]',
                '[contenteditable="true"]'
              ];

              let input = null;
              for (const sel of selectors) {
                input = document.querySelector(sel);
                if (input) break;
              }

              if (!input) {
                return { error: 'Input not found', selectors: selectors.length };
              }

              // Focus and clear
              input.focus();

              // Set text directly (works better than execCommand)
              if (input.innerHTML !== undefined) {
                input.innerHTML = '<p>' + text + '</p>';
              } else {
                input.textContent = text;
              }

              // Dispatch input event to trigger Gemini's handlers
              input.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }));

              // Small delay then press Enter
              setTimeout(() => {
                // Find and click send button as backup
                const sendBtn = document.querySelector('button[aria-label*="Send"], button[data-test-id="send-button"], .send-button');
                if (sendBtn) {
                  sendBtn.click();
                } else {
                  // Try Enter key
                  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
                }
              }, 100);

              return { success: true, sent: text.substring(0, 50) };
            } catch (e) {
              return { error: e.message };
            }
          },
          args: [chatText]
        });
        result = result[0]?.result || { error: 'Script returned null' };
        break;

      // === MESSENGER TAB ACTIONS ===
      case 'list_chats':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => {
            const grid = document.querySelector('[role="grid"][aria-label="Chats"]');
            if (!grid) return { chats: [] };
            const rows = grid.querySelectorAll('[role="row"]');
            const chats = [];
            rows.forEach(row => {
              const link = row.querySelector('[role="gridcell"] a');
              if (!link) return;
              const href = link.getAttribute('href') || '';
              const match = href.match(/\/messages\/(?:e2ee\/)?t\/([0-9]+)\//);
              const threadId = match ? match[1] : null;
              if (!threadId) return;

              const leaves = Array.from(link.querySelectorAll('*'))
                .filter(el => el.children.length === 0 && el.textContent && el.textContent.trim().length > 0)
                .map(el => el.textContent.trim());

              let name = link.getAttribute('aria-label') || '';
              const timeRegex = /^\d+\s?(s|m|h|d|w|min|hr|hrs)$|^Yesterday$|^\d{1,2}:\d{2}/;
              const timeAgo = leaves.find(t => timeRegex.test(t)) || '';
              if (!name) {
                name = leaves.find(t => t !== timeAgo) || '';
              }
              const preview = leaves.find(t => t !== name && t !== timeAgo) || '';

              chats.push({ threadId, name, href, preview, timeAgo });
            });
            return { chats };
          }
        });
        result = result[0]?.result;
        break;

      case 'index_chat':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: async (paramThreadId) => {
            async function hashMessage(threadId, sender, text) {
              const enc = new TextEncoder().encode(threadId + '|' + sender + '|' + text);
              const digest = await crypto.subtle.digest('SHA-256', enc);
              return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
            }

            let threadId = paramThreadId;
            if (!threadId) {
              const m = location.href.match(/\/messages\/(?:e2ee\/)?t\/([0-9]+)\//);
              threadId = m ? m[1] : null;
            }
            if (!threadId) throw new Error('Could not determine threadId');

            const log = document.querySelector('[role="log"][aria-label^="Messages in conversation"]');
            if (!log) throw new Error('No open conversation found');

            const articles = Array.from(log.querySelectorAll('article'));
            const parsed = [];
            articles.forEach(article => {
              const labeled = article.querySelector('[aria-label^="At "]') ||
                (article.getAttribute('aria-label')?.startsWith('At ') ? article : null);
              let sender = '';
              let text = '';
              if (labeled) {
                const label = labeled.getAttribute('aria-label') || '';
                const m = label.match(/^At [^,]+,\s*([^:]+?)(?::\s*(.*))?$/);
                if (m) {
                  sender = m[1].trim();
                  text = (m[2] || '').trim();
                }
              }
              if (!sender) {
                sender = 'unknown';
                text = article.textContent ? article.textContent.trim() : '';
              }
              parsed.push({ sender, text });
            });

            const key = 'msgIndex:' + threadId;
            const stored = await chrome.storage.local.get(key);
            const entry = stored[key] || { hashes: {}, lastIndexedAt: 0 };

            let newlyIndexed = 0;
            for (const { sender, text } of parsed) {
              const hash = await hashMessage(threadId, sender, text);
              if (!entry.hashes[hash]) {
                entry.hashes[hash] = {
                  sender,
                  textPreview: text.slice(0, 200),
                  indexedAt: Date.now()
                };
                newlyIndexed++;
              }
            }
            entry.lastIndexedAt = Date.now();

            await chrome.storage.local.set({ [key]: entry });

            return {
              threadId,
              newlyIndexed,
              totalIndexed: Object.keys(entry.hashes).length
            };
          },
          args: [command.threadId || null]
        });
        result = result[0]?.result;
        break;

      case 'get_index_status':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: async (paramThreadId) => {
            async function hashMessage(threadId, sender, text) {
              const enc = new TextEncoder().encode(threadId + '|' + sender + '|' + text);
              const digest = await crypto.subtle.digest('SHA-256', enc);
              return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
            }

            let threadId = paramThreadId;
            if (!threadId) {
              const m = location.href.match(/\/messages\/(?:e2ee\/)?t\/([0-9]+)\//);
              threadId = m ? m[1] : null;
            }

            const key = threadId ? 'msgIndex:' + threadId : null;
            const stored = key ? await chrome.storage.local.get(key) : {};
            const entry = (key && stored[key]) || { hashes: {}, lastIndexedAt: 0 };

            let latestMessageHash = null;
            let latestMessageIndexed = false;

            const log = document.querySelector('[role="log"][aria-label^="Messages in conversation"]');
            if (log && threadId) {
              const articles = log.querySelectorAll('article');
              const lastArticle = articles[articles.length - 1];
              if (lastArticle) {
                const labeled = lastArticle.querySelector('[aria-label^="At "]') ||
                  (lastArticle.getAttribute('aria-label')?.startsWith('At ') ? lastArticle : null);
                let sender = '';
                let text = '';
                if (labeled) {
                  const label = labeled.getAttribute('aria-label') || '';
                  const m = label.match(/^At [^,]+,\s*([^:]+?)(?::\s*(.*))?$/);
                  if (m) {
                    sender = m[1].trim();
                    text = (m[2] || '').trim();
                  }
                }
                if (!sender) {
                  sender = 'unknown';
                  text = lastArticle.textContent ? lastArticle.textContent.trim() : '';
                }
                latestMessageHash = await hashMessage(threadId, sender, text);
                latestMessageIndexed = !!entry.hashes[latestMessageHash];
              }
            }

            return {
              threadId: threadId || null,
              totalIndexed: Object.keys(entry.hashes).length,
              lastIndexedAt: entry.lastIndexedAt || 0,
              latestMessageHash,
              latestMessageIndexed
            };
          },
          args: [command.threadId || null]
        });
        result = result[0]?.result;
        break;

      case 'read_chat':
        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: async (paramThreadId, limit) => {
            async function hashMessage(threadId, sender, text) {
              const enc = new TextEncoder().encode(threadId + '|' + sender + '|' + text);
              const digest = await crypto.subtle.digest('SHA-256', enc);
              return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
            }

            let threadId = paramThreadId;
            if (!threadId) {
              const m = location.href.match(/\/messages\/(?:e2ee\/)?t\/([0-9]+)\//);
              threadId = m ? m[1] : null;
            }
            if (!threadId) throw new Error('Could not determine threadId');

            const key = 'msgIndex:' + threadId;
            const stored = await chrome.storage.local.get(key);
            const entry = stored[key] || { hashes: {} };

            const log = document.querySelector('[role="log"][aria-label^="Messages in conversation"]');
            const articles = log ? Array.from(log.querySelectorAll('article')) : [];
            const recentArticles = articles.slice(-limit);

            const messages = [];
            for (const article of recentArticles) {
              const labeled = article.querySelector('[aria-label^="At "]') ||
                (article.getAttribute('aria-label')?.startsWith('At ') ? article : null);
              let sender = '';
              let text = '';
              let approxTime = null;
              if (labeled) {
                const label = labeled.getAttribute('aria-label') || '';
                const m = label.match(/^At ([^,]+),\s*([^:]+?)(?::\s*(.*))?$/);
                if (m) {
                  approxTime = m[1].trim();
                  sender = m[2].trim();
                  text = (m[3] || '').trim();
                }
              }
              if (!sender) {
                sender = 'unknown';
                text = article.textContent ? article.textContent.trim() : '';
              }
              const hash = await hashMessage(threadId, sender, text);
              messages.push({
                hash,
                sender,
                text,
                indexed: !!entry.hashes[hash],
                approxTime
              });
            }

            return { threadId, messages };
          },
          args: [command.threadId || null, command.limit || 20]
        });
        result = result[0]?.result;
        break;

      case 'send_chat_message': {
        if (!command.text) throw new Error('send_chat_message requires "text"');

        // Navigate to the target thread first if it's not already open —
        // Messenger's compose box only exists for the currently open conversation.
        if (command.threadId) {
          const currentMatch = tab.url?.match(/\/messages\/(?:e2ee\/)?t\/([0-9]+)\//);
          const currentThreadId = currentMatch ? currentMatch[1] : null;
          if (currentThreadId !== command.threadId) {
            await navigateAndWait(tab.id, 'https://www.facebook.com/messages/t/' + command.threadId + '/');
          }
        }

        result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: async (text) => {
            const box = document.querySelector('[contenteditable="true"][role="textbox"]');
            if (!box) return { error: 'Message compose box not found' };

            box.focus();
            // contenteditable boxes need execCommand/insertText (matches the
            // approach already used for the Gemini 'chat' action in this file)
            // rather than setting .textContent, or React's controlled-input
            // state doesn't pick up the change.
            document.execCommand('insertText', false, text);
            box.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true }));

            await new Promise(r => setTimeout(r, 300));

            box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));

            return { success: true, sent: text.substring(0, 80) };
          },
          args: [command.text]
        });
        result = result[0]?.result || { error: 'Script returned null' };
        break;
      }

      default:
        result = { error: 'Unknown action: ' + command.action };
    }
  } catch (err) {
    result = { error: err.message };
  }

  // Send response (retained) - include tabId for tracking
  const response = {
    id: command.id,
    action: command.action,
    ...result,  // Flatten result into response
    tabId: tab?.id,  // Include which tab was used
    timestamp: Date.now()
  };
  publish(TOPICS.response, response, true);
  await broadcastLog('res', response);
}

// Listen for messages from popup/sidepanel/content scripts
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'getTabId') {
    // Content script requesting its own tab ID
    sendResponse({ tabId: sender.tab?.id });
  } else if (msg.action === 'status') {
    sendResponse({ connected: isConnected });
  } else if (msg.action === 'reconnect') {
    if (client) client.end();
    connect();
    sendResponse({ ok: true });
  } else if (msg.action === 'publish_result') {
    // Direct publish from sidebar with debug info
    const data = msg.data;
    const payload = { action: data.action, result: data.result, timestamp: data.timestamp, source: 'sidebar' };
    const payloadStr = JSON.stringify(payload);
    publish(TOPICS.response, payload, true);
    sendResponse({
      ok: true,
      topic: TOPICS.response,
      qos: 0,
      retained: true,
      size: payloadStr.length,
      payload: payload
    });
  } else if (msg.action === 'command') {
    publish(TOPICS.command, msg.command);
    sendResponse({ ok: true });
  } else if (msg.action === 'select_model') {
    // Model selection from content script
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse({ error: 'No tab ID' });
      return true;
    }
    chrome.scripting.executeScript({
      target: { tabId },
      func: async (modelName) => {
        const allBtns = Array.from(document.querySelectorAll('button'));
        let dropdownBtn = allBtns.find(b => b.className.includes('input-area-switch'));
        if (!dropdownBtn) dropdownBtn = allBtns.find(b => b.textContent.trim().match(/^(Pro|Fast|Thinking)$/));
        if (!dropdownBtn) dropdownBtn = allBtns.find(b => b.parentElement?.className?.includes('pill-ui'));
        if (!dropdownBtn) return { error: 'Model dropdown not found' };

        dropdownBtn.click();
        await new Promise(r => setTimeout(r, 600));

        const modelMap = { 'fast': 'Fast', 'thinking': 'Thinking', 'pro': 'Pro' };
        const targetModel = modelMap[modelName.toLowerCase()] || modelName;

        // Look for clickable elements in the dropdown
        const options = document.querySelectorAll('[role="option"], [role="menuitem"], [role="listbox"] button, .mdc-list-item, [class*="option"]');
        for (const opt of options) {
          const text = opt.textContent?.trim();
          // Match if text starts with model name or first line matches
          if (text?.startsWith(targetModel) || text?.split('\n')[0]?.trim() === targetModel) {
            opt.click();
            return { success: true, model: targetModel };
          }
        }

        // Fallback: find any clickable with exact model name at start
        const allClickables = document.querySelectorAll('button, div[role="option"], div[tabindex], [class*="list-item"]');
        for (const el of allClickables) {
          const text = el.textContent?.trim();
          if (text?.startsWith(targetModel) && el !== dropdownBtn) {
            el.click();
            return { success: true, model: targetModel };
          }
        }
        return { error: 'Model option not found: ' + targetModel };
      },
      args: [msg.model || 'pro']
    }).then(results => {
      sendResponse(results[0]?.result || { error: 'Script failed' });
    }).catch(e => {
      sendResponse({ error: e.message });
    });
    return true; // Keep channel open for async response
  } else if (msg.action === 'select_mode') {
    // Mode selection from content script (Deep Research, etc)
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse({ error: 'No tab ID' });
      return true;
    }
    chrome.scripting.executeScript({
      target: { tabId },
      func: async (modeName) => {
        const debug = {};
        const findTools = () => Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Tools');

        // Step 1: Open Tools menu
        let toolsBtn = findTools();
        if (!toolsBtn) return { error: 'Tools button not found' };

        toolsBtn.click();
        await new Promise(r => setTimeout(r, 800));

        // Step 2: Check if target is already active (toggle off) or deselect other mode
        const menuItems = document.querySelectorAll('[role="menuitemcheckbox"]');
        for (const item of menuItems) {
          if (item.getAttribute('aria-checked') === 'true') {
            const checkedName = item.textContent?.trim().split('\n')[0]?.trim();
            debug.deselected = checkedName;
            item.click();
            await new Promise(r => setTimeout(r, 1000));

            // If toggling off the same mode, we're done
            if (checkedName === modeName) {
              return { success: true, mode: modeName, toggled: 'off', debug };
            }

            // Otherwise, re-open Tools to select the new mode
            // Wait for DOM to settle after deselection
            await new Promise(r => setTimeout(r, 500));
            toolsBtn = findTools();
            if (!toolsBtn) return { error: 'Tools button not found after deselect', debug };
            toolsBtn.click();
            await new Promise(r => setTimeout(r, 1000));
            break;
          }
        }

        // Step 3: Click target mode by matching first line of text
        const items = document.querySelectorAll('[role="menuitemcheckbox"]');
        debug.menuItems = Array.from(items).map(i => i.textContent?.trim().split('\n')[0]?.trim());
        for (const item of items) {
          const text = item.textContent?.trim();
          const firstLine = text?.split('\n')[0]?.trim();
          if (firstLine === modeName) {
            item.click();
            debug.clicked = { tag: item.tagName, text: text?.substring(0, 50) };
            return { success: true, mode: modeName, debug };
          }
        }

        return { error: modeName + ' not found in menu', debug };
      },
      args: [msg.mode || 'Deep Research']
    }).then(results => {
      sendResponse(results[0]?.result || { error: 'Script failed' });
    }).catch(e => {
      sendResponse({ error: e.message });
    });
    return true;
  } else if (msg.action === 'index_chat_request') {
    // Fired by messenger-content.js when the user clicks a chat's status badge.
    // Runs the same indexing logic as the 'index_chat' MQTT action, scoped to
    // the thread the badge was clicked for (not necessarily the open thread).
    const tabId = sender.tab?.id;
    const threadId = msg.threadId;
    if (!tabId || !threadId) {
      sendResponse({ error: 'Missing tabId or threadId' });
      return true;
    }
    chrome.scripting.executeScript({
      target: { tabId },
      func: async (targetThreadId) => {
        async function hashMessage(threadId, sender, text) {
          const enc = new TextEncoder().encode(threadId + '|' + sender + '|' + text);
          const digest = await crypto.subtle.digest('SHA-256', enc);
          return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
        }

        const currentThreadMatch = location.href.match(/\/messages\/(?:e2ee\/)?t\/([0-9]+)\//);
        const currentThreadId = currentThreadMatch ? currentThreadMatch[1] : null;
        if (currentThreadId !== targetThreadId) {
          return { error: 'Open conversation does not match clicked chat — open it first, then click again', threadId: targetThreadId };
        }

        const log = document.querySelector('[role="log"][aria-label^="Messages in conversation"]');
        if (!log) return { error: 'No open conversation found', threadId: targetThreadId };

        const articles = Array.from(log.querySelectorAll('article'));
        const parsed = [];
        articles.forEach(article => {
          const labeled = article.querySelector('[aria-label^="At "]') ||
            (article.getAttribute('aria-label')?.startsWith('At ') ? article : null);
          let sender = '';
          let text = '';
          if (labeled) {
            const label = labeled.getAttribute('aria-label') || '';
            const m = label.match(/^At [^,]+,\s*([^:]+?)(?::\s*(.*))?$/);
            if (m) {
              sender = m[1].trim();
              text = (m[2] || '').trim();
            }
          }
          if (!sender) {
            sender = 'unknown';
            text = article.textContent ? article.textContent.trim() : '';
          }
          parsed.push({ sender, text });
        });

        const key = 'msgIndex:' + targetThreadId;
        const stored = await chrome.storage.local.get(key);
        const entry = stored[key] || { hashes: {}, lastIndexedAt: 0 };

        let newlyIndexed = 0;
        for (const { sender, text } of parsed) {
          const hash = await hashMessage(targetThreadId, sender, text);
          if (!entry.hashes[hash]) {
            entry.hashes[hash] = { sender, textPreview: text.slice(0, 200), indexedAt: Date.now() };
            newlyIndexed++;
          }
        }
        entry.lastIndexedAt = Date.now();
        await chrome.storage.local.set({ [key]: entry });

        return { threadId: targetThreadId, newlyIndexed, totalIndexed: Object.keys(entry.hashes).length };
      },
      args: [threadId]
    }).then(results => {
      sendResponse(results[0]?.result || { error: 'Script failed' });
    }).catch(e => {
      sendResponse({ error: e.message });
    });
    return true;
  }
  return true;
});

// Enable side panel
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);

// An MV3 service worker only runs when something starts it. Top-level connect()
// below covers "the worker woke up", but nothing guarantees the worker wakes at
// browser launch unless the extension registers a startup listener — so a fresh
// browser could sit there with no MQTT client and no error anywhere.
// Registering these makes Chrome start the worker itself; the bodies are almost
// empty because the top-level code is what actually connects.
chrome.runtime.onStartup.addListener(() => {
  console.log('[Claude Browser Proxy] onStartup — worker started by the browser');
  if (!isConnected) { try { connect(); } catch (e) { console.error(e); } }
});
chrome.runtime.onInstalled.addListener(() => {
  console.log('[Claude Browser Proxy] onInstalled/reloaded');
  if (!isConnected) { try { connect(); } catch (e) { console.error(e); } }
});

// Start
console.log('[Claude Browser Proxy] v' + VERSION + ' Starting with MQTT.js...');
updateBadge(false); // Show red initially until connected
try {
  connect();
} catch (e) {
  console.error('[Claude Browser Proxy] Failed to start:', e);
}

// Publish current page info (retained) - only for Gemini
let lastPublishedUrl = '';
async function publishCurrentPage() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.url && tab.url.includes('gemini.google.com') && tab.url !== lastPublishedUrl) {
      lastPublishedUrl = tab.url;
      const pageInfo = {
        url: tab.url,
        title: tab.title,
        timestamp: Date.now()
      };
      publish(TOPICS.page, pageInfo, true);
      await broadcastLog('page', pageInfo);
    }
  } catch (e) {
    console.error('[Page] Error:', e);
  }
}

// Enable/disable sidebar based on URL
async function updateSidebarState() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const onGemini = tab?.url?.includes('gemini.google.com');
    await chrome.sidePanel.setOptions({
      tabId: tab.id,
      path: 'sidepanel.html',
      enabled: onGemini
    });
  } catch (e) {}
}

// Listen for tab changes
chrome.tabs.onActivated.addListener(() => {
  publishCurrentPage();
  updateBadge(isConnected);
  updateSidebarState();
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.title) {
    publishCurrentPage();
    updateBadge(isConnected);
    updateSidebarState();
  }
});

// Publish initial page after connection
setTimeout(publishCurrentPage, 2000);
