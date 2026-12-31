/*
 * Offscreen Document Recorder
 * Supports both:
 *  - Screen / Window / Any-Tab capture (getDisplayMedia, or desktopCapture streamId fallback)
 *  - 1-Click Active Tab capture (chrome.tabCapture streamId)
 * Keeps local tab audio audible (without echoing screen/system audio),
 * optionally mixes mic audio (if permission is granted), incrementally saves chunks
 * to IndexedDB, patches WebM duration, and stores final Blob offline.
 */
'use strict';

let activeRecorder = null;
let sourceStream = null;
let micStream = null;
let mixedStream = null;
let audioCtx = null;
let previewVideo = null;

let sessionId = null;
let sessionMode = 'screen';
let sessionTitle = '';
let sessionStartedAt = 0;
let pausedAt = 0;
let pausedAccumulatedMs = 0;
let chunkIndex = 0;
let recordedChunks = [];
let pendingChunkWrites = [];
let thumbnailDataUrl = null;
let selectedMimeInfo = null;
let currentSettings = null;
let videoDims = { width: 0, height: 0 };
let stopping = false;

function computeElapsedMs() {
  if (!sessionStartedAt) return 0;
  const end = pausedAt || Date.now();
  return Math.max(0, end - sessionStartedAt - pausedAccumulatedMs);
}

function sendBg(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (res) => {
      void chrome.runtime.lastError;
      resolve(res);
    });
  });
}

function cleanupStreams() {
  if (sourceStream) {
    sourceStream.getTracks().forEach((t) => {
      try { t.stop(); } catch (_) {}
    });
    sourceStream = null;
  }
  if (micStream) {
    micStream.getTracks().forEach((t) => {
      try { t.stop(); } catch (_) {}
    });
    micStream = null;
  }
  if (mixedStream) {
    mixedStream.getTracks().forEach((t) => {
      try { t.stop(); } catch (_) {}
    });
    mixedStream = null;
  }
  if (audioCtx) {
    try { audioCtx.close(); } catch (_) {}
    audioCtx = null;
  }
  if (previewVideo) {
    try {
      previewVideo.pause();
      previewVideo.srcObject = null;
      previewVideo.remove();
    } catch (_) {}
    previewVideo = null;
  }
}

async function captureThumbnailSoon(stream) {
  try {
    previewVideo = document.createElement('video');
    previewVideo.muted = true;
    previewVideo.playsInline = true;
    previewVideo.srcObject = stream;
    previewVideo.style.cssText = 'position:fixed;width:2px;height:2px;opacity:0;pointer-events:none;';
    document.body.appendChild(previewVideo);
    await previewVideo.play();

    setTimeout(() => {
      if (!previewVideo) return;
      videoDims = {
        width: previewVideo.videoWidth || 0,
        height: previewVideo.videoHeight || 0
      };
      const thumb = RecUtils.captureVideoThumbnail(previewVideo, 360);
      if (thumb) thumbnailDataUrl = thumb;
    }, 600);
  } catch (_) {
    // non-fatal
  }
}

