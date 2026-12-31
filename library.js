/*
 * Full Offline Recordings Library & Built-in Video Player
 */
'use strict';

const el = {
  btnNewRecording: document.getElementById('btnNewRecording'),
  btnEmptyRecord: document.getElementById('btnEmptyRecord'),
  recoverBanner: document.getElementById('recoverBanner'),
  recoverText: document.getElementById('recoverText'),
  btnRecoverAll: document.getElementById('btnRecoverAll'),
  btnDiscardOrphans: document.getElementById('btnDiscardOrphans'),
  searchInput: document.getElementById('searchInput'),
  sortSelect: document.getElementById('sortSelect'),
  summaryText: document.getElementById('summaryText'),
  btnClearAll: document.getElementById('btnClearAll'),
  storageDetail: document.getElementById('storageDetail'),
  persistLabel: document.getElementById('persistLabel'),
  storageFill: document.getElementById('storageFill'),
  libraryGrid: document.getElementById('libraryGrid'),
  libraryEmpty: document.getElementById('libraryEmpty'),
  playerModal: document.getElementById('playerModal'),
  modalTitle: document.getElementById('modalTitle'),
  modalClose: document.getElementById('modalClose'),
  modalVideo: document.getElementById('modalVideo'),
  modalMeta: document.getElementById('modalMeta'),
  modalRename: document.getElementById('modalRename'),
  modalDownload: document.getElementById('modalDownload'),
  modalDelete: document.getElementById('modalDelete'),
  toast: document.getElementById('toast')
};

let allRecordings = [];
let orphanSessions = [];
let currentSettings = null;
let activeModalRec = null;
let activeVideoUrl = null;
let toastTimer = null;

function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.add('hidden'), 2600);
}

function sendBg(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (res) => {
      void chrome.runtime.lastError;
      resolve(res || { ok: false });
    });
  });
}

async function downloadRecording(rec) {
  try {
    const blob = await RecDB.getRecordingBlob(rec.id);
    if (!blob) {
      showToast('Video file not found in offline cache.');
      return;
    }
    const filename = RecUtils.sanitizeFilename(rec.title, rec.fileExt);
    await RecUtils.downloadBlobOffline(blob, filename, currentSettings && currentSettings.saveAs);
    showToast('Offline download started: ' + filename);
  } catch (err) {
    showToast('Download failed: ' + (err && err.message ? err.message : String(err)));
  }
}

async function openPlayer(rec) {
  const blob = await RecDB.getRecordingBlob(rec.id);
  if (!blob) {
    showToast('Video file not found in offline cache.');
    return;
  }

  closePlayer();
  activeModalRec = rec;
  activeVideoUrl = URL.createObjectURL(blob);

  el.modalTitle.textContent = rec.title || 'Recording';
  const resText = rec.width && rec.height ? ` • ${rec.width}×${rec.height}` : '';
  el.modalMeta.textContent = `${RecUtils.formatDuration(rec.durationMs)} • ${RecUtils.formatBytes(rec.size)} • ${(rec.fileExt || 'webm').toUpperCase()}${resText} • ${RecUtils.formatDate(rec.createdAt)}`;
  el.modalVideo.src = activeVideoUrl;
  el.playerModal.classList.remove('hidden');
  try {
    await el.modalVideo.play();
  } catch (_) {}
}

function closePlayer() {
  el.playerModal.classList.add('hidden');
  el.modalVideo.pause();
  el.modalVideo.removeAttribute('src');
  el.modalVideo.load();
  if (activeVideoUrl) {
    URL.revokeObjectURL(activeVideoUrl);
    activeVideoUrl = null;
  }
  activeModalRec = null;
}

async function renameRec(rec) {
  const next = window.prompt('Rename recording:', rec.title || '');
  if (next === null) return;
  const trimmed = next.trim();
  if (!trimmed) return;
  const updated = await RecDB.renameRecording(rec.id, trimmed);
  if (updated) {
    showToast('Renamed recording.');
    if (activeModalRec && activeModalRec.id === rec.id) {
      activeModalRec = updated;
      el.modalTitle.textContent = updated.title;
    }
    await loadAll();
  }
}

async function deleteRec(rec) {
  const ok = window.confirm(`Delete "${rec.title}" from Chrome offline storage?`);
  if (!ok) return;
  await RecDB.deleteRecording(rec.id);
  if (activeModalRec && activeModalRec.id === rec.id) {
    closePlayer();
  }
  showToast('Deleted from cache.');
  await loadAll();
}

