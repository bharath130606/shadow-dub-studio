# Shadow Dub Studio

Practice natural, expressive English by shadowing dialogue in your own local videos. Select a line or scene, listen, record your delivery, and compare it with the original. The studio runs entirely in the browser with no runtime dependencies.

[Open Shadow Dub Studio](https://bharath130606.github.io/shadow-dub-studio/)

## Quick start

1. Open the studio.
2. Choose **Open Video** and select a local video.
3. Choose **Open Subtitles** and select an SRT or WebVTT file.
4. Select a dialogue line in the transcript.
5. Set the speed to **0.75×** and listen to the segment.
6. Return to **1.00×**, choose **Listen & Repeat**, and speak during **Your turn**.
7. Choose **Dub the Scene**, put on headphones, and select **Record Dub**.
8. Select **A → B** to hear the original first and then your dub.
9. Choose **Own Words Challenge** and record the scene again using your own words.
10. Save your preferred take in the browser or download its audio.

## Practice tools

| Mode | What to do |
| --- | --- |
| Listen & Imitate | Listen for rhythm and stress, then speak along with the original. |
| Listen & Repeat | Listen, then repeat aloud in a speaking window equal to the playback time plus one second and any extra time you set. |
| Dub the Scene | Record your voice over the muted scene and compare your delivery with the original. |
| Own Words Challenge | Express the same meaning in your own words with the script hidden. Select **Reveal Dialogue** to check it. |

Use **Range Start** on the first line and **Range End** on the last, or Shift-click the last line after selecting the first. To practice without subtitles, seek to each endpoint and select **Set A** and **Set B**. Practice segments can be up to 120 seconds, including padding. The native video controls and **Play Full Video** play the full source.

In **Practice Settings**, adjust padding, repetition gaps, the speaking window, countdown, original volume, and subtitle timing. A positive subtitle offset delays the external subtitles. **Voice Timing** adjusts the active take independently in 50 ms steps or any signed offset from −3000 to +3000 ms. A positive voice offset delays the voice. **A · Original** and **B · My Dub** play the recorded range at normal speed. **Voice Only** works without the video.

| Key | Action |
| --- | --- |
| Space | Play or pause |
| Left / Right | Previous / next dialogue line |
| R | Replay segment |
| L / M / S | Toggle looping / original mute / subtitles |
| D | Start or stop recording |
| 1 / 2 / 3 | Original / my dub / A → B |
| F | Toggle bookmark |
| Escape | Stop the current activity |

## Files, microphone, and saved takes

- MP4 with H.264 video and AAC audio offers broad browser support. WebM and other formats work when the browser supports their codecs. MKV and files with multiple audio tracks depend on the browser and platform.
- Use UTF-8 SRT or WebVTT files, with or without a BOM. Video and subtitle filenames can differ. On desktop you can also drop the files onto the studio.
- Microphone recording requires HTTPS or localhost, browser permission, and MediaRecorder support. **Test Microphone** shows the input level. Select the correct input in your browser or device settings and wear headphones to limit sound leaking into the microphone.
- **Save Recording** stores your voice and its timing in IndexedDB. **Saved Takes** lets you rename, favorite, download, filter, and delete takes. Downloads use the actual audio format supplied by the browser.
- Reselect the original video after reopening the studio. Reselect subtitles to resume transcript practice. If the file was moved or renamed and its metadata no longer matches, open it and use **Relink to Open Video** for a take with a plausible duration.

## Offline use and backups

Visit online once on HTTPS or localhost so the service worker can cache the studio. Subsequent visits to the same URL can open offline, including when the browser offers an optional app install. Updates refresh the cached app files. Source media are opened from your device each time.

Browser data, including saved takes, can be removed by private browsing, storage limits, or clearing site data. Use **Backup** to export a complete JSON backup or a single video’s practice project. Backups can include voice recordings and are private. The metadata-only option excludes audio. The dialog estimates size before exporting. Export a single project or metadata only when a complete backup exceeds the 48 MiB limit.

Devices have separate local libraries. Transfer your work using JSON export and import. Confirm the replacement scope during restore. A metadata-only restore keeps audio already present in that browser. Use an audio download to keep an individual take or to recover a take when browser storage is full.

## GitHub Pages

After the pull request is merged, open **Settings → Pages** in this repository. Choose **Deploy from a branch**, select **main** and **/(root)**, then save. The HTML, CSS, JavaScript, and app icons are served directly from the repository. [Open the published URL](https://bharath130606.github.io/shadow-dub-studio/)

## Development and tests

From the checkout named `shadow-dub-studio`:

```sh
python3 -m http.server 9010 --bind 127.0.0.1 --directory ..
```

Open [http://localhost:9010/shadow-dub-studio/](http://localhost:9010/shadow-dub-studio/). The [test fixture generator](http://localhost:9010/shadow-dub-studio/tests/fixture.html) creates a short video with geometric frames and a test tone, plus matching SRT and VTT downloads.

Run the logic suite with Node.js 20 or later:

```sh
node --test
```

Run the headless browser suite with Python Playwright and Chromium:

```sh
python3 tests/browser.py
```

Set `CHROMIUM_EXECUTABLE` if Chromium is installed at a custom path. The browser suite starts its own local server under `/shadow-dub-studio/`, generates the fixtures in the browser, and uses Chromium’s synthetic microphone. Playwright is a test dependency only.

## Limitations

- Video decoding and audio format support depend on the browser. If synchronized dub playback fails, use **Voice Only** and **Original**.
- Microphone and playback latency vary by device. Voice Timing helps align the take with the scene. The automated media tests use synthetic audio.
- Switching apps, locking the screen, or losing microphone access can end a mobile recording. Keep the studio in the foreground during a take.
- Subtitles printed into video frames stay visible. Muting the original removes the entire track, including music and effects.
- Pronunciation review is manual. Dialogue and background audio remain mixed in the source.
- Voice and video combine during browser playback. Downloads contain standalone audio or a JSON backup.
- Device transfer is manual via JSON export and import.
