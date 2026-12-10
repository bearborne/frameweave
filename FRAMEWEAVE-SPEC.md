# Frameweave: project brief

Paste this file, or attach it with the mockup images, at the start of a new session and say **"Build this."**

## What it is
Frameweave is a web app for grabbing still pictures from videos, frame by frame. It replaces an unreliable iPhone frame-grab app that stopped capturing after you pressed play. **It must never get into a broken state.**

- **Runs in:** Chrome on a Windows PC, and on iPhone through Safari or Chrome, added to the Home Screen as an installable web app.
- **Hosted on:** GitHub Pages. The code is public on purpose, so anyone can check what it does.
- **Built in:** a folder on the user's Windows PC.
- **No Mac, no App Store.**

## Must-have features (version 1)
1. **Open a video:** from Photos or Files on iPhone, from disk on the PC. It must handle **2–3 GB videos**: open them straight from the device with an object URL and never read the whole file into memory.
2. **Playback:** play/pause and a timeline slider, plus the current timecode and frame number.
3. **Next frame and Previous frame buttons:**
   - **Tap:** moves one step.
   - **Hold:** after about 0.3 s, keeps stepping continuously (about 10 steps per second by default), like slow playback. **Release:** stops on that frame.
   - **PC:** ← → do the same, including holding the key.
4. **Step size:** one-tap choices 1, 2, 4, 8, 15, 30, plus "#" to type a custom number. A step size of 4 means each step moves 4 frames (frame 4, 8, 12…). It applies to tap, hold and the keys. The choice is remembered in localStorage.
5. **Capture button:** a big shutter that grabs exactly the frame on screen, whether the video is playing or paused. You can capture, move and capture again any number of times. Feedback: a short shutter flash, the thumbnail drops into the strip, and the count goes up. PC shortcut: Space.
6. **Captures list:**
   - **iPhone:** a thumbnail strip with frame numbers.
   - **PC:** a 2-column grid in a right sidebar with time and frame number.
   - The newest capture is outlined in the accent color.
   - Delete with × on a thumbnail, plus an **Undo last capture** button on iPhone.
7. **Save all:**
   - **iPhone:** opens the share sheet (`navigator.share` with files) → Save Images (to Photos) or Save to Files.
   - **PC:** "Save all to folder…" (File System Access API) or "Download as .zip". The zip must be built with your own code, with no outside libraries.
   - **File names:** `<videoname>_<hh-mm-ss>_f<frame>.png`
8. **Formats:**
   - **PNG (default):** lossless, at the video's full resolution.
   - **High-quality JPEG** as an option.
   - The PC shows the number of files and an estimated total size before saving.

## Privacy (top priority)
- **No server.** Videos and pictures never leave the device.
- **Content Security Policy** that blocks all network connections: `connect-src 'none'`, with no remote scripts, images or fonts. Everything is served from the app's own files.
- **Works offline** through a service worker after the first visit. The user's check: it still works in Airplane Mode.
- **No third-party libraries, analytics or tracking.** Keep the code small and readable.
- **Show a small status indicator:** "On device · offline" / "On device · network blocked".

## Accepted limitations
- **iPhone frame stepping** may occasionally land one frame off. On PC Chrome, aim for exact steps, e.g. using `requestVideoFrameCallback`.
- **HDR iPhone videos** may look slightly flatter in captures. Test this and improve it where possible.
- **Photo details:** captures don't keep the video's date or location.
- **Hold-to-step backwards** on iPhone may be choppier than forwards.

## Design (approved mockup: iphone.png, pc.png, mockup.html)
- **Overall feel:** minimal but full and lively. Modern, compact, intuitive, like a camera or editing tool.
- **Must not look like a generic AI-made website:** no gradients on UI elements, no glass or blur, no soft shadows on floating cards, no gradient text, no emoji icons, no oversized padding.
- **Colors:**
  - Dark, warm-neutral background: bg `#121110`, panel `#1a1917`, raised `#23211f`, lines `#2e2c29`.
  - Text `#ece8e2`, muted `#8e8880`, dim `#5d5852`.
  - **One accent, red-orange `#ff4d1f`**, used only on the shutter, the selected step size, the capture count, the capture marks on the timeline, and the newest thumbnail's outline.
- **Type:** the device's own font for the interface. **Monospaced numbers** for timecode and frame counts (e.g. `00:01:23.12`, `F 2,502`).
- **Shapes:** crisp edges, thin 1px lines, about 6px corner radius, solid colors.
- **iPhone layout, top to bottom:**
  - top bar: Open · file name and details (resolution · fps · size) · PNG/JPG switch
  - video (most of the screen)
  - timecode · privacy indicator · frame number
  - timeline with red-orange capture marks
  - step size row
  - controls: play · previous · **shutter (large)** · next · undo
  - "Captures N" + **Save all** (light button)
  - thumbnail strip
- **PC layout:**
  - top bar: Frameweave logo · Open video · file details · privacy indicator · format switch
  - video on the left, with the timeline and controls under it: timecode/frame on the left, buttons in the centre with key hints, step size on the right
  - captures sidebar on the right, 340px, with the Save buttons at the bottom
- **Motion:** quick and purposeful only: shutter flash, thumbnail drop-in, counter tick, a running indicator while holding a step button.

## Testing before handing over
- **PC:** test in Chrome.
- **iPhone:** test with a large (2–3 GB) iPhone video. Check opening speed, whether Safari's picker shrinks the video (if it does, document the Files-app workaround), and capture resolution.
- **Robustness:** try to break it: press play while holding step, mash capture, scrub during hold, open a second video mid-session.
- **Privacy:** confirm the security policy blocks a test network request, and that the app works offline.
