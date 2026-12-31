/*
 * Background Service Worker (Manifest V3)
 * Coordinates offscreen screen/tab recording (no extra windows or side panels),
 * persistent recording state in chrome.storage.local, and toolbar badge.
 */
'use strict';

const OFFSCREEN_PATH = 'offscreen.html';
const LIBRARY_PATH = 'library.html';

const IDLE_STATE = {
  active: false,
  status: 'idle', // idle | recording | paused | saving | error
  mode: null,     // tab | screen
  sessionId: null,
  title: null,
  startedAt: 0,
  pausedAccumulatedMs: 0,
  pausedAt: 0,
  lastError: null,
  lastSavedId: null,
  lastSavedTitle: null,
  lastSavedSize: 0,
  lastSavedDurationMs: 0,
  fellBackFromMp4: false
};

let creatingOffscreenPromise = null;

async function getState() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['recordingState'], (res) => {
      resolve(Object.assign({}, IDLE_STATE, res && res.recordingState ? res.recordingState : {}));
    });
  });
}

async function setState(patch) {
  const cur = await getState();
  const next = Object.assign({}, cur, patch || {});
  await new Promise((resolve) => {
    chrome.storage.local.set({ recordingState: next }, () => resolve());
  });
  await updateBadge(next);
  broadcastState(next);
  return next;
}

async function updateBadge(state) {
  try {
    if (!chrome.action) return;
    if (state.status === 'recording') {
      await chrome.action.setBadgeBackgroundColor({ color: '#E11D48' });
      await chrome.action.setBadgeText({ text: 'REC' });
    } else if (state.status === 'paused') {
      await chrome.action.setBadgeBackgroundColor({ color: '#D97706' });
      await chrome.action.setBadgeText({ text: 'II' });
    } else if (state.status === 'saving') {
      await chrome.action.setBadgeBackgroundColor({ color: '#2563EB' });
      await chrome.action.setBadgeText({ text: '...' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch (_) {
    // ignore
  }
}

function broadcastState(state) {
  try {
    chrome.runtime.sendMessage({ type: 'STATE_UPDATED', state }, () => {
      // Ignore "no receiver" when popup/library aren't open
      void chrome.runtime.lastError;
    });
  } catch (_) {
    // ignore
  }
}

async function hasOffscreenDocument() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)]
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }
  creatingOffscreenPromise = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['DISPLAY_MEDIA', 'USER_MEDIA', 'AUDIO_PLAYBACK'],
      justification: 'Record the user screen, window, or active Chrome tab locally and save video offline.'
    })
    .finally(() => {
      creatingOffscreenPromise = null;
    });
  await creatingOffscreenPromise;
}

async function closeOffscreenDocument() {
  try {
    if (await hasOffscreenDocument()) {
      await chrome.offscreen.closeDocument();
    }
  } catch (_) {
    // ignore
  }
}

async function openOrFocusLibraryTab() {
  const url = chrome.runtime.getURL(LIBRARY_PATH);
  const existing = await chrome.tabs.query({ url });
  if (existing && existing.length > 0) {
    const tab = existing[0];
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId != null) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    return tab;
  }
  return chrome.tabs.create({ url });
}

function chooseDesktopMedia(targetTab, includeAudio) {
  return new Promise((resolve) => {
    if (!chrome.desktopCapture || !chrome.desktopCapture.chooseDesktopMedia) {
      resolve({ ok: false, error: 'Desktop capture API is unavailable in this Chrome version.' });
      return;
    }
    const sources = includeAudio ? ['screen', 'window', 'tab', 'audio'] : ['screen', 'window', 'tab'];
    try {
      chrome.desktopCapture.chooseDesktopMedia(sources, targetTab, (streamId, options) => {
        const err = chrome.runtime.lastError;
        if (err) {
          resolve({ ok: false, error: err.message });
          return;
        }
        if (!streamId) {
          resolve({ ok: false, cancelled: true, error: 'Screen selection was cancelled.' });
          return;
        }
        resolve({
          ok: true,
          streamId,
          canRequestAudioTrack: Boolean(options && options.canRequestAudioTrack)
        });
      });
    } catch (err) {
      resolve({ ok: false, error: err && err.message ? err.message : String(err) });
    }
  });
}

async function startScreenRecording(settings) {
  const cur = await getState();
  if (cur.active) {
    return { ok: false, error: 'A recording is already in progress.' };
  }

  await ensureOffscreenDocument();

  // Primary: native screen/window/tab picker in the hidden offscreen document (no extra window).
  const startRes = await chrome.runtime.sendMessage({
    type: 'OFFSCREEN_START_SCREEN',
    settings
  });

  if (startRes && startRes.ok) {
    return { ok: true };
  }

  if (startRes && startRes.cancelled) {
    await closeOffscreenDocument();
    return { ok: false, cancelled: true, error: startRes.error || 'Screen selection was cancelled.' };
  }

  // Fallback (no extra window): desktopCapture picker -> offscreen getUserMedia.
  if (startRes && startRes.needsFallback) {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const targetTab = tabs && tabs[0];
    if (targetTab && targetTab.id != null) {
      const pick = await chooseDesktopMedia(targetTab, Boolean(settings && settings.includeTabAudio));
      if (pick.cancelled) {
        await closeOffscreenDocument();
        return { ok: false, cancelled: true, error: pick.error };
      }
      if (pick.ok) {
        await ensureOffscreenDocument();
        const desktopRes = await chrome.runtime.sendMessage({
          type: 'OFFSCREEN_START_DESKTOP',
          streamId: pick.streamId,
          canRequestAudioTrack: pick.canRequestAudioTrack,
          settings
        });
        if (desktopRes && desktopRes.ok) {
          return { ok: true };
        }
        return {
          ok: false,
          error: (desktopRes && desktopRes.error) || 'Could not start screen recording in Chrome offscreen mode. Try "Quick Record Tab" instead.'
        };
      }
    }
  }

  return {
    ok: false,
    error: (startRes && startRes.error) || 'Failed to start screen recording.'
  };
}

