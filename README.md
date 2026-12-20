# Shadow Dub Studio

[Open the player](https://bharath130606.github.io/shadow-dub-studio/) to watch a local video and record your voice alongside it. Files stay on your device. No account or backend is required.

## Record an episode

1. Choose **Open Video**.
2. Select an English track under **Audio** or use **Open Audio** for a separate soundtrack.
3. Choose **Open Subtitles** for a UTF-8 SRT or WebVTT file. You can record without subtitles.
4. Enter fullscreen with **F**.
5. Use **CC** for subtitle size, colors, position, timestamps and timing. Choose a speed from 0.50× to 1.50×.
6. Seek anywhere and press **Record Along**. Allow microphone access if prompted.
7. Watch and speak naturally. The player shows seven lines by default and highlights speech as it happens.
8. Choose **Stop Recording** whenever you like. Recording also stops at the end of the video.
9. Choose **Video + My Voice** to replay with your own voice and the recorded speed changes.
10. Choose **Save Recording** to keep the take in this browser or **Continue Watching** to resume the episode where recording stopped.

You can open files in any order or drop them onto the player. Click a transcript line to seek. Scroll to look ahead, then use **Return to current line** to resume following. The search icon opens search and bookmarks. In fullscreen, move the pointer or tap to bring controls back.

## Audio and review

- Use headphones to prevent sound leaking into the microphone. Recording requires HTTPS or localhost, permission and MediaRecorder support. Use **Microphone → Test Microphone** to check the input and reveal available devices. The recorder receives only the selected microphone.
- **Record Dub** silences the soundtrack. Play/pause controls both the episode and recording on supported browsers. Seeking is locked during recording. Change speed at any time while recording.
- **My Voice Only** works without the video. **Original Audio** plays the selected soundtrack. **Compare A → B** plays the reference followed by your voice. **Record Again** starts another take from the same position.
- Use **…** in review to download the original microphone audio, adjust **Voice Timing**, discard an unsaved take or relink a renamed video of matching duration. Positive timing offsets delay the corresponding track. Voice, subtitle and external audio offsets are independent.
- English is preferred when track metadata identifies it. Selecting another known language updates that preference. **Settings** can disable automatic selection. External audio takes priority until you choose **Use Embedded** or remove the file. Short soundtracks leave the rest of the video silent.
- H.264/AAC MP4 has broad support. WebM, MKV and available audio tracks depend on browser codecs. Local extraction supports continuous AAC-LC in ordinary unencrypted, unfragmented MP4 and compatible MKV files. For other tracks, try a separate browser-playable audio file. Burned-in subtitles stay visible.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| Space | Play or pause |
| F / Escape | Toggle fullscreen / close panel or exit fullscreen |
| R / D | Start Record Along or stop recording / start Record Dub |
| V / M | Video + My Voice / My Voice Only |
| S / + / − | Toggle subtitles / increase size / decrease size |
| [ / ] | Slower / faster |
| Left / Right | Seek five seconds backward / forward when permitted |

## Storage and offline use

Open once online over HTTPS or localhost to cache the player. Close all studio tabs and reopen online to finish an update. Reselect your local files after reopening. Source videos and soundtracks are never saved by the app.

Recording uses compressed audio chunks in IndexedDB. At 64 kbps, allow about 29 MB per hour plus room for finalization and backups. Actual rates, quota and microphone latency vary. Keep the tab in front and the screen awake, especially on mobile. A browser without container fullscreen uses the viewport. A browser without reliable recorder pause may end the take on interruption.

After interruption, check **Saved Recordings → Review unsaved audio**. Only committed chunks can be recovered. A partial file may be unplayable. If storage fills, download the audio before leaving. Clearing site data, private browsing or browser eviction can remove local recordings.

**Saved Recordings** lets you play, rename, favorite, download, back up and delete individual recordings. **Settings → Backup and Restore** exports a library or video project and imports JSON backups, including v1.0 and v1.1. Check the replacement scope before restoring. Metadata-only restore retains existing audio. JSON files are limited to 48 MiB. Use individual audio downloads for larger recordings. Keep backups private.

## GitHub Pages and tests

The studio is a static site served from the repository root on GitHub Pages. Assets and service worker scope support the `/shadow-dub-studio/` subdirectory.

From the checkout named `shadow-dub-studio`:

```sh
python3 -m http.server 9010 --bind 127.0.0.1 --directory ..
```

[Open the local studio](http://localhost:9010/shadow-dub-studio/) or its [synthetic fixture generator](http://localhost:9010/shadow-dub-studio/tests/fixture.html).

Run the logic suite with Node.js 20 or later and the media suite with Python Playwright and Chromium. Set `CHROMIUM_EXECUTABLE` for a custom browser path. Install FFmpeg with H.264 encoding support for the synthetic MP4 and MKV tests. FFmpeg and Playwright are test tools only.

```sh
node --test
python3 tests/browser.py
```

Set `SHADOW_SCREENSHOTS` to a local output directory for synthetic browser captures. The Node suite simulates 30- and 90-minute sessions. The browser suite uses short media and a synthetic microphone.