function renderGrid() {
  const query = el.searchInput.value.trim().toLowerCase();
  const sort = el.sortSelect.value;

  let list = allRecordings.slice();
  if (query) {
    list = list.filter((r) => String(r.title || '').toLowerCase().includes(query));
  }

  list.sort((a, b) => {
    switch (sort) {
      case 'oldest':
        return (a.createdAt || 0) - (b.createdAt || 0);
      case 'largest':
        return (b.size || 0) - (a.size || 0);
      case 'longest':
        return (b.durationMs || 0) - (a.durationMs || 0);
      case 'newest':
      default:
        return (b.createdAt || 0) - (a.createdAt || 0);
    }
  });

  el.libraryGrid.textContent = '';

  if (allRecordings.length === 0) {
    el.libraryEmpty.classList.remove('hidden');
    return;
  }
  el.libraryEmpty.classList.add('hidden');

  if (list.length === 0) {
    const emptySearch = document.createElement('div');
    emptySearch.className = 'card empty-state';
    emptySearch.style.gridColumn = '1 / -1';
    emptySearch.textContent = 'No recordings match your search.';
    el.libraryGrid.appendChild(emptySearch);
    return;
  }

  for (const rec of list) {
    const card = document.createElement('article');
    card.className = 'lib-card';

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'lib-thumb-wrap';
    thumbWrap.addEventListener('click', () => openPlayer(rec));

    if (rec.thumbnailDataUrl) {
      const img = document.createElement('img');
      img.src = rec.thumbnailDataUrl;
      img.alt = rec.title || 'Recording thumbnail';
      thumbWrap.appendChild(img);
    } else {
      const ph = document.createElement('span');
      ph.style.color = 'var(--text-dim)';
      ph.textContent = 'Click to play';
      thumbWrap.appendChild(ph);
    }

    const modePill = document.createElement('span');
    modePill.className = 'lib-mode-pill';
    modePill.textContent = rec.recovered ? 'Recovered' : (rec.mode === 'tab' ? 'Tab' : 'Screen');
    thumbWrap.appendChild(modePill);

    const durPill = document.createElement('span');
    durPill.className = 'lib-duration';
    durPill.textContent = RecUtils.formatDuration(rec.durationMs);
    thumbWrap.appendChild(durPill);

    const body = document.createElement('div');
    body.className = 'lib-card-body';

    const title = document.createElement('div');
    title.className = 'lib-title';
    title.textContent = rec.title || 'Recording';

    const meta = document.createElement('div');
    meta.className = 'lib-meta';
    const res = rec.width && rec.height ? ` • ${rec.width}×${rec.height}` : '';
    meta.textContent = `${RecUtils.formatDate(rec.createdAt)} • ${RecUtils.formatBytes(rec.size)} • ${(rec.fileExt || 'webm').toUpperCase()}${res}`;

    const actions = document.createElement('div');
    actions.className = 'lib-actions';

    const btnPlay = document.createElement('button');
    btnPlay.type = 'button';
    btnPlay.className = 'btn btn-secondary btn-xs';
    btnPlay.textContent = 'Play';
    btnPlay.addEventListener('click', () => openPlayer(rec));

    const btnDl = document.createElement('button');
    btnDl.type = 'button';
    btnDl.className = 'btn btn-success btn-xs';
    btnDl.textContent = 'Download';
    btnDl.addEventListener('click', () => downloadRecording(rec));

    const btnRename = document.createElement('button');
    btnRename.type = 'button';
    btnRename.className = 'btn btn-ghost btn-xs';
    btnRename.textContent = 'Rename';
    btnRename.addEventListener('click', () => renameRec(rec));

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'btn btn-danger btn-xs';
    btnDel.textContent = 'Delete';
    btnDel.addEventListener('click', () => deleteRec(rec));

    actions.appendChild(btnPlay);
    actions.appendChild(btnDl);
    actions.appendChild(btnRename);
    actions.appendChild(btnDel);

    body.appendChild(title);
    body.appendChild(meta);
    body.appendChild(actions);

    card.appendChild(thumbWrap);
    card.appendChild(body);
    el.libraryGrid.appendChild(card);
  }
}

