/*
 * Toolbar Popup Controller
 * Hosts the entire REC Screen Recorder UI directly inside the extension popup
 * (no extra Chrome window, no side panel). All capture runs in the hidden
 * offscreen document so recording continues even when the popup closes.
 */
'use strict';

const el = {
  errorBanner: document.getElementById('errorBanner'),
  errorText: document.getElementById('errorText'),
  errorClose: document.getElementById('errorClose'),
  savedBanner: document.getElementById('savedBanner'),
  savedBannerText: document.getElementById('savedBannerText'),
  savedBannerClose: document.getElementById('savedBannerClose'),
  btnQuickDownloadLast: document.getElementById('btnQuickDownloadLast'),
  btnOpenLastInLibrary: document.getElementById('btnOpenLastInLibrary'),
  recoverBanner: document.getElementById('recoverBanner'),
  recoverBannerText: document.getElementById('recoverBannerText'),
  btnRecoverAll: document.getElementById('btnRecoverAll'),
  btnDiscardOrphans: document.getElementById('btnDiscardOrphans'),
  idleCard: document.getElementById('idleCard'),
  activeCard: document.getElementById('activeCard'),
  popupActions: document.getElementById('popupActions'),
  btnRecordScreen: document.getElementById('btnRecordScreen'),
  btnRecordTab: document.getElementById('btnRecordTab'),
  statusBadge: document.getElementById('statusBadge'),
  statusDot: document.getElementById('statusDot'),
  statusLabel: document.getElementById('statusLabel'),
  activeTimer: document.getElementById('activeTimer'),
  activeTitle: document.getElementById('activeTitle'),
  btnPauseResume: document.getElementById('btnPauseResume'),
  btnStop: document.getElementById('btnStop'),
  optTabAudio: document.getElementById('optTabAudio'),
  optMic: document.getElementById('optMic'),
  optQuality: document.getElementById('optQuality'),
  optFormat: document.getElementById('optFormat'),
  optAutoDownload: document.getElementById('optAutoDownload'),
  savedCount: document.getElementById('savedCount'),
  btnOpenLibrary: document.getElementById('btnOpenLibrary'),
  btnOpenLibraryLink: document.getElementById('btnOpenLibraryLink'),
  recentSection: document.getElementById('recentSection'),
  recList: document.getElementById('recList'),
  storageText: document.getElementById('storageText'),
  persistBadge: document.getElementById('persistBadge'),
  storageBarFill: document.getElementById('storageBarFill')
};

let currentState = null;
let currentSettings = null;
let timerInterval = null;
let lastSavedId = null;
let orphanSessions = [];

function sendBg(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (res) => {
      const err = chrome.runtime.lastError;
      if (err) {
        resolve({ ok: false, error: err.message });
      } else {
        resolve(res || { ok: false });
      }
    });
  });
}

function showError(msg) {
  el.errorText.textContent = msg;
  el.errorBanner.classList.remove('hidden');
}

function hideError() {
  el.errorBanner.classList.add('hidden');
}

function computeElapsedMs(state) {
  if (!state || !state.startedAt) return 0;
  const end = state.pausedAt || Date.now();
  return Math.max(0, end - state.startedAt - (state.pausedAccumulatedMs || 0));
}

function stopTimer() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
}

function startTimer(state) {
  stopTimer();
  const update = () => {
    el.activeTimer.textContent = RecUtils.formatDuration(computeElapsedMs(state));
  };
  update();
  timerInterval = setInterval(update, 250);
}

function renderState(state) {
  currentState = state;
  if (state && state.active) {
    el.idleCard.classList.add('hidden');
    el.activeCard.classList.remove('hidden');
    el.popupActions.classList.add('hidden');

    el.statusBadge.className = 'status-badge ' + state.status;
    el.statusDot.classList.toggle('pulse', state.status === 'recording');

    if (state.status === 'saving') {
      el.statusLabel.textContent = 'Saving';
      el.btnPauseResume.disabled = true;
      el.btnStop.disabled = true;
      stopTimer();
    } else if (state.status === 'paused') {
      el.statusLabel.textContent = 'Paused';
      el.btnPauseResume.textContent = 'Resume';
      el.btnPauseResume.disabled = false;
      el.btnStop.disabled = false;
      stopTimer();
      el.activeTimer.textContent = RecUtils.formatDuration(computeElapsedMs(state));
    } else {
      el.statusLabel.textContent = state.mode === 'tab' ? 'Recording Tab' : 'Recording Screen';
      el.btnPauseResume.textContent = 'Pause';
      el.btnPauseResume.disabled = false;
      el.btnStop.disabled = false;
      startTimer(state);
    }

    el.activeTitle.textContent = state.title || 'Saving live chunks locally...';
  } else {
    stopTimer();
    el.activeCard.classList.add('hidden');
    el.idleCard.classList.remove('hidden');
    el.popupActions.classList.remove('hidden');
  }

  if (state && state.lastError) {
    showError(state.lastError);
  }
}

