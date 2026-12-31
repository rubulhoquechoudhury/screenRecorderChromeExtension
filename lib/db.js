/*
 * IndexedDB offline browser storage layer for REC Offline Screen Recorder.
 * Separates metadata (`recordings`), video blobs (`blobs`), and crash-recovery
 * incremental recording chunks (`chunks`) so popup/library UI stays fast.
 */
(function (global) {
  'use strict';

  const DB_NAME = 'rec_offline_recorder_db';
  const DB_VERSION = 1;
  const STORE_RECORDINGS = 'recordings';
  const STORE_BLOBS = 'blobs';
  const STORE_CHUNKS = 'chunks';

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_RECORDINGS)) {
          const recStore = db.createObjectStore(STORE_RECORDINGS, { keyPath: 'id' });
          recStore.createIndex('createdAt', 'createdAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_BLOBS)) {
          db.createObjectStore(STORE_BLOBS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_CHUNKS)) {
          const chunkStore = db.createObjectStore(STORE_CHUNKS, { keyPath: ['sessionId', 'index'] });
          chunkStore.createIndex('sessionId', 'sessionId', { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        reject(req.error || new Error('Failed to open IndexedDB'));
      };
    });
    return dbPromise;
  }

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
    });
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  }

  async function requestPersistentStorage() {
    try {
      if (navigator.storage && navigator.storage.persist) {
        const already = await navigator.storage.persisted();
        if (!already) {
          return await navigator.storage.persist();
        }
        return true;
      }
    } catch (_) {
      // ignore
    }
    return false;
  }

  async function getStorageEstimate() {
    const recordings = await listRecordings();
    const recordingsBytes = recordings.reduce((sum, r) => sum + (Number(r.size) || 0), 0);
    let usage = recordingsBytes;
    let quota = 0;
    let persisted = false;
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        usage = est.usage || recordingsBytes;
        quota = est.quota || 0;
      }
      if (navigator.storage && navigator.storage.persisted) {
        persisted = await navigator.storage.persisted();
      }
    } catch (_) {
      // ignore
    }
    return {
      count: recordings.length,
      recordingsBytes,
      usage,
      quota,
      persisted
    };
  }

  async function saveRecording(meta, blob) {
    await requestPersistentStorage();
    const db = await openDb();
    const tx = db.transaction([STORE_RECORDINGS, STORE_BLOBS], 'readwrite');
    tx.objectStore(STORE_RECORDINGS).put(meta);
    tx.objectStore(STORE_BLOBS).put({ id: meta.id, blob: blob });
    await txDone(tx);
    return meta;
  }

  async function listRecordings() {
    const db = await openDb();
    const tx = db.transaction([STORE_RECORDINGS], 'readonly');
    const items = await reqToPromise(tx.objectStore(STORE_RECORDINGS).getAll());
    await txDone(tx);
    items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return items;
  }

  async function getRecordingMeta(id) {
    const db = await openDb();
    const tx = db.transaction([STORE_RECORDINGS], 'readonly');
    const item = await reqToPromise(tx.objectStore(STORE_RECORDINGS).get(id));
    await txDone(tx);
    return item || null;
  }

  async function getRecordingBlob(id) {
    const db = await openDb();
    const tx = db.transaction([STORE_BLOBS], 'readonly');
    const row = await reqToPromise(tx.objectStore(STORE_BLOBS).get(id));
    await txDone(tx);
    return row ? row.blob : null;
  }

  async function renameRecording(id, newTitle) {
    const db = await openDb();
    const tx = db.transaction([STORE_RECORDINGS], 'readwrite');
    const store = tx.objectStore(STORE_RECORDINGS);
    const meta = await reqToPromise(store.get(id));
    if (!meta) {
      await txDone(tx);
      return null;
    }
    meta.title = String(newTitle || '').trim() || meta.title;
    store.put(meta);
    await txDone(tx);
    return meta;
  }

  async function deleteRecording(id) {
    const db = await openDb();
    const tx = db.transaction([STORE_RECORDINGS, STORE_BLOBS], 'readwrite');
    tx.objectStore(STORE_RECORDINGS).delete(id);
    tx.objectStore(STORE_BLOBS).delete(id);
    await txDone(tx);
  }

  async function clearAllRecordings() {
    const db = await openDb();
    const tx = db.transaction([STORE_RECORDINGS, STORE_BLOBS, STORE_CHUNKS], 'readwrite');
    tx.objectStore(STORE_RECORDINGS).clear();
    tx.objectStore(STORE_BLOBS).clear();
    tx.objectStore(STORE_CHUNKS).clear();
    await txDone(tx);
  }

  /* Incremental chunk backup (survives crashes / unexpected close) */
  async function saveChunk(sessionId, index, blob) {
    if (!sessionId || !blob || !blob.size) return;
    const db = await openDb();
    const tx = db.transaction([STORE_CHUNKS], 'readwrite');
    tx.objectStore(STORE_CHUNKS).put({
      sessionId,
      index,
      blob,
      createdAt: Date.now()
    });
    await txDone(tx);
  }

  async function getSessionChunks(sessionId) {
    const db = await openDb();
    const tx = db.transaction([STORE_CHUNKS], 'readonly');
    const idx = tx.objectStore(STORE_CHUNKS).index('sessionId');
    const rows = await reqToPromise(idx.getAll(sessionId));
    await txDone(tx);
    rows.sort((a, b) => a.index - b.index);
    return rows;
  }

  async function deleteSessionChunks(sessionId) {
    const db = await openDb();
    const tx = db.transaction([STORE_CHUNKS], 'readwrite');
    const store = tx.objectStore(STORE_CHUNKS);
    const idx = store.index('sessionId');
    const keys = await reqToPromise(idx.getAllKeys(sessionId));
    for (const k of keys) {
      store.delete(k);
    }
    await txDone(tx);
  }

  async function listOrphanChunkSessions(excludeSessionId) {
    const db = await openDb();
    const tx = db.transaction([STORE_CHUNKS], 'readonly');
    const rows = await reqToPromise(tx.objectStore(STORE_CHUNKS).getAll());
    await txDone(tx);
    const map = new Map();
    for (const row of rows) {
      if (excludeSessionId && row.sessionId === excludeSessionId) continue;
      const cur = map.get(row.sessionId) || { sessionId: row.sessionId, chunks: 0, bytes: 0, updatedAt: 0 };
      cur.chunks += 1;
      cur.bytes += row.blob ? row.blob.size : 0;
      cur.updatedAt = Math.max(cur.updatedAt, row.createdAt || 0);
      map.set(row.sessionId, cur);
    }
    return Array.from(map.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async function recoverChunkSession(sessionId, metaOverrides) {
    const rows = await getSessionChunks(sessionId);
    if (!rows.length) return null;
    const mimeType = (rows[0].blob && rows[0].blob.type) || 'video/webm';
    const blob = new Blob(rows.map((r) => r.blob), { type: mimeType });
    const fileExt = mimeType.includes('mp4') ? 'mp4' : 'webm';
    const createdAt = rows[0].createdAt || Date.now();
    const meta = Object.assign(
      {
        id: sessionId,
        title: `Recovered Recording ${new Date(createdAt).toLocaleString()}`,
        createdAt,
        durationMs: 0,
        size: blob.size,
        mimeType,
        fileExt,
        mode: 'screen',
        width: 0,
        height: 0,
        thumbnailDataUrl: null,
        recovered: true
      },
      metaOverrides || {}
    );
    await saveRecording(meta, blob);
    await deleteSessionChunks(sessionId);
    return meta;
  }

  global.RecDB = {
    openDb,
    requestPersistentStorage,
    getStorageEstimate,
    saveRecording,
    listRecordings,
    getRecordingMeta,
    getRecordingBlob,
    renameRecording,
    deleteRecording,
    clearAllRecordings,
    saveChunk,
    getSessionChunks,
    deleteSessionChunks,
    listOrphanChunkSessions,
    recoverChunkSession
  };
})(typeof self !== 'undefined' ? self : window);
