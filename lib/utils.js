/* Shared utility helpers for REC Offline Screen Recorder */
(function (global) {
  'use strict';

  function generateId() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return crypto.randomUUID();
    }
    return 'rec_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
  }

  function formatDuration(ms) {
    const totalSeconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const hrs = Math.floor(totalSeconds / 3600);
    const mins = Math.floor((totalSeconds % 3600) / 60);
    const secs = totalSeconds % 60;
    const mm = String(mins).padStart(2, '0');
    const ss = String(secs).padStart(2, '0');
    if (hrs > 0) {
      return `${String(hrs).padStart(2, '0')}:${mm}:${ss}`;
    }
    return `${mm}:${ss}`;
  }

  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
    const val = b / Math.pow(1024, i);
    return `${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
  }

  function formatDate(timestamp) {
    const d = new Date(timestamp || Date.now());
    try {
      return d.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch (_) {
      return d.toISOString().slice(0, 16).replace('T', ' ');
    }
  }

  function defaultTitle(mode, timestamp) {
    const d = new Date(timestamp || Date.now());
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const label = mode === 'tab' ? 'Tab' : 'Screen';
    return `${label} Recording ${stamp}`;
  }

  function sanitizeFilename(name, ext) {
    const cleaned = String(name || 'recording')
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90);
    const safeExt = String(ext || 'webm').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'webm';
    const base = cleaned || 'recording';
    return base.toLowerCase().endsWith('.' + safeExt) ? base : `${base}.${safeExt}`;
  }

  function pickRecorderMimeType(preferredFormat) {
    const webmCandidates = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm'
    ];
    const mp4Candidates = [
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4;codecs=avc1,mp4a.40.2',
      'video/mp4'
    ];

    const list = preferredFormat === 'mp4'
      ? mp4Candidates.concat(webmCandidates)
      : webmCandidates;

    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported) {
      for (const mime of list) {
        try {
          if (MediaRecorder.isTypeSupported(mime)) {
            return {
              mimeType: mime,
              fileExt: mime.startsWith('video/mp4') ? 'mp4' : 'webm',
              fellBackFromMp4: preferredFormat === 'mp4' && !mime.startsWith('video/mp4')
            };
          }
        } catch (_) {
          // ignore
        }
      }
    }

    return { mimeType: 'video/webm', fileExt: 'webm', fellBackFromMp4: preferredFormat === 'mp4' };
  }

  function getQualitySettings(quality) {
    switch (quality) {
      case '720p':
        return { maxWidth: 1280, maxHeight: 720, videoBitsPerSecond: 2500000, frameRate: 30 };
      case '1080p60':
        return { maxWidth: 1920, maxHeight: 1080, videoBitsPerSecond: 8000000, frameRate: 60 };
      case 'native':
        return { maxWidth: 3840, maxHeight: 2160, videoBitsPerSecond: 8000000, frameRate: 30 };
      case '1080p':
      default:
        return { maxWidth: 1920, maxHeight: 1080, videoBitsPerSecond: 5000000, frameRate: 30 };
    }
  }

  function isRestrictedUrl(url) {
    if (!url) return true;
    const lower = String(url).toLowerCase();
    return (
      lower.startsWith('chrome://') ||
      lower.startsWith('chrome-extension://') ||
      lower.startsWith('edge://') ||
      lower.startsWith('about:') ||
      lower.startsWith('view-source:') ||
      lower.startsWith('devtools://') ||
      lower.startsWith('https://chrome.google.com/webstore') ||
      lower.startsWith('https://chromewebstore.google.com')
    );
  }

  async function downloadBlobOffline(blob, filename, saveAs) {
    const objectUrl = URL.createObjectURL(blob);
    try {
      if (typeof chrome !== 'undefined' && chrome.downloads && chrome.downloads.download) {
        await new Promise((resolve, reject) => {
          chrome.downloads.download(
            {
              url: objectUrl,
              filename: filename,
              saveAs: Boolean(saveAs),
              conflictAction: 'uniquify'
            },
            (downloadId) => {
              const err = chrome.runtime && chrome.runtime.lastError;
              if (err) {
                reject(new Error(err.message));
              } else {
                resolve(downloadId);
              }
            }
          );
        });
      } else {
        const a = document.createElement('a');
        a.href = objectUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
      // Keep object URL alive long enough for Chrome's download manager to read the blob offline.
      setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
      return true;
    } catch (err) {
      // Fallback anchor download
      try {
        const a = document.createElement('a');
        a.href = objectUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
        return true;
      } catch (fallbackErr) {
        URL.revokeObjectURL(objectUrl);
        throw err;
      }
    }
  }

  function captureVideoThumbnail(videoEl, maxWidth) {
    try {
      const vw = videoEl.videoWidth || 640;
      const vh = videoEl.videoHeight || 360;
      if (!vw || !vh) return null;
      const targetW = Math.min(maxWidth || 320, vw);
      const targetH = Math.max(1, Math.round((targetW * vh) / vw));
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(videoEl, 0, 0, targetW, targetH);
      return canvas.toDataURL('image/jpeg', 0.72);
    } catch (_) {
      return null;
    }
  }

  const DEFAULT_SETTINGS = {
    quality: '1080p',
    format: 'webm',
    includeTabAudio: true,
    includeMic: false,
    autoDownload: false,
    saveAs: false
  };

  async function loadSettings() {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      return new Promise((resolve) => {
        chrome.storage.local.get(['settings'], (res) => {
          resolve(Object.assign({}, DEFAULT_SETTINGS, res && res.settings ? res.settings : {}));
        });
      });
    }
    return Object.assign({}, DEFAULT_SETTINGS);
  }

  async function saveSettings(partial) {
    const current = await loadSettings();
    const next = Object.assign({}, current, partial || {});
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      await new Promise((resolve) => {
        chrome.storage.local.set({ settings: next }, () => resolve());
      });
    }
    return next;
  }

  global.RecUtils = {
    DEFAULT_SETTINGS,
    generateId,
    formatDuration,
    formatBytes,
    formatDate,
    defaultTitle,
    sanitizeFilename,
    pickRecorderMimeType,
    getQualitySettings,
    isRestrictedUrl,
    downloadBlobOffline,
    captureVideoThumbnail,
    loadSettings,
    saveSettings
  };
})(typeof self !== 'undefined' ? self : window);