function showSavedBanner(id, title, durationMs, size, fellBackFromMp4) {
  lastSavedId = id;
  el.savedBannerText.textContent = '';
  const strong = document.createElement('strong');
  strong.textContent = 'Saved offline!';
  const span = document.createElement('span');
  const note = fellBackFromMp4 ? ' (WebM used)' : '';
  span.textContent = ` ${title || 'Recording'} • ${RecUtils.formatDuration(durationMs)} • ${RecUtils.formatBytes(size)}${note}`;
  el.savedBannerText.appendChild(strong);
  el.savedBannerText.appendChild(span);
  el.savedBanner.classList.remove('hidden');
}

async function downloadById(id) {
  try {
    const meta = await RecDB.getRecordingMeta(id);
    const blob = await RecDB.getRecordingBlob(id);
    if (!meta || !blob) {
      showError('Recording file could not be found in offline storage.');
      return;
    }
    const filename = RecUtils.sanitizeFilename(meta.title, meta.fileExt);
    await RecUtils.downloadBlobOffline(blob, filename, currentSettings && currentSettings.saveAs);
  } catch (err) {
    showError('Download failed: ' + (err && err.message ? err.message : String(err)));
  }
}

function createRecordingRow(rec) {
  const row = document.createElement('div');
  row.className = 'rec-item';

  const thumb = document.createElement('div');
  thumb.className = 'rec-thumb';
  if (rec.thumbnailDataUrl) {
    const img = document.createElement('img');
    img.src = rec.thumbnailDataUrl;
    img.alt = rec.title;
    thumb.appendChild(img);
  } else {
    thumb.textContent = (rec.fileExt || 'WEBM').toUpperCase();
  }

  const info = document.createElement('div');
  info.className = 'rec-info';
  const title = document.createElement('div');
  title.className = 'rec-title';
  title.textContent = rec.title || 'Recording';
  title.title = rec.title || 'Recording';

  const meta = document.createElement('div');
  meta.className = 'rec-meta';
  meta.textContent = `${RecUtils.formatDuration(rec.durationMs)} • ${RecUtils.formatBytes(rec.size)} • ${RecUtils.formatDate(rec.createdAt)}`;
  info.appendChild(title);
  info.appendChild(meta);

  const actions = document.createElement('div');
  actions.className = 'rec-item-actions';

  const btnDl = document.createElement('button');
  btnDl.type = 'button';
  btnDl.className = 'btn btn-success btn-xs';
  btnDl.textContent = 'Save';
  btnDl.title = 'Download video offline';
  btnDl.addEventListener('click', () => downloadById(rec.id));

  const btnPlay = document.createElement('button');
  btnPlay.type = 'button';
  btnPlay.className = 'btn btn-secondary btn-xs';
  btnPlay.textContent = 'Play';
  btnPlay.title = 'Open in Library player';
  btnPlay.addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL(`library.html?play=${encodeURIComponent(rec.id)}`) });
  });

  const btnDel = document.createElement('button');
  btnDel.type = 'button';
  btnDel.className = 'btn btn-ghost btn-xs';
  btnDel.textContent = '×';
  btnDel.title = 'Delete from cache';
  btnDel.addEventListener('click', async () => {
    await RecDB.deleteRecording(rec.id);
    await refreshRecordings();
  });

  actions.appendChild(btnDl);
  actions.appendChild(btnPlay);
  actions.appendChild(btnDel);

  row.appendChild(thumb);
  row.appendChild(info);
  row.appendChild(actions);
  return row;
}