async function beginRecordingFromStream(stream, { mode, title, settings, routeAudioToSpeakers }) {
  stopping = false;
  sourceStream = stream;
  sessionMode = mode;
  currentSettings = Object.assign({}, RecUtils.DEFAULT_SETTINGS, settings || {});
  const quality = RecUtils.getQualitySettings(currentSettings.quality);

  const tracks = [...stream.getVideoTracks()];
  const sourceAudioTracks = stream.getAudioTracks();

  let needsMicMix = false;
  if (currentSettings.includeMic) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false
      });
      needsMicMix = true;
    } catch (_) {
      // Offscreen documents cannot show mic prompts; silently continue without mic.
      micStream = null;
    }
  }

  if (sourceAudioTracks.length > 0 || needsMicMix) {
    audioCtx = new AudioContext();
    const dest = audioCtx.createMediaStreamDestination();

    if (sourceAudioTracks.length > 0) {
      const srcNode = audioCtx.createMediaStreamSource(new MediaStream(sourceAudioTracks));
      // Keep tab audio audible when using chrome.tabCapture; do not loop back screen/system audio.
      if (routeAudioToSpeakers) {
        srcNode.connect(audioCtx.destination);
      }
      srcNode.connect(dest);
    }

    if (micStream && micStream.getAudioTracks().length > 0) {
      const micNode = audioCtx.createMediaStreamSource(micStream);
      micNode.connect(dest);
    }

    dest.stream.getAudioTracks().forEach((t) => tracks.push(t));
  }

  mixedStream = new MediaStream(tracks);
  await captureThumbnailSoon(stream);

  sessionId = RecUtils.generateId();
  sessionStartedAt = Date.now();
  pausedAt = 0;
  pausedAccumulatedMs = 0;
  chunkIndex = 0;
  recordedChunks = [];
  pendingChunkWrites = [];
  thumbnailDataUrl = null;
  videoDims = { width: 0, height: 0 };

  const cleanTitle = String(title || '').trim();
  sessionTitle = cleanTitle
    ? cleanTitle.slice(0, 60)
    : RecUtils.defaultTitle(mode, sessionStartedAt);

  selectedMimeInfo = RecUtils.pickRecorderMimeType(currentSettings.format);

  const recorderOptions = { videoBitsPerSecond: quality.videoBitsPerSecond };
  if (selectedMimeInfo.mimeType) {
    recorderOptions.mimeType = selectedMimeInfo.mimeType;
  }

  try {
    activeRecorder = new MediaRecorder(mixedStream, recorderOptions);
  } catch (_) {
    selectedMimeInfo = {
      mimeType: 'video/webm',
      fileExt: 'webm',
      fellBackFromMp4: currentSettings.format === 'mp4'
    };
    activeRecorder = new MediaRecorder(mixedStream);
  }

  activeRecorder.ondataavailable = (event) => {
    if (!event.data || event.data.size === 0) return;
    recordedChunks.push(event.data);
    const idx = chunkIndex++;
    const p = RecDB.saveChunk(sessionId, idx, event.data).catch(() => {});
    pendingChunkWrites.push(p);
  };

  activeRecorder.onerror = async (event) => {
    const errMsg = (event.error && event.error.message) || 'MediaRecorder encountered an error.';
    cleanupStreams();
    activeRecorder = null;
    await sendBg({ type: 'RECORDING_ERROR', source: 'offscreen', error: errMsg });
  };

  activeRecorder.onstop = async () => {
    await finalizeRecording();
  };

  // If the shared screen/window/tab stops externally ("Stop sharing" bar), finalize cleanly.
  const mainVideoTrack = stream.getVideoTracks()[0];
  if (mainVideoTrack) {
    mainVideoTrack.addEventListener('ended', () => {
      stopCapture();
    });
  }

  activeRecorder.start(3000);

  await sendBg({
    type: 'RECORDER_STATE_CHANGE',
    patch: {
      active: true,
      status: 'recording',
      mode,
      sessionId,
      title: sessionTitle,
      startedAt: sessionStartedAt,
      pausedAccumulatedMs: 0,
      pausedAt: 0,
      lastError: null,
      fellBackFromMp4: selectedMimeInfo.fellBackFromMp4
    }
  });
}

async function startTabCapture(message) {
  if (activeRecorder && activeRecorder.state !== 'inactive') {
    throw new Error('Already recording.');
  }

  const settings = Object.assign({}, RecUtils.DEFAULT_SETTINGS, message.settings || {});
  const quality = RecUtils.getQualitySettings(settings.quality);

  const constraints = {
    audio: settings.includeTabAudio
      ? {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: message.streamId
          }
        }
      : false,
    video: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: message.streamId,
        maxWidth: quality.maxWidth,
        maxHeight: quality.maxHeight,
        maxFrameRate: quality.frameRate
      }
    }
  };

  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  await beginRecordingFromStream(stream, {
    mode: 'tab',
    title: message.tabTitle || '',
    settings,
    routeAudioToSpeakers: true
  });
}

