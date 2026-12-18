# Frameweave

Grab still pictures from videos, frame by frame. Works in Chrome on a PC and on iPhone (added to the Home Screen).

**Everything stays on your device.** There is no server, no tracking and no outside code. The page's security policy blocks all network connections, and the app works offline after the first visit.

**Sound mode** (the **Weaver** button) is a separate page, `sound.html`, and the only part allowed online: lyrics search on lrclib.net, and the listening model from huggingface.co. Your videos and songs never leave the device. Switching back to Frames loads the fully offline page fresh.

## Using it

| | iPhone | PC |
|---|---|---|
| Open a video | **Open** | **Open video**, or drag a file onto the window |
| Step one frame | tap ◀▶ | ← → |
| Keep stepping | hold ◀▶ | hold ← → |
| Capture | big red button | Space |
| Play / pause | ▶ | K |
| Undo / delete | ↶ button, or × on a thumbnail | × on a thumbnail, **Clear** |
| Save | **Save all** → Save Images or Save to Files | **Save all to folder…** or **Download as .zip** |
| Jump to the sharpest frame nearby | **Sharpest** | **Sharpest** or S |
| Set range start / end | **[ Start** / **End ]** | [ / ] |
| Show sharp marks | **Find sharp** | **Find sharp** |
| Next / previous sharp mark | drag the timeline (it snaps) | Shift + ← → |
| Rotate the video 90° | **⟳** in the top bar | **⟳** or R (Shift + R turns back) |

- **Step** sets how many frames each step moves (1, 2, 4, 8, 15, 30, or # for your own number). It is remembered.
- Tap a thumbnail to jump back to that frame.
- Each frame can be captured only once per video. Trying again shows a warning and points at the existing thumbnail.
- **PNG** keeps full quality. **JPG** makes smaller files. You can switch before saving.
- **Sharpest** checks the frames half a second either side of where you are and jumps to the least blurry one. The little bar chart shows each frame's score (blue = sharpest, white = where you were); tap a bar to go there. If no frame clearly wins, it stays put and says so.
- **Range + Find sharp** scores every frame between **[ Start** and **End ]** (no range = whole video) and puts gold dots on the timeline at the sharp frames. Brighter dots stand out the most. Dragging the timeline snaps onto a dot, and onto the red lines of frames you already captured.
- **Few / Some / Many** sets how picky the marks are. **Capture N sharp** captures every marked frame in the range that isn't captured yet.
- Any tap on play, step, the timeline or the shutter stops a running scan.
- How sharpness is measured: each frame is shrunk, made grey, and every pixel is compared with its neighbours. Crisp edges score high, motion blur scores low. Scores are only compared between nearby frames of the same shot.
- **Captures are kept on this device** (in the browser's own storage) until you delete them. If the page reloads or iPhone closes the app, a banner offers **Restore** or **Discard** next time. Restored captures can be saved right away; tapping one jumps to its frame once you reopen the same video. On PC, closing the tab with unsaved captures asks first.
- File names look like `beach_trip_00-01-23_f2502.png` (video name, time, frame number). The first frame is frame 0.

## Sound mode

| | |
|---|---|
| Song over the video | **♪ Add a song**, then drag the gold box on the waveform to pick the part (or tap a lyric line) |
| Effects | Speed (pitch follows), Reverb, Bass, presets; **Video** = the video's own sound |
| Lyrics | **Add lyrics**: search lrclib.net, paste, load an .lrc file, or **Listen** (the app writes the words down from the song, or from the video's own sound when no song is added) |
| Fix lyrics | **Edit**: change words, tap a time to set it to now, ‹ › to nudge, × to delete, + Line |
| Timing | **Tap sync** (tap: line by line; press and hold: word by word), **Too early / Too late** |
| Looks | Classic, Karaoke, Typewriter, Quill (letter by letter), Fade (word by word), Pop; colours; S / M / L; font for each look (Default, Cormorant, Cormorant italic, Bodoni, Cinzel; kept in `fonts/`, SIL Open Font License); drag the lyrics on the video (snaps to the middle); pinch the video to resize them (PC: trackpad pinch or Ctrl + wheel) |
| Save | **Save video** plays it once and records the result (MP4 where the browser can) |

**Listen** uses Whisper base (`onnx-community/whisper-base_timestamped`, about 80 MB; small ran out of memory on the iPhone) running in the browser (`asr.worker.js`, library files in `vendor/`). The model is downloaded the first time only and kept in the browser's storage (`transformers-cache`), so later sessions start right away.

## Files

| File | What it does |
|---|---|
| `index.html` | The page, including the security policy that blocks the network |
| `app.css` | Look and layout (phone layout, PC layout from 900px wide) |
| `app.js` | Everything the app does |
| `mp4info.js` | Reads exact frame timing from MP4/MOV files (only the small index part, never the whole file) |
| `keep.js` | Keeps captures in the browser's storage on this device, so they survive a reload |
| `zip.js` | Builds the .zip download (own code, no libraries) |
| `sw.js` | Makes the app work offline |
| `manifest.webmanifest`, `icons/` | Home Screen app name and icon |
| `FRAMEWEAVE-SPEC.md`, `mockup.html`, `*.png` | The original plan and design |

## Putting it online (GitHub Pages)

1. Create a new **public** repository on github.com called `frameweave`.
2. Upload all the files in this folder (keep the `icons` folder).
3. In the repository go to **Settings → Pages**, set **Source** to "Deploy from a branch", pick `main` and `/ (root)`, and save.
4. After a minute it is live at `https://<your-username>.github.io/frameweave/`.

**When you change any file later:** open `sw.js` and bump `VERSION` (for example `fw-v1` → `fw-v2`). Otherwise phones keep showing the old version.

## Installing on iPhone

1. Open the GitHub Pages link in Safari.
2. Tap **Share → Add to Home Screen**.
3. Open it once from the Home Screen while online. After that it works in Airplane Mode.

## Known limits

- **iPhone stepping** can sometimes land one frame off. Holding ◀ (backwards) is choppier than holding ▶.
- **HDR iPhone videos** can look a bit flatter in captures. Frameweave keeps wide colour (Display P3) where the browser allows it.
- Captures don't keep the video's date or location.
- **Very large iPhone videos:** if Safari's Photos picker shows "Preparing…" or the file info shows a smaller resolution than expected, the picker made a compressed copy. Workaround: in the Photos app, share the video → **Save to Files**, then open it in Frameweave from **Files** instead.
- **Sharpness** judges the whole frame, not your subject: a sharp background can beat a blurry face. Grainy night video can score a bit high. Scanning only runs at full speed while the app is on screen.
- Captures live in memory until you save them. On iPhone, save every few dozen 4K captures.
- Formats: MP4 and MOV get exact frame timing. Other formats (e.g. WebM) estimate the frame rate (shown as `~30 fps`).

## Checked so far (PC, Chrome-based browser)

- Exact frame landing on a test video with burned-in frame numbers (first, middle, last frame; step sizes 1 and 4; arrow keys).
- Hold forward (about 10 steps per second), hold backward, release.
- Pressing play while holding, scrubbing while holding, mashing capture, playing to the end, opening a second video mid-hold.
- Saved files: correct frame in the image, correct names, .zip opens cleanly.
- Network requests and outside images are blocked by the security policy.

**Still to check yourself:** offline mode in real Chrome and on iPhone, a 2–3 GB iPhone video, Save to folder, and the iPhone share sheet.