chrome.runtime.onInstalled.addListener(async () => {
  const state = await getState();
  await updateBadge(state);
});

chrome.runtime.onStartup.addListener(async () => {
  // Reset any stale active flag after a browser restart (orphan chunks stay recoverable in IndexedDB)
  const state = await getState();
  if (state.active) {
    await setState(IDLE_STATE);
  } else {
    await updateBadge(state);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  (async () => {
    switch (message.type) {
      case 'GET_STATE': {
        const state = await getState();
        // Verify offscreen document is still alive if recording thinks it's active
        if (state.active && state.status !== 'saving') {
          const alive = await hasOffscreenDocument();
          if (!alive) {
            const reset = await setState(IDLE_STATE);
            sendResponse({ ok: true, state: reset });
            return;
          }
        }
        sendResponse({ ok: true, state });
        return;
      }

      case 'START_SCREEN_RECORDING': {
        const res = await startScreenRecording(message.settings || {});
        sendResponse(res);
        return;
      }

      case 'START_TAB_RECORDING': {
        const cur = await getState();
        if (cur.active) {
          sendResponse({ ok: false, error: 'A recording is already in progress.' });
          return;
        }
        await ensureOffscreenDocument();
        const startRes = await chrome.runtime.sendMessage({
          type: 'OFFSCREEN_START',
          streamId: message.streamId,
          settings: message.settings,
          tabTitle: message.tabTitle || ''
        });
        if (!startRes || !startRes.ok) {
          sendResponse({
            ok: false,
            error: (startRes && startRes.error) || 'Failed to start tab recording.'
          });
          return;
        }
        sendResponse({ ok: true });
        return;
      }

      case 'PAUSE_RECORDING': {
        const cur = await getState();
        if (!cur.active) {
          sendResponse({ ok: false, error: 'No active recording.' });
          return;
        }
        chrome.runtime.sendMessage({ type: 'OFFSCREEN_PAUSE' }, () => void chrome.runtime.lastError);
        sendResponse({ ok: true });
        return;
      }

      case 'RESUME_RECORDING': {
        const cur = await getState();
        if (!cur.active) {
          sendResponse({ ok: false, error: 'No active recording.' });
          return;
        }
        chrome.runtime.sendMessage({ type: 'OFFSCREEN_RESUME' }, () => void chrome.runtime.lastError);
        sendResponse({ ok: true });
        return;
      }

      case 'STOP_RECORDING': {
        const cur = await getState();
        if (!cur.active) {
          sendResponse({ ok: false, error: 'No active recording.' });
          return;
        }
        chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP' }, () => void chrome.runtime.lastError);
        sendResponse({ ok: true });
        return;
      }

      case 'OPEN_SCREEN_RECORDER': {
        // Open the toolbar extension popup itself (Chrome 127+) — never an extra window or side panel.
        if (chrome.action && chrome.action.openPopup) {
          try {
            await chrome.action.openPopup();
            sendResponse({ ok: true, openedPopup: true });
            return;
          } catch (_) {
            // Fall through to hint below
          }
        }
        sendResponse({
          ok: false,
          hint: 'Click the REC icon in Chrome\'s toolbar to open the recorder popup.'
        });
        return;
      }

      case 'OPEN_LIBRARY': {
        await openOrFocusLibraryTab();
        sendResponse({ ok: true });
        return;
      }

      case 'RECORDER_STATE_CHANGE': {
        const next = await setState(message.patch || {});
        sendResponse({ ok: true, state: next });
        return;
      }

      case 'RECORDING_SAVED': {
        const next = await setState(Object.assign({}, IDLE_STATE, {
          lastSavedId: message.meta ? message.meta.id : null,
          lastSavedTitle: message.meta ? message.meta.title : null,
          lastSavedSize: message.meta ? message.meta.size : 0,
          lastSavedDurationMs: message.meta ? message.meta.durationMs : 0,
          fellBackFromMp4: Boolean(message.fellBackFromMp4)
        }));
        if (message.autoDownload && message.meta && message.meta.id) {
          const url = chrome.runtime.getURL(`${LIBRARY_PATH}?download=${encodeURIComponent(message.meta.id)}`);
          chrome.tabs.create({ url });
        }
        setTimeout(() => {
          closeOffscreenDocument();
        }, 400);
        sendResponse({ ok: true, state: next });
        return;
      }

      case 'RECORDING_ERROR': {
        const next = await setState(Object.assign({}, IDLE_STATE, {
          lastError: message.error || 'Recording failed.'
        }));
        setTimeout(() => {
          closeOffscreenDocument();
        }, 400);
        sendResponse({ ok: true, state: next });
        return;
      }

      default:
        sendResponse({ ok: false, error: 'Unknown message type.' });
        return;
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
  });

  return true;
});