async function refreshRecordings() {
  const [items, estimate] = await Promise.all([
    RecDB.listRecordings(),
    RecDB.getStorageEstimate()
  ]);

  el.savedCount.textContent = String(items.length);
  el.recList.textContent = '';

  const preview = items.slice(0, 3);
  if (preview.length === 0) {
    el.recentSection.classList.add('hidden');
  } else {
    el.recentSection.classList.remove('hidden');
    for (const rec of preview) {
      el.recList.appendChild(createRecordingRow(rec));
    }
  }

  el.storageText.textContent = `Offline cache: ${RecUtils.formatBytes(estimate.recordingsBytes)} used`;
  if (estimate.quota > 0) {
    const pct = Math.min(100, Math.max(items.length ? 2 : 0, (estimate.usage / estimate.quota) * 100));
    el.storageBarFill.style.width = `${pct.toFixed(1)}%`;
  } else {
    el.storageBarFill.style.width = items.length ? '5%' : '0%';
  }
  el.persistBadge.textContent = estimate.persisted ? 'Protected' : 'Local';

  // Orphan chunk recovery check
  const activeSession = currentState && currentState.active ? currentState.sessionId : null;
  orphanSessions = await RecDB.listOrphanChunkSessions(activeSession);
  if (orphanSessions.length > 0) {
    const totalBytes = orphanSessions.reduce((s, o) => s + o.bytes, 0);
    el.recoverBannerText.textContent = `Found ${orphanSessions.length} interrupted recording${orphanSessions.length > 1 ? 's' : ''} (${RecUtils.formatBytes(totalBytes)}).`;
    el.recoverBanner.classList.remove('hidden');
  } else {
    el.recoverBanner.classList.add('hidden');
  }
}

async function saveSettingsFromUi() {
  currentSettings = await RecUtils.saveSettings({
    includeTabAudio: el.optTabAudio.checked,
    includeMic: el.optMic.checked,
    quality: el.optQuality.value,
    format: el.optFormat.value,
    autoDownload: el.optAutoDownload.checked
  });
}

async function ensureMicPermissionIfNeeded() {
  if (!currentSettings || !currentSettings.includeMic) return;
  try {
    if (navigator.permissions && navigator.permissions.query) {
      const status = await navigator.permissions.query({ name: 'microphone' });
      if (status.state !== 'prompt') return;
    }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    stream.getTracks().forEach((t) => {
      try { t.stop(); } catch (_) {}
    });
  } catch (_) {
    // Recording will continue without mic if user denies or no mic is available.
  }
}

async function handleStartScreen() {
  hideError();
  el.savedBanner.classList.add('hidden');
  await saveSettingsFromUi();

  el.btnRecordScreen.disabled = true;
  el.btnRecordTab.disabled = true;
  try {
    await ensureMicPermissionIfNeeded();
    const res = await sendBg({
      type: 'START_SCREEN_RECORDING',
      settings: currentSettings
    });
    if (!res.ok) {
      if (!res.cancelled) {
        showError(res.error || 'Could not start screen recording.');
      }
      return;
    }
    const stateRes = await sendBg({ type: 'GET_STATE' });
    if (stateRes.ok) renderState(stateRes.state);
  } catch (err) {
    showError(err && err.message ? err.message : 'Failed to start screen recording.');
  } finally {
    el.btnRecordScreen.disabled = false;
    el.btnRecordTab.disabled = false;
  }
}

async function handleStartTab() {
  hideError();
  el.savedBanner.classList.add('hidden');
  await saveSettingsFromUi();

  el.btnRecordScreen.disabled = true;
  el.btnRecordTab.disabled = true;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (!tab || tab.id == null) {
      throw new Error('Could not detect the active Chrome tab.');
    }
    if (RecUtils.isRestrictedUrl(tab.url)) {
      throw new Error('Chrome restricts direct tab capture on this page. Use "Choose Screen & Record" instead.');
    }

    await ensureMicPermissionIfNeeded();

    const streamId = await new Promise((resolve, reject) => {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }, (id) => {
        const err = chrome.runtime.lastError;
        if (err || !id) {
          reject(new Error((err && err.message) || 'Failed to get tab capture permission.'));
        } else {
          resolve(id);
        }
      });
    });

    const res = await sendBg({
      type: 'START_TAB_RECORDING',
      streamId,
      settings: currentSettings,
      tabTitle: tab.title || ''
    });

    if (!res.ok) {
      throw new Error(res.error || 'Could not start tab recording.');
    }

    const stateRes = await sendBg({ type: 'GET_STATE' });
    if (stateRes.ok) renderState(stateRes.state);
  } catch (err) {
    showError(err && err.message ? err.message : 'Failed to start tab recording.');
  } finally {
    el.btnRecordScreen.disabled = false;
    el.btnRecordTab.disabled = false;
  }
}