async function loadAll() {
  const stateRes = await sendBg({ type: 'GET_STATE' });
  const activeSession = stateRes.ok && stateRes.state && stateRes.state.active ? stateRes.state.sessionId : null;

  const [items, est, orphans] = await Promise.all([
    RecDB.listRecordings(),
    RecDB.getStorageEstimate(),
    RecDB.listOrphanChunkSessions(activeSession)
  ]);

  allRecordings = items;
  orphanSessions = orphans;

  el.summaryText.textContent = `${items.length} recording${items.length === 1 ? '' : 's'} • ${RecUtils.formatBytes(est.recordingsBytes)}`;
  el.btnClearAll.disabled = items.length === 0 && orphans.length === 0;

  if (est.quota > 0) {
    el.storageDetail.textContent = `Offline cache: ${RecUtils.formatBytes(est.recordingsBytes)} of ${RecUtils.formatBytes(est.quota)} browser quota`;
    const pct = Math.min(100, Math.max(items.length ? 1.5 : 0, (est.usage / est.quota) * 100));
    el.storageFill.style.width = `${pct.toFixed(1)}%`;
  } else {
    el.storageDetail.textContent = `Offline cache: ${RecUtils.formatBytes(est.recordingsBytes)} used`;
    el.storageFill.style.width = items.length ? '5%' : '0%';
  }
  el.persistLabel.textContent = est.persisted ? 'Persistent storage enabled' : 'Local browser storage';

  if (orphans.length > 0) {
    const bytes = orphans.reduce((sum, o) => sum + o.bytes, 0);
    el.recoverText.textContent = `Found ${orphans.length} interrupted recording session${orphans.length > 1 ? 's' : ''} (${RecUtils.formatBytes(bytes)}). Recover to save as playable video.`;
    el.recoverBanner.classList.remove('hidden');
  } else {
    el.recoverBanner.classList.add('hidden');
  }

  renderGrid();
}

async function init() {
  currentSettings = await RecUtils.loadSettings();

  const openPopup = async () => {
    const res = await sendBg({ type: 'OPEN_SCREEN_RECORDER' });
    if (!res.ok) {
      showToast(res.hint || res.error || 'Click the REC icon in Chrome\'s toolbar to start recording.');
    }
  };
  el.btnNewRecording.addEventListener('click', openPopup);
  el.btnEmptyRecord.addEventListener('click', openPopup);
  el.searchInput.addEventListener('input', renderGrid);
  el.sortSelect.addEventListener('change', renderGrid);

  el.btnClearAll.addEventListener('click', async () => {
    const ok = window.confirm('Delete ALL saved recordings from Chrome offline cache? This cannot be undone.');
    if (!ok) return;
    closePlayer();
    await RecDB.clearAllRecordings();
    showToast('Offline cache cleared.');
    await loadAll();
  });

  el.btnRecoverAll.addEventListener('click', async () => {
    for (const o of orphanSessions) {
      await RecDB.recoverChunkSession(o.sessionId).catch(() => {});
    }
    showToast('Recovered interrupted recordings.');
    await loadAll();
  });

  el.btnDiscardOrphans.addEventListener('click', async () => {
    for (const o of orphanSessions) {
      await RecDB.deleteSessionChunks(o.sessionId).catch(() => {});
    }
    showToast('Discarded incomplete segments.');
    await loadAll();
  });

  el.modalClose.addEventListener('click', closePlayer);
  el.playerModal.addEventListener('click', (e) => {
    if (e.target === el.playerModal) closePlayer();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el.playerModal.classList.contains('hidden')) {
      closePlayer();
    }
  });

  el.modalRename.addEventListener('click', () => {
    if (activeModalRec) renameRec(activeModalRec);
  });
  el.modalDownload.addEventListener('click', () => {
    if (activeModalRec) downloadRecording(activeModalRec);
  });
  el.modalDelete.addEventListener('click', () => {
    if (activeModalRec) deleteRec(activeModalRec);
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message && message.type === 'STATE_UPDATED' && message.state && message.state.lastSavedId) {
      loadAll();
    }
  });

  await loadAll();

  const params = new URLSearchParams(window.location.search);
  const playId = params.get('play');
  if (playId) {
    const found = allRecordings.find((r) => r.id === playId);
    if (found) openPlayer(found);
  }
  const downloadId = params.get('download');
  if (downloadId) {
    const found = allRecordings.find((r) => r.id === downloadId);
    if (found) {
      await downloadRecording(found);
      openPlayer(found);
    }
  }
}

init();
