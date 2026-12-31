/*
 * Pure JS offline WebM duration fixer.
 * Chrome MediaRecorder emits WebM files without an Info.Duration field,
 * causing players to show Infinity / 0:00 until duration is written.
 * Safely patches only the leading EBML/Segment/Info prefix without copying the full video.
 */
(function (global) {
  'use strict';

  const ID_EBML = 0x1a45dfa3;
  const ID_SEGMENT = 0x18538067;
  const ID_SEEK_HEAD = 0x114d9b74;
  const ID_INFO = 0x1549a966;
  const ID_TIMECODE_SCALE = 0x2ad7b1;
  const ID_DURATION = 0x4489;

  function readVintId(bytes, offset) {
    if (offset >= bytes.length) return null;
    const first = bytes[offset];
    if (first === 0) return null;
    let mask = 0x80;
    let length = 1;
    while (length <= 4 && (first & mask) === 0) {
      mask >>= 1;
      length++;
    }
    if (length > 4 || offset + length > bytes.length) return null;
    let value = 0;
    for (let i = 0; i < length; i++) {
      value = value * 256 + bytes[offset + i];
    }
    return { value, length };
  }

  function readVintSize(bytes, offset) {
    if (offset >= bytes.length) return null;
    const first = bytes[offset];
    if (first === 0) return null;
    let mask = 0x80;
    let length = 1;
    while (length <= 8 && (first & mask) === 0) {
      mask >>= 1;
      length++;
    }
    if (length > 8 || offset + length > bytes.length) return null;
    let allOnes = (first & (mask - 1)) === (mask - 1);
    let value = first & (mask - 1);
    for (let i = 1; i < length; i++) {
      if (bytes[offset + i] !== 0xff) allOnes = false;
      value = value * 256 + bytes[offset + i];
    }
    return { value: allOnes ? -1 : value, length };
  }

  function encodeVintSize(value, fixedLength) {
    let length = fixedLength || 0;
    if (!length) {
      if (value < 0x7f) length = 1;
      else if (value < 0x3fff) length = 2;
      else if (value < 0x1fffff) length = 3;
      else if (value < 0x0fffffff) length = 4;
      else length = 8;
    }
    const maxVal = Math.pow(2, 7 * length) - 2;
    if (value > maxVal) return null;
    const out = new Uint8Array(length);
    let v = value;
    for (let i = length - 1; i >= 0; i--) {
      out[i] = v & 0xff;
      v = Math.floor(v / 256);
    }
    out[0] |= 1 << (8 - length);
    return out;
  }

  function readUint(bytes, offset, length) {
    let val = 0;
    for (let i = 0; i < length; i++) {
      val = val * 256 + bytes[offset + i];
    }
    return val;
  }

  function patchWebmHeaderBytes(bytes, durationMs) {
    if (!bytes || bytes.length < 32 || !(durationMs > 0)) return null;

    // 1. Parse EBML header
    const ebmlId = readVintId(bytes, 0);
    if (!ebmlId || ebmlId.value !== ID_EBML) return null;
    const ebmlSize = readVintSize(bytes, ebmlId.length);
    if (!ebmlSize || ebmlSize.value < 0) return null;
    const segmentOffset = ebmlId.length + ebmlSize.length + ebmlSize.value;

    // 2. Parse Segment header
    const segId = readVintId(bytes, segmentOffset);
    if (!segId || segId.value !== ID_SEGMENT) return null;
    const segSizePos = segmentOffset + segId.length;
    const segSize = readVintSize(bytes, segSizePos);
    if (!segSize) return null;

    let pos = segSizePos + segSize.length;
    let sawSeekHead = false;
    const scanLimit = Math.min(bytes.length, pos + 4096);

    // 3. Locate Info element inside Segment
    while (pos < scanLimit) {
      const id = readVintId(bytes, pos);
      if (!id) return null;
      const size = readVintSize(bytes, pos + id.length);
      if (!size || size.value < 0) return null;
      const dataStart = pos + id.length + size.length;
      const dataEnd = dataStart + size.value;

      if (id.value === ID_SEEK_HEAD) {
        sawSeekHead = true;
      }

      if (id.value === ID_INFO) {
        if (dataEnd > bytes.length) return null;

        let timecodeScale = 1000000;
        let durationDataOffset = -1;
        let durationLength = 0;

        let infoPos = dataStart;
        while (infoPos < dataEnd) {
          const childId = readVintId(bytes, infoPos);
          if (!childId) return null;
          const childSize = readVintSize(bytes, infoPos + childId.length);
          if (!childSize || childSize.value < 0) return null;
          const childDataStart = infoPos + childId.length + childSize.length;
          const childEnd = childDataStart + childSize.value;
          if (childEnd > dataEnd) return null;

          if (childId.value === ID_TIMECODE_SCALE && childSize.value <= 8) {
            timecodeScale = readUint(bytes, childDataStart, childSize.value) || 1000000;
          } else if (childId.value === ID_DURATION && (childSize.value === 4 || childSize.value === 8)) {
            durationDataOffset = childDataStart;
            durationLength = childSize.value;
          }
          infoPos = childEnd;
        }

        const durationUnits = (durationMs * 1000000) / timecodeScale;

        // Case A: Duration element already present -> overwrite in-place
        if (durationDataOffset >= 0) {
          const copy = new Uint8Array(bytes.slice(0, dataEnd));
          const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
          if (durationLength === 8) {
            view.setFloat64(durationDataOffset, durationUnits, false);
          } else {
            view.setFloat32(durationDataOffset, durationUnits, false);
          }
          return { prefix: copy, restOffset: dataEnd };
        }

        // Case B: No Duration yet -> insert only if there is no SeekHead to invalidate
        if (sawSeekHead) return null;

        const durationElem = new Uint8Array(11);
        durationElem[0] = 0x44;
        durationElem[1] = 0x89;
        durationElem[2] = 0x88; // VINT size = 8 bytes
        new DataView(durationElem.buffer).setFloat64(3, durationUnits, false);

        const newInfoBodyLen = size.value + durationElem.length;
        // Prefer preserving the original VINT byte width for Info size so layout stays clean.
        let newInfoSizeVint = encodeVintSize(newInfoBodyLen, size.length);
        if (!newInfoSizeVint) {
          // Safe only when Segment uses unknown size (common in MediaRecorder)
          if (segSize.value !== -1) return null;
          newInfoSizeVint = encodeVintSize(newInfoBodyLen, 0);
          if (!newInfoSizeVint) return null;
        }

        const delta = (newInfoSizeVint.length - size.length) + durationElem.length;
        const prefixLen = dataEnd + delta;
        const out = new Uint8Array(prefixLen);
        let writePos = 0;

        // Copy everything up to Info size field
        const beforeInfoSize = bytes.subarray(0, pos + id.length);
        out.set(beforeInfoSize, writePos);
        writePos += beforeInfoSize.length;

        // If Segment has a known finite size (rare in MediaRecorder), bump it
        if (segSize.value >= 0) {
          const newSegSizeVint = encodeVintSize(segSize.value + delta, segSize.length);
          if (!newSegSizeVint) return null;
          out.set(newSegSizeVint, segSizePos);
        }

        // Write new Info size
        out.set(newInfoSizeVint, writePos);
        writePos += newInfoSizeVint.length;

        // Copy original Info body
        const infoBody = bytes.subarray(dataStart, dataEnd);
        out.set(infoBody, writePos);
        writePos += infoBody.length;

        // Append Duration element
        out.set(durationElem, writePos);

        return { prefix: out, restOffset: dataEnd };
      }

      pos = dataEnd;
    }

    return null;
  }

  async function fixWebmDuration(blob, durationMs) {
    if (!blob || !(durationMs > 0)) return blob;
    const type = String(blob.type || '').toLowerCase();
    if (type && !type.includes('webm')) return blob;
    try {
      const headSize = Math.min(blob.size, 65536);
      const headBuffer = await blob.slice(0, headSize).arrayBuffer();
      const headBytes = new Uint8Array(headBuffer);
      const patched = patchWebmHeaderBytes(headBytes, durationMs);
      if (!patched) return blob;
      return new Blob([patched.prefix, blob.slice(patched.restOffset)], {
        type: blob.type || 'video/webm'
      });
    } catch (_) {
      return blob;
    }
  }

  global.WebmFix = {
    fixWebmDuration,
    patchWebmHeaderBytes
  };
})(typeof self !== 'undefined' ? self : window);
