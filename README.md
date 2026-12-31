# REC Offline Screen Recorder (Chrome Extension)

A Manifest V3 Chrome extension that records your screen, window, or active tab right from the **toolbar extension popup** (no extra window or side panel), saves recordings locally inside Chrome's offline browser storage (IndexedDB), and lets you preview and download videos anytime **without internet**.

## Features

- **All-in-One Extension Popup**: Clicking the REC toolbar icon opens everything directly in the popup — no extra Chrome window or side panel.
- **Choose Screen & Record**: Uses Chrome's native screen picker from a hidden offscreen document to capture your entire screen, an app window, or any Chrome tab with optional system/tab audio and microphone mixing.
- **Quick Record Tab (1-Click)**: Instant active tab recording from the popup while keeping tab audio audible.
- **Saved in Chrome Offline Storage (IndexedDB)**: Metadata and thumbnails are stored separately from large video blobs so the popup and library stay fast even with large recordings.
- **Download Anytime Without Internet**: Export `.webm` (or `.mp4` when supported by your Chrome build) straight from Chrome's local cache with zero network requests.
- **Accurate Video Duration**: Automatically patches Chrome's WebM header duration metadata on save so downloaded videos show their real duration and seek smoothly.
- **Crash-Safe Chunk Backup**: Saves video segments incrementally every 3 seconds so interrupted recordings can be recovered from the Library.
- **Offline Video Library**: Search, sort, preview, rename, download, delete, or clear the offline cache from a full-tab library page.

## How to Load in Chrome

1. Open Google Chrome and go to `chrome://extensions`.
2. Turn on **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked**.
4. Select this folder: `D:\chromex`.
5. Pin **REC Offline Screen Recorder** from the puzzle-piece extensions menu for quick access.

## Usage

1. Click the **REC** icon in Chrome's toolbar.
2. Adjust your audio, quality, format, or auto-download toggles directly in the popup.
3. Click:
   - **Choose Screen & Record** — pick your entire screen, any app window, or any Chrome tab.
   - **Quick Record Tab** — starts recording the active webpage immediately.
4. Click the **REC** icon anytime while recording to **Pause / Resume** or **Stop & Save** (recording continues even if the popup closes).
5. Once stopped, the video is saved in Chrome's local storage. Download it straight from the popup or click **Saved Recordings** to open the offline library.

## Files

- `manifest.json` — Chrome Manifest V3 configuration
- `background.js` — Service worker coordinating state, badge indicator, and offscreen capture
- `popup.html` / `popup.js` — Toolbar popup UI and controls
- `offscreen.html` / `offscreen.js` — Hidden offscreen recorder for both screen/window/tab (`getDisplayMedia` / `desktopCapture` fallback) and 1-click tab capture (`tabCapture`)
- `library.html` / `library.js` — Full offline library and video player
- `lib/db.js` — IndexedDB storage layer (`recordings`, `blobs`, `chunks`)
- `lib/webm-fix.js` — Offline WebM duration header patcher
- `lib/utils.js` — Formatting, codec selection, settings, and offline download helpers
- `styles.css` — Shared local dark UI stylesheet
- `icons/` — PNG icons generated from `logo.jpg`