async function startScreenCapture(message) {
  if (activeRecorder && activeRecorder.state !== 'inactive') {
    throw new Error('Already recording.');
  }

  const settings = Object.assign({}, RecUtils.DEFAULT_SETTINGS, message.settings || {});
  const quality = RecUtils.getQualitySettings(settings.quality);

  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: {
      width: { ideal: quality.maxWidth },
      height: { ideal: quality.maxHeight },
      frameRate: { ideal: quality.frameRate, max: quality.frameRate }
    },
    audio: Boolean(settings.includeTabAudio)
  });

  await beginRecordingFromStream(stream, {
    mode: 'screen',
    title: '',
    settings,
    routeAudioToSpeakers: false
  });
}

async function startDesktopCapture(message) {
  if (activeRecorder && activeRecorder.state !== 'inactive') {
    throw new Error('Already recording.');
  }

  const settings = Object.assign({}, RecUtils.DEFAULT_SETTINGS, message.settings || {});
  const quality = RecUtils.getQualitySettings(settings.quality);
  const wantAudio = Boolean(settings.includeTabAudio && message.canRequestAudioTrack);

  const constraints = {
    audio: wantAudio
      ? {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: message.streamId
          }
        }
      : false,
    video: {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: message.streamId,
        maxWidth: quality.maxWidth,
        maxHeight: quality.maxHeight,
        maxFrameRate: quality.frameRate
      }
    }
  };

  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  await beginRecordingFromStream(stream, {
    mode: 'screen',
    title: '',
    settings,
    routeAudioToSpeakers: false
  });
}

async function finalizeRecording() {
  const savedSessionId = sessionId;
  const durationMs = computeElapsedMs();
  await sendBg({
    type: 'RECORDER_STATE_CHANGE',
    patch: { status: 'saving' }
  });

  try {
    await Promise.allSettled(pendingChunkWrites);

    // Grab thumbnail last-chance before stopping video
    if (!thumbnailDataUrl && previewVideo && previewVideo.videoWidth > 0) {
      videoDims = { width: previewVideo.videoWidth, height: previewVideo.videoHeight };
      thumbnailDataUrl = RecUtils.captureVideoThumbnail(previewVideo, 360);
    }

    cleanupStreams();

    const actualType = (activeRecorder && activeRecorder.mimeType) || selectedMimeInfo.mimeType || 'video/webm';
    const rawBlob = new Blob(recordedChunks, { type: actualType });
    recordedChunks = [];

    if (!rawBlob.size) {
      await RecDB.deleteSessionChunks(savedSessionId).catch(() => {});
      activeRecorder = null;
      await sendBg({
        type: 'RECORDING_ERROR',
        source: 'offscreen',
        error: 'Recording was empty (no video data captured).'
      });
      return;
    }

    const finalBlob = actualType.includes('webm')
      ? await WebmFix.fixWebmDuration(rawBlob, durationMs)
      : rawBlob;

    const fileExt = actualType.includes('mp4') ? 'mp4' : 'webm';
    const meta = {
      id: savedSessionId,
      title: sessionTitle,
      createdAt: sessionStartedAt,
      durationMs,
      size: finalBlob.size,
      mimeType: finalBlob.type || actualType,
      fileExt,
      mode: sessionMode,
      width: videoDims.width,
      height: videoDims.height,
      thumbnailDataUrl
    };

    await RecDB.saveRecording(meta, finalBlob);
    await RecDB.deleteSessionChunks(savedSessionId).catch(() => {});

    activeRecorder = null;
    await sendBg({
      type: 'RECORDING_SAVED',
      source: 'offscreen',
      meta,
      autoDownload: Boolean(currentSettings && currentSettings.autoDownload),
      fellBackFromMp4: Boolean(selectedMimeInfo && selectedMimeInfo.fellBackFromMp4)
    });
  } catch (err) {
    cleanupStreams();
    activeRecorder = null;
    await sendBg({
      type: 'RECORDING_ERROR',
      source: 'offscreen',
      error: err && err.message ? err.message : 'Failed to save recording.'
    });
  }
}

