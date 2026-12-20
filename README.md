# Shadow Dub Studio

Practice spoken English with your own videos. Select a dialogue, listen, record your delivery, and compare it with the reference. Videos, soundtracks, subtitles, and microphone recordings are processed locally in the browser.

[Open Shadow Dub Studio](https://bharath130606.github.io/shadow-dub-studio/)

## Everyday practice

1. Load an episode and matching subtitles.
2. Select English under **Audio Track**, or choose **Load External Audio** and open a separate English soundtrack.
3. Connect headphones.
4. Select a dialogue line or choose **Free Recording**.
5. Press **Record Along**.
6. Listen and speak with the character.
7. Press **Stop Recording**. Selected scenes also stop at their end.
8. Press **My Voice Only**.
9. Use **Compare A → B** to hear the reference and then your delivery.
10. Press **Record Again** or **Save Recording**.

English audio must already exist in the video or in a separate audio file. English subtitles cannot create an English dub.

## Choose and synchronize reference audio

- **Audio Track** shows the tracks the browser exposes and the tracks the studio can identify by inspecting the local container. English is preferred when its track metadata identifies it. Pick a different known language to remember that preference, or turn off automatic audio preference in **Practice Settings**. Tracks without useful metadata get a numbered label.
- Chrome and Edge may hide embedded tracks. The studio can extract AAC-LC from ordinary unencrypted, unfragmented MP4 files and supported local MKV files. MKV extraction supports continuous AAC-LC tracks with an AudioSpecificConfig and standard timing, including Xiph, fixed and EBML lacing. Video must already be playable in the browser. Fragmented MP4, encrypted or compressed Matroska audio, discontinuous timelines, unusual AAC profiles, DTS, AC-3 and E-AC-3 are outside local extraction support. A browser may offer some of those codecs through its own native track support.
- If a track is unavailable, **Load External Audio** accepts browser-supported M4A, AAC, MP3, WAV, Ogg, and WebM audio. The selected filename appears next to the controls. **Return to Original Audio** restores your embedded selection and **Remove External Audio** unloads the separate file.
- **External Audio Timing** adjusts sync in 50 ms steps or by a signed value from −10,000 to +10,000 ms. Positive values play the soundtrack later. The video controls timing when you seek, change speed, or loop. Subtitle Timing and Voice Timing have separate offsets. Reselect your files after reopening. The studio remembers the external correction for that video.

## Record and review

| Mode | What to do |
| --- | --- |
| Listen & Imitate | Listen for rhythm and stress, then speak along with the reference. |
| Listen & Repeat | Listen, then repeat during the speaking window. Adjust the extra time in Practice Settings. |
| Record Dub | Record your microphone over the muted scene at 1.00×. |
| Record Along | Listen to the selected reference while recording your microphone at the current playback speed. |
| Own Words Challenge | Record your version of a muted scene with the dialogue hidden. Select **Reveal Dialogue** to check it. |

**Selected Scene** can use a single line, a range made with **Range Start** and **Range End** or Shift-click, or a manual **Set A** / **Set B** segment. Segments can be up to 120 seconds, including padding. Enable the optional countdown in Practice Settings. **Free Recording** starts from the current position when the microphone is ready, works without subtitles, and stops when you choose **Stop Recording** or the video ends. A seek, pause, speed change, or buffering interruption can end the take at the last usable position.

Recording requires HTTPS or localhost, microphone permission, and MediaRecorder. **Test Microphone** shows the input level. After granting permission, choose a laptop or headset microphone in **Microphone** when the browser offers device selection. Use headphones to prevent the microphone picking up video sound. The recording contains the microphone input. Speakers can still leak sound into the microphone acoustically.

**My Voice Only** has its own playback, seek, and volume controls where provided by the browser. It works for saved takes without the video. **Original Audio** plays the current reference and **Video + My Voice** mutes the reference while playing your aligned voice. **Compare A → B** plays both in sequence at the captured speed and boundaries. Older v1.0 takes still play at 1.00×. Use **Voice Timing** to compensate for microphone latency in 50 ms steps or by a signed offset from −3,000 to +3,000 ms. Positive values play your voice later.

| Key | Action |
| --- | --- |
| Space / Left / Right | Play or pause / previous line / next line |
| R / L / M / S | Replay segment / toggle loop / toggle original mute / toggle subtitles |
| D / A / X / V | Record Dub or stop a take / Record Along / Stop Recording / My Voice Only |
| 1 / 2 / 3 | Original Audio / Video + My Voice / Compare A → B |
| F / Escape | Toggle bookmark / stop or cancel the current activity |

## Files, saved takes, and offline use

- MP4 with H.264 video and AAC audio has broad playback support. WebM and MKV playback depend on the browser and codecs. Use UTF-8 SRT or WebVTT subtitles. On desktop you can also drop the video and subtitles onto the studio.
- **Saved Takes** lets you rename, favorite, download, filter, and delete takes stored in IndexedDB. If a video was renamed and no longer matches its saved metadata, use **Relink to Open Video**. Mobile browsers may stop recording when you switch apps or lock the screen.
- Visit once on HTTPS or localhost to cache the studio for offline reopening. Close other studio tabs and reopen after a deployed update so the new service worker can take control. Reselect the video, subtitles, and any external soundtrack from your device.
- v1.0 recordings, preferences, bookmarks, and JSON backups still work. JSON backups preserve new take metadata and can include your recorded voice. The video and external soundtrack are represented by metadata only. If a full export would exceed 48 MiB, export a single project, choose metadata only, or download large voice recordings individually. A metadata-only restore retains matching voice recordings already in the browser.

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