async function init() {
  currentSettings = await RecUtils.loadSettings();
  el.optTabAudio.checked = Boolean(currentSettings.includeTabAudio);
  el.optMic.checked = Boolean(currentSettings.includeMic);
  el.optQuality.value = currentSettings.quality || '1080p';
  el.optFormat.value = currentSettings.format || 'webm';
  el.optAutoDownload.checked = Boolean(currentSettings.autoDownload);

  [el.optTabAudio, el.optMic, el.optQuality, el.optFormat, el.optAutoDownload].forEach((node) => {
    node.addEventListener('change', saveSettingsFromUi);
  });

  el.errorClose.addEventListener('click', () => {
    hideError();
    sendBg({ type: 'RECORDER_STATE_CHANGE', patch: { lastError: null } });
  });

  el.savedBannerClose.addEventListener('click', () => {
    el.savedBanner.classList.add('hidden');
    sendBg({ type: 'RECORDER_STATE_CHANGE', patch: { lastSavedId: null } });
  });

  el.btnQuickDownloadLast.addEventListener('click', () => {
    if (lastSavedId) downloadById(lastSavedId);
  });

  el.btnOpenLastInLibrary.addEventListener('click', () => {
    if (lastSavedId) {
      chrome.tabs.create({ url: chrome.runtime.getURL(`library.html?play=${encodeURIComponent(lastSavedId)}`) });
    } else {
      sendBg({ type: 'OPEN_LIBRARY' });
    }
  });

  el.btnRecoverAll.addEventListener('click', async () => {
    for (const s of orphanSessions) {
      await RecDB.recoverChunkSession(s.sessionId).catch(() => {});
    }
    await refreshRecordings();
  });

  el.btnDiscardOrphans.addEventListener('click', async () => {
    for (const s of orphanSessions) {
      await RecDB.deleteSessionChunks(s.sessionId).catch(() => {});
    }
    await refreshRecordings();
  });

  el.btnRecordScreen.addEventListener('click', handleStartScreen);
  el.btnRecordTab.addEventListener('click', handleStartTab);

  el.btnPauseResume.addEventListener('click', async () => {
    if (!currentState) return;
    await sendBg({ type: currentState.status === 'paused' ? 'RESUME_RECORDING' : 'PAUSE_RECORDING' });
  });

  el.btnStop.addEventListener('click', async () => {
    el.btnStop.disabled = true;
    await sendBg({ type: 'STOP_RECORDING' });
  });

  el.btnOpenLibrary.addEventListener('click', () => sendBg({ type: 'OPEN_LIBRARY' }));
  el.btnOpenLibraryLink.addEventListener('click', () => sendBg({ type: 'OPEN_LIBRARY' }));

  chrome.runtime.onMessage.addListener((message) => {
    if (message && message.type === 'STATE_UPDATED' && message.state) {
      const prevActive = currentState && currentState.active;
      renderState(message.state);
      if (prevActive && !message.state.active && message.state.lastSavedId) {
        showSavedBanner(
          message.state.lastSavedId,
          message.state.lastSavedTitle,
          message.state.lastSavedDurationMs,
          message.state.lastSavedSize,
          message.state.fellBackFromMp4
        );
        refreshRecordings();
      }
    }
  });

  const stateRes = await sendBg({ type: 'GET_STATE' });
  if (stateRes.ok && stateRes.state) {
    renderState(stateRes.state);
    if (!stateRes.state.active && stateRes.state.lastSavedId) {
      showSavedBanner(
        stateRes.state.lastSavedId,
        stateRes.state.lastSavedTitle,
        stateRes.state.lastSavedDurationMs,
        stateRes.state.lastSavedSize,
        stateRes.state.fellBackFromMp4
      );
    }
  }

  await refreshRecordings();
}

init();