function pauseCapture() {
  if (!activeRecorder || activeRecorder.state !== 'recording') return;
  try {
    activeRecorder.pause();
    pausedAt = Date.now();
    sendBg({
      type: 'RECORDER_STATE_CHANGE',
      patch: { status: 'paused', pausedAt }
    });
  } catch (_) {}
}

function resumeCapture() {
  if (!activeRecorder || activeRecorder.state !== 'paused') return;
  try {
    activeRecorder.resume();
    if (pausedAt) {
      pausedAccumulatedMs += Math.max(0, Date.now() - pausedAt);
      pausedAt = 0;
    }
    sendBg({
      type: 'RECORDER_STATE_CHANGE',
      patch: { status: 'recording', pausedAt: 0, pausedAccumulatedMs }
    });
  } catch (_) {}
}

function stopCapture() {
  if (stopping) return;
  stopping = true;
  if (!activeRecorder || activeRecorder.state === 'inactive') {
    cleanupStreams();
    return;
  }
  if (pausedAt) {
    pausedAccumulatedMs += Math.max(0, Date.now() - pausedAt);
    pausedAt = 0;
  }
  try {
    activeRecorder.stop();
  } catch (_) {
    finalizeRecording();
  }
}

function classifyScreenError(err) {
  const name = (err && err.name) || '';
  const msg = (err && err.message) || '';
  const lower = msg.toLowerCase();

  if (name === 'AbortError' || (name === 'NotAllowedError' && !lower.includes('activation') && !lower.includes('gesture'))) {
    return { cancelled: true, needsFallback: false, message: 'Screen selection was cancelled.' };
  }
  if (
    name === 'InvalidStateError' ||
    name === 'NotSupportedError' ||
    name === 'SecurityError' ||
    lower.includes('activation') ||
    lower.includes('gesture')
  ) {
    return { cancelled: false, needsFallback: true, message: msg || 'Screen picker requires fallback.' };
  }
  return { cancelled: false, needsFallback: false, message: msg || 'Could not start screen recording.' };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;
  switch (message.type) {
    case 'OFFSCREEN_START':
      startTabCapture(message)
        .then(() => sendResponse({ ok: true }))
        .catch(async (err) => {
          cleanupStreams();
          activeRecorder = null;
          const errMsg = err && err.message ? err.message : 'Could not start tab recording.';
          await sendBg({ type: 'RECORDING_ERROR', source: 'offscreen', error: errMsg });
          sendResponse({ ok: false, error: errMsg });
        });
      return true;

    case 'OFFSCREEN_START_SCREEN':
      startScreenCapture(message)
        .then(() => sendResponse({ ok: true }))
        .catch(async (err) => {
          cleanupStreams();
          activeRecorder = null;
          const info = classifyScreenError(err);
          if (!info.cancelled && !info.needsFallback) {
            await sendBg({ type: 'RECORDING_ERROR', source: 'offscreen', error: info.message });
          }
          sendResponse({
            ok: false,
            cancelled: info.cancelled,
            needsFallback: info.needsFallback,
            error: info.message
          });
        });
      return true;

    case 'OFFSCREEN_START_DESKTOP':
      startDesktopCapture(message)
        .then(() => sendResponse({ ok: true }))
        .catch(async (err) => {
          cleanupStreams();
          activeRecorder = null;
          const errMsg = err && err.message ? err.message : 'Could not start screen recording.';
          await sendBg({ type: 'RECORDING_ERROR', source: 'offscreen', error: errMsg });
          sendResponse({ ok: false, error: errMsg });
        });
      return true;

    case 'OFFSCREEN_PAUSE':
      pauseCapture();
      sendResponse({ ok: true });
      return false;

    case 'OFFSCREEN_RESUME':
      resumeCapture();
      sendResponse({ ok: true });
      return false;

    case 'OFFSCREEN_STOP':
      stopCapture();
      sendResponse({ ok: true });
      return false;

    default:
      return false;
  }
});
