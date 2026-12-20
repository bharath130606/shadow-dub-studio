"""Headless Chromium checks using generated video and the browser's fake microphone."""
import array
import base64
import functools
import http.server
import json
import math
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import wave

from playwright.sync_api import expect, sync_playwright


ROOT = pathlib.Path(__file__).resolve().parents[1]
PREFIX = "/shadow-dub-studio/"
FFMPEG = shutil.which("ffmpeg")


def write_tone(path, frequency, seconds):
    rate = 48000
    signal = array.array("h", (
        round(11000 * math.sin(2 * math.pi * frequency * i / rate)) for i in range(int(rate * seconds))
    ))
    if sys.byteorder != "little":
        signal.byteswap()
    with wave.open(str(path), "wb") as output:
        output.setparams((1, 2, rate, 0, "NONE", "not compressed"))
        output.writeframes(signal.tobytes())


def multi_audio_fixtures(folder):
    ffmpeg = [FFMPEG, "-v", "error", "-y"]
    source = ffmpeg + [
        "-f", "lavfi", "-i", "color=c=navy:s=320x180:r=24:d=6",
        "-f", "lavfi", "-i", "sine=f=220:r=48000:d=6",
        "-f", "lavfi", "-i", "sine=f=440:r=48000:d=6",
        "-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-metadata:s:a:0", "language=jpn", "-metadata:s:a:1", "language=eng",
    ]
    mp4, mkv, unsupported = (folder / name for name in ("bilingual.mp4", "bilingual.mkv", "unsupported.mp4"))
    for args in (source + [str(mp4)], ffmpeg + ["-i", str(mp4), "-map", "0", "-c", "copy", str(mkv)],
                 source + ["-c:a:1", "ac3", str(unsupported)]):
        subprocess.run(args, check=True, capture_output=True)
    return {path.suffix: path for path in (mp4, mkv)} | {"unsupported": unsupported}



class SiteHandler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path == PREFIX + "sw.js" and getattr(self.server, "legacy_worker", False):
            # Reproduce the previous scoped cache and shell from the old worker.
            source = (ROOT / "sw.js").read_text().replace('"1.2.0"', '"1.1.0"')
            content = "\n".join(line for line in source.splitlines() if '"./js/captions.js"' not in line).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/javascript")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)
            return
        if not self.path.startswith(PREFIX):
            self.send_error(404)
            return
        self.path = self.path[len(PREFIX) - 1:]
        super().do_GET()

    def log_message(self, *_):
        pass


class BrowserStudio(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = http.server.ThreadingHTTPServer(
            ("127.0.0.1", 0), functools.partial(SiteHandler, directory=str(ROOT))
        )
        cls.addClassCleanup(cls.server.server_close)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.addClassCleanup(cls.server.shutdown)
        cls.url = f"http://127.0.0.1:{cls.server.server_port}{PREFIX}"
        cls.runner = sync_playwright().start()
        cls.addClassCleanup(cls.runner.stop)
        executable = os.environ.get("CHROMIUM_EXECUTABLE") or shutil.which("chromium")
        directory = tempfile.TemporaryDirectory(prefix="shadow-dub-fixtures-", dir=ROOT)
        cls.addClassCleanup(directory.cleanup)
        folder = pathlib.Path(directory.name)
        mic = folder / "microphone-880hz.wav"
        cls.external_wave = folder / "external-440hz.wav"
        write_tone(mic, 880, 3)
        write_tone(cls.external_wave, 440, 2.8)
        cls.multilingual = multi_audio_fixtures(folder) if FFMPEG else {}
        cls.browser = cls.runner.chromium.launch(
            executable_path=executable,
            args=[
                "--use-fake-device-for-media-stream", "--disable-dev-shm-usage",
                f"--use-file-for-fake-audio-capture={mic}",
            ],
        )
        cls.addClassCleanup(cls.browser.close)
        cls.fixtures = {}
        context = cls.browser.new_context(accept_downloads=True)
        try:
            page = context.new_page()
            page.goto(cls.url + "tests/fixture.html")
            page.locator("#generate").click()
            expect(page.locator("#fixture-status")).to_have_text("Fixtures ready.", timeout=18000)
            for link in page.locator("#fixture-files a").all():
                with page.expect_download() as transfer:
                    link.click()
                file = transfer.value
                path = pathlib.Path(directory.name) / file.suggested_filename
                file.save_as(path)
                cls.fixtures[path.suffix] = path
        finally:
            context.close()
        cls.video_extension = ".webm" if ".webm" in cls.fixtures else ".mp4"

    def setUp(self):
        self.context = self.browser.new_context(
            viewport={"width": 1366, "height": 768}, accept_downloads=True
        )
        self.addCleanup(self.context.close)
        self.context.add_init_script("""
          window.micRequests = [];
          window.micTracks = [];
          window.recorderInputs = [];
          window.MediaRecorder = new Proxy(MediaRecorder, {
            construct(Target, args) {
              recorderInputs.push(args[0].getTracks());
              return new Target(...args);
            },
          });
          const openMicrophone = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
          navigator.mediaDevices.getUserMedia = async constraints => {
            window.micRequests.push(constraints);
            const stream = await openMicrophone(constraints);
            window.micTracks.push(...stream.getTracks());
            return stream;
          };
          window.phases = [];
          window.phaseStarts = [];
          window.mixedAudio = false;
          addEventListener("DOMContentLoaded", () => {
            const activity = document.getElementById("activity");
            const video = document.getElementById("video");
            const voice = document.getElementById("voice");
            const check = () => {
              if (!video.paused && !voice.paused && !video.muted && video.volume > 0) window.mixedAudio = true;
            };
            for (const element of [video, voice]) {
              for (const event of ["playing", "volumechange", "timeupdate"]) element.addEventListener(event, check);
            }
            new MutationObserver(() => {
              if (window.phases.at(-1) !== activity.dataset.phase) {
                window.phases.push(activity.dataset.phase);
                window.phaseStarts.push([activity.dataset.phase, video.currentTime, video.muted, video.playbackRate]);
              }
              check();
            }).observe(activity, {attributes: true, attributeFilter: ["data-phase"]});
          });
        """)
        self.page = self.context.new_page()
        self.page.set_default_timeout(7000)
        self.errors = []
        self.page.on("pageerror", lambda error: self.errors.append(str(error)))
        self.page.on("console", self.log_console)
        self.page.on("response", lambda response: self.errors.append(f"{response.status} {response.url}")
                     if response.status >= 400 else None)
        self.page.on("request", lambda request: self.errors.append("External request " + request.url)
                     if request.url.startswith(("http:", "https:")) and not request.url.startswith(self.url) else None)
        self.page.goto(self.url)
        expect(self.page.get_by_role("heading", name="Shadow Dub Studio")).to_be_visible()

    def tearDown(self):
        self.assertEqual(self.errors, [], "Unexpected application or asset errors")

    def log_console(self, message):
        if message.type == "error":
            self.errors.append(message.text)

    def load(self, extension):
        kind = "video" if extension == self.video_extension else "subtitle"
        self.page.locator(f"#{kind}-file").set_input_files(self.fixtures[extension])
        expect(self.page.locator(f"#{kind}-info")).to_contain_text("test-scene" + extension)

    def open_scene(self, extension=".srt"):
        self.load(self.video_extension)
        self.load(extension)

    def click(self, element):
        self.page.locator("#" + element).click()

    def settings(self, values):
        subtitles = "#subtitle-offset" in values
        self.click("appearance" if subtitles else "settings-button")
        for selector, value in values.items():
            field = self.page.locator(selector)
            if isinstance(value, bool):
                field.set_checked(value)
            else:
                field.fill(str(value))
                field.press("Tab")
        if subtitles:
            self.click("appearance")
        else:
            self.page.locator("#settings-dialog [data-close]").click()

    def record(self, *, save=False):
        self.context.grant_permissions(["microphone"])
        self.click("record")
        expect(self.page.locator("#activity")).to_have_attribute("data-phase", "recording", timeout=9000)
        self.assertTrue(self.page.locator("#video").evaluate("(video) => video.muted"))
        self.page.wait_for_function("() => video.currentTime > 1.55")
        self.click("stop-recording")
        expect(self.page.locator("#take-info")).to_contain_text("Unsaved take", timeout=6000)
        self.assertEqual(self.page.evaluate("micRequests"), [{
            "audio": {"echoCancellation": True, "noiseSuppression": True, "autoGainControl": True}, "video": False,
        }])
        self.assertEqual(self.page.evaluate("micTracks.map(track => track.readyState)"), ["ended"])
        self.assertTrue(self.page.locator("#video").evaluate("(video) => video.paused"))
        if save:
            self.click("save-take")
            expect(self.page.locator("#save-take")).to_have_text("Saved")

    def load_multilingual(self, key=".mp4"):
        source = self.multilingual[key]
        self.page.locator("#video-file").set_input_files(source)
        expect(self.page.locator("#video-info")).to_contain_text(source.name)

    def load_external(self):
        self.page.locator("#external-file").set_input_files(self.external_wave)
        expect(self.page.locator("#reference-status")).to_contain_text("External audio active · external-440hz.wav")

    def analyze_reference(self):
        # Observe the audio elements' actual decoded output in Chromium.
        self.page.evaluate("""async () => {
          const context = new AudioContext();
          window.analysers = new Map();
          for (const selector of ['#reference-audio', '#video']) {
            const element = document.querySelector(selector);
            const analyser = context.createAnalyser();
            analyser.fftSize = 8192;
            context.createMediaElementSource(element).connect(analyser);
            analyser.connect(context.destination);
            analysers.set(selector, analyser);
          }
          await context.resume();
          window.hasTone = ([selector, tone, competing]) => {
            const analyser = analysers.get(selector);
            const bins = new Float32Array(analyser.frequencyBinCount);
            analyser.getFloatFrequencyData(bins);
            const peak = frequency => {
              const index = Math.round(frequency * analyser.fftSize / context.sampleRate);
              return Math.max(...bins.slice(index - 1, index + 2));
            };
            return peak(tone) > -40 && peak(tone) > peak(competing) + 17;
          };
        }""")

    def tone(self, selector, expected, competing):
        self.page.wait_for_function("args => hasTone(args)", arg=[selector, expected, competing])

    def saved_audio(self):
        return self.page.evaluate("""async () => {
          const { Library } = await import('./js/storage.js');
          const takes = await new Library().getAll('takes');
          const take = takes.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
          const context = new AudioContext();
          try {
            const decoded = await context.decodeAudioData(await take.blob.arrayBuffer());
            const samples = decoded.getChannelData(0);
            const start = Math.floor(samples.length * .15);
            const end = Math.floor(samples.length * .85);
            const magnitude = frequency => {
              let real = 0;
              let imaginary = 0;
              for (let i = start; i < end; ++i) {
                const phase = 2 * Math.PI * frequency * i / decoded.sampleRate;
                real += samples[i] * Math.cos(phase);
                imaginary += samples[i] * Math.sin(phase);
              }
              return Math.hypot(real, imaginary) / (end - start);
            };
            const { blob, ...metadata } = take;
            return { metadata, bytes: blob.size, mic: magnitude(880), reference: magnitude(440), duration: decoded.duration };
          } finally {
            await context.close();
          }
        }""")

    @unittest.skipUnless(FFMPEG, "FFmpeg is needed to generate multi-audio test fixtures")
    def test_embedded_track_switching_decodes_the_selected_track_in_mp4_and_mkv(self):
        self.analyze_reference()
        for extension in (".mp4", ".mkv"):
            if extension == ".mkv":
                self.settings({'[data-setting="autoAudioLanguage"]': True})
            self.load_multilingual(extension)
            expect(self.page.locator("#track-status")).to_contain_text("2 audio tracks detected")
            expect(self.page.locator("#reference-status")).to_contain_text("English audio selected")
            self.assertFalse(self.page.evaluate("'audioTracks' in document.querySelector('video')"))
            self.click("play")
            self.tone("#reference-audio", 440, 220)
            self.page.locator("#speed").select_option("0.85")
            self.click("sound")
            self.page.locator("#audio-track").select_option(label="Japanese")
            expect(self.page.locator("#reference-status")).to_have_text("Japanese selected.")
            self.tone("#reference-audio", 220, 440)
            self.assertTrue(self.page.evaluate("""() => {
              const v = document.querySelector('video');
              const a = document.querySelector('#reference-audio');
              return v.muted && !v.paused && !a.paused && a.playbackRate === .85 && Math.abs(v.currentTime - a.currentTime) < .2;
            }"""))
            self.click("play")
            if extension == ".mp4":
                self.click("sound")
                self.page.locator("#audio-track").select_option(label="English")
                self.click("sound")
                expect(self.page.locator("#reference-status")).to_contain_text("English audio selected")

    @unittest.skipUnless(FFMPEG, "FFmpeg is needed to generate multi-audio test fixtures")
    def test_unsupported_codec_keeps_video_and_external_audio_available(self):
        self.analyze_reference()
        self.load_multilingual("unsupported")
        expect(self.page.locator("#audio-track option").filter(has_text="AC-3")).to_have_count(1)
        self.click("sound")
        self.page.locator("#audio-track").select_option(label="English · AC-3 (unavailable)")
        expect(self.page.locator("#reference-status")).to_contain_text("Unsupported embedded audio codec")
        self.click("play")
        self.tone("#video", 220, 440)
        self.load_external()
        self.tone("#reference-audio", 440, 220)
        self.assertTrue(self.page.locator("#video").evaluate("(video) => video.muted"))
        self.click("sound")
        self.click("return-embedded")
        self.tone("#video", 220, 440)
        self.assertTrue(self.page.locator("#reference-audio").evaluate("(audio) => audio.paused"))
        self.click("remove-external")
        expect(self.page.locator("#remove-external")).to_be_hidden()

    @unittest.skipUnless(FFMPEG, "FFmpeg is needed to generate multi-audio test fixtures")
    def test_external_soundtrack_follows_transport_offsets_seeks_and_short_duration(self):
        self.load_multilingual()
        self.load_external()
        self.click("sound")
        self.page.locator("#external-timing summary").click()
        self.page.locator("#external-offset").fill("250")
        self.page.locator("#external-offset").press("Tab")
        self.page.locator("#speed").select_option("0.75")
        self.click("play")
        self.page.wait_for_function("""() => {
          const v = document.querySelector('video'), a = document.querySelector('#reference-audio');
          return !a.paused && a.playbackRate === .75 && v.currentTime > .5 && Math.abs(v.currentTime - a.currentTime - .25) < .15;
        }""")
        self.click("play")
        self.page.wait_for_function("() => document.querySelector('#reference-audio').paused")
        self.page.locator("#video").evaluate("(video) => video.currentTime = 1.4")
        self.click("sound")
        self.page.locator("#external-offset").fill("-200")
        self.page.locator("#video").dispatch_event("canplay")
        expect(self.page.locator("#external-offset")).to_have_value("-200")
        self.page.locator("#external-offset").press("Tab")
        self.click("play")
        self.page.wait_for_function("""() => {
          const v = document.querySelector('video'), a = document.querySelector('#reference-audio');
          return !a.paused && Math.abs(v.currentTime - a.currentTime + .2) < .15;
        }""")
        self.page.locator("#video").evaluate("(video) => video.currentTime = 4.2")
        self.page.wait_for_function("() => !document.querySelector('video').paused && document.querySelector('#reference-audio').paused")
        self.click("play")
        self.page.locator("#video").evaluate("(video) => video.currentTime = .42")
        self.click("play")
        self.page.wait_for_function("() => Math.abs(video.currentTime - document.querySelector('#reference-audio').currentTime + .2) < .15")
        self.click("play")
        self.page.reload()
        self.load_multilingual()
        expect(self.page.locator("#reference-status")).to_contain_text("Reselect external audio")
        self.load_external()
        self.click("sound")
        self.page.locator("#external-timing summary").click()
        expect(self.page.locator("#external-offset")).to_have_value("-200")

    @unittest.skipUnless(FFMPEG, "FFmpeg is needed to generate multi-audio test fixtures")
    def test_record_along_is_mic_only_and_compares_at_the_capture_speed(self):
        self.context.grant_permissions(["microphone"])
        self.analyze_reference()
        self.load_multilingual()
        self.load(".srt")
        self.settings({'#subtitle-offset': 100})
        self.load_external()
        self.click("sound")
        self.page.locator("#external-timing summary").click()
        self.click("external-later")
        self.page.locator("#speed").select_option("0.75")
        self.click("record-along")
        expect(self.page.locator("#activity")).to_have_text("Recording Along")
        expect(self.page.locator("#stop-recording")).to_be_visible()
        expect(self.page.locator("#microphone-device")).to_be_disabled()
        self.tone("#reference-audio", 440, 880)
        self.assertTrue(self.page.evaluate("""() => {
          const [inputs] = recorderInputs;
          return inputs.length === 1 && inputs[0] === micTracks[0] && inputs[0].kind === 'audio' &&
            !document.querySelector('video').paused && document.querySelector('video').muted &&
            !document.querySelector('#reference-audio').paused;
        }"""))
        self.page.wait_for_function("() => video.currentTime > 1.3")
        self.click("stop-recording")
        expect(self.page.locator("#take-info")).to_contain_text("Unsaved take")
        self.assertEqual(self.page.evaluate("micTracks.map(track => track.readyState)"), ["ended"])
        self.click("more")
        self.page.locator("#voice-settings summary").click()
        self.click("voice-earlier")
        self.click("more")
        self.click("save-take")
        expect(self.page.locator("#save-take")).to_have_text("Saved")
        result = self.saved_audio()
        self.assertGreater(result["bytes"], 1000)
        self.assertGreater(result["duration"], 1)
        self.assertGreater(result["mic"], .01)
        self.assertGreater(result["mic"], 40 * result["reference"])
        metadata = result["metadata"]
        self.assertEqual(metadata["mode"], "along")
        self.assertEqual(metadata["recordingRange"], "free")
        self.assertEqual(metadata["rate"], .75)
        self.assertEqual(metadata["referenceType"], "external")
        self.assertEqual(metadata["externalOffsetMs"], 50)
        self.assertEqual(metadata["offsetMs"], -50)
        self.click("appearance")
        expect(self.page.locator("#subtitle-offset")).to_have_value("100")
        self.click("appearance")
        self.click("voice-only")
        expect(self.page.locator("#seek")).to_be_enabled()
        self.page.wait_for_function("""() => {
          const v = document.querySelector('video'), a = document.querySelector('#reference-audio');
          return v.paused && v.muted && a.paused && !document.querySelector('#voice').paused;
        }""")
        self.click("play")
        self.page.locator("#voice").evaluate("(voice) => voice.currentTime = .55")
        self.click("play")
        self.page.wait_for_function("() => document.querySelector('#voice').currentTime > .6")
        self.click("compare")
        self.tone("#reference-audio", 440, 880)
        self.assertTrue(self.page.locator("#voice").evaluate("(voice) => voice.paused"))
        self.page.wait_for_function("""() => {
          const v = document.querySelector('video');
          return document.querySelector('#activity').dataset.phase === 'dub' && v.muted && v.playbackRate === .75 &&
            document.querySelector('#reference-audio').paused && !document.querySelector('#voice').paused;
        }""")
        self.page.reload()
        self.click("takes-button")
        expect(self.page.locator("#take-list li")).to_have_count(1)
        self.page.locator("#take-list").get_by_role("button", name="Voice Only").click()
        self.page.wait_for_function("() => document.querySelector('#voice').currentTime > .1")

    @unittest.skipUnless(FFMPEG, "FFmpeg is needed to generate multi-audio test fixtures")
    def test_free_recording_keeps_playing_and_finalizes_at_manual_stop_seek_and_end(self):
        self.context.grant_permissions(["microphone"])
        self.settings({'[data-setting="autoAudioLanguage"]': False})
        self.load_multilingual()
        self.page.locator("#video").evaluate("(video) => video.currentTime = 1")
        self.click("play")
        self.page.evaluate("""() => {
          window.freePauses = 0;
          document.querySelector('video').addEventListener('pause', () => freePauses++);
        }""")
        self.click("record-along")
        expect(self.page.locator("#activity")).to_contain_text("Recording Along")
        self.assertEqual(self.page.evaluate("freePauses"), 0)
        self.assertFalse(self.page.locator("#video").evaluate("(video) => video.muted"))
        self.page.wait_for_function("() => document.querySelector('video').currentTime > 1.9")
        self.click("stop-recording")
        expect(self.page.locator("#take-info")).to_contain_text("Unsaved take")
        self.click("save-take")
        expect(self.page.locator("#save-take")).to_have_text("Saved")
        first = self.saved_audio()["metadata"]
        self.assertGreaterEqual(first["range"]["start"], 1)
        self.assertLess(first["range"]["end"], 3)
        self.assertIsNone(first["subtitle"])
        self.click("record-again")
        expect(self.page.locator("#activity")).to_contain_text("Recording Along")
        self.page.wait_for_function("start => document.querySelector('video').currentTime > start + .55", arg=first["range"]["start"])
        self.page.locator("#video").evaluate("(video) => video.currentTime = 4.65")
        expect(self.page.locator("#message")).to_contain_text("video seeked")
        self.click("save-take")
        expect(self.page.locator("#save-take")).to_have_text("Saved")
        second = self.saved_audio()["metadata"]
        self.assertAlmostEqual(second["range"]["start"], first["range"]["start"], delta=.1)
        self.assertLess(second["range"]["end"], 3)
        self.page.keyboard.press("r")
        expect(self.page.locator("#activity")).to_contain_text("Recording Along")
        expect(self.page.locator("#take-info")).to_contain_text("Unsaved take")
        self.click("save-take")
        expect(self.page.locator("#save-take")).to_have_text("Saved")
        last = self.saved_audio()["metadata"]
        self.assertGreater(last["range"]["start"], 4.5)
        self.assertAlmostEqual(last["range"]["end"], 6, delta=.05)
        self.assertEqual(self.page.evaluate("micTracks.map(track => track.readyState)"), ["ended"] * 3)

    def test_subtitles_loading_navigation_search_and_continuous_playback(self):
        self.load(".srt")
        self.load(self.video_extension)
        expect(self.page.locator("#cue-list button")).to_have_count(9)
        self.page.get_by_role("button", name="Meet me by the clock.").click()
        self.page.wait_for_function("() => Math.abs(document.querySelector('video').currentTime - 1.85) < .08")
        self.click("find")
        self.click("bookmark")
        self.page.locator("#bookmarked-only").check()
        expect(self.page.locator("#cue-list button")).to_have_count(1)
        self.page.locator("#bookmarked-only").uncheck()
        self.page.locator("#search-dialogue").fill("one more")
        expect(self.page.locator("#cue-list button")).to_have_count(1)
        self.page.locator("#search-dialogue").fill("")
        self.load(".vtt")
        expect(self.page.locator("#cue-list button")).to_have_count(9)
        self.click("mute")
        self.assertTrue(self.page.evaluate("video.muted"))
        self.click("play")
        expect(self.page.locator("#subtitle-overlay")).to_be_visible()
        self.page.keyboard.press("s")
        expect(self.page.locator("#subtitle-overlay")).to_be_hidden()
        self.page.wait_for_function("() => video.currentTime > 3.25 && !video.paused")
        self.assertEqual(self.page.evaluate("micRequests"), [])

    def test_real_recorder_and_comparison(self):
        self.open_scene()
        self.record(save=True)
        take = self.page.evaluate("""async () => {
          const { Library } = await import('./js/storage.js');
          const [take] = await new Library().getAll('takes');
          return { bytes: take.blob.size, mime: take.mimeType, range: take.range, onset: take.onsetMs };
        }""")
        self.assertGreater(take["bytes"], 500)
        self.assertTrue(take["mime"].startswith("audio/"))
        self.assertGreater(take["range"]["end"], take["range"]["start"])
        self.click("mute")
        self.click("compare")
        expect(self.page.locator("#activity")).to_have_attribute("data-phase", "original")
        self.assertFalse(self.page.locator("#video").evaluate("(video) => video.muted"))
        self.assertTrue(self.page.locator("#voice").evaluate("(voice) => voice.paused"))
        expect(self.page.locator("#activity")).to_have_attribute("data-phase", "dub", timeout=6500)
        self.page.wait_for_function("() => !document.querySelector('#voice').paused && document.querySelector('#voice').currentTime > .08")
        self.assertTrue(self.page.locator("#video").evaluate("(video) => video.muted"))
        self.click("play")
        self.page.wait_for_function("() => document.querySelector('#voice').paused && document.querySelector('video').paused")
        self.click("play")
        self.page.wait_for_function("() => !document.querySelector('#voice').paused")
        expect(self.page.locator("#activity")).to_have_attribute("data-phase", "idle", timeout=6000)
        self.assertTrue(self.page.locator("#video").evaluate("(video) => video.muted"))
        self.assertFalse(self.page.evaluate("mixedAudio"))
        phases = self.page.evaluate("phaseStarts.filter(row => ['original', 'dub'].includes(row[0])).slice(-2)")
        self.assertEqual([row[0] for row in phases], ["original", "dub"])
        for phase, position, muted, speed in phases:
            self.assertAlmostEqual(position, take["range"]["start"], delta=.09)
            self.assertEqual(speed, 1)
            self.assertEqual(muted, phase == "dub")

    def test_save_reload_voice_only_backup_and_restore(self):
        self.open_scene()
        self.record(save=True)
        self.page.reload()
        expect(self.page.locator("#video-info")).to_have_text("No video loaded")
        self.click("takes-button")
        expect(self.page.locator("#take-list li")).to_have_count(1)
        self.page.locator("#take-list").get_by_role("button", name="Voice Only").click()
        self.page.wait_for_function("() => document.querySelector('#voice').currentTime > .10")
        self.click("settings-button")
        self.click("backup-button")
        with self.page.expect_download() as transfer:
            self.click("export-backup")
        with open(transfer.value.path(), "rb") as source:
            original_backup = source.read()
        backup = json.loads(original_backup)
        self.assertEqual(len(backup["takes"]), 1)
        self.assertGreater(backup["takes"][0]["bytes"], 500)
        expect(self.page.locator("#backup-last")).to_contain_text("Last backup export")
        self.click("reset-data")
        expect(self.page.get_by_role("dialog", name="Reset Shadow Dub Studio?")).to_be_visible()
        self.page.locator("#prompt-input").fill("RESET")
        self.page.locator("#prompt").get_by_role("button", name="Reset Studio Data").click()
        expect(self.page.locator("#backup-message")).to_have_text("Studio data reset.")
        expect(self.page.locator("#take-list li")).to_have_count(0)
        self.page.locator("#backup-file").set_input_files({
            "name": "studio-backup.json", "mimeType": "application/json", "buffer": original_backup,
        })
        self.page.locator("#prompt").get_by_role("button", name="Restore Backup").click()
        expect(self.page.locator("#backup-message")).to_contain_text("Backup restored")
        expect(self.page.locator("#take-list li")).to_have_count(1)
        self.page.locator("#backup-dialog [data-close]").click()
        self.page.locator("#settings-dialog [data-close]").click()
        self.load(self.video_extension)
        self.click("takes-button")
        self.page.locator("#take-list").get_by_role("button", name="Use for Comparison").click()
        expect(self.page.locator("#my-dub")).to_be_enabled()
        self.click("my-dub")
        self.page.wait_for_function("() => !document.querySelector('#voice').paused && document.querySelector('#video').muted")

    def test_permission_denial_and_microphone_cleanup(self):
        self.open_scene()
        cdp = self.context.new_cdp_session(self.page)
        context_id = cdp.send("Target.getTargetInfo")["targetInfo"]["browserContextId"]
        cdp.send("Browser.setPermission", {
            "permission": {"name": "microphone"}, "setting": "denied",
            "origin": self.url.split(PREFIX)[0], "browserContextId": context_id,
        })
        self.click("record")
        expect(self.page.locator("#message")).to_contain_text("permission was denied or dismissed", timeout=6000)
        expect(self.page.locator("#record")).to_be_enabled()
        self.click("play")
        self.page.wait_for_function("() => !video.paused")
        self.click("play")
        cdp.send("Browser.setPermission", {
            "permission": {"name": "microphone"}, "setting": "granted",
            "origin": self.url.split(PREFIX)[0], "browserContextId": context_id,
        })
        self.click("microphone")
        self.click("test-microphone")
        expect(self.page.locator("#activity")).to_have_text("Testing microphone")
        self.page.wait_for_function("() => micTracks.length && document.getElementById('mic-level').value > .01")
        self.click("test-microphone")
        expect(self.page.locator("#activity")).to_have_text("Ready")
        self.assertEqual(self.page.evaluate("micTracks.map(track => track.readyState)"), ["ended"])
        self.click("record")
        expect(self.page.locator("#activity")).to_have_attribute("data-phase", "recording")
        self.page.wait_for_timeout(450)
        self.click("stop-recording")
        expect(self.page.locator("#review")).to_be_visible()
        self.assertEqual(self.page.evaluate("micTracks.map(track => track.readyState)"), ["ended", "ended"])

    def test_manual_dubbing_retake_protection_and_relink(self):
        self.load(self.video_extension)
        self.page.locator("#video").evaluate("(video) => video.currentTime = .25")
        self.record()
        self.click("record-again")
        self.page.get_by_role("button", name="Cancel").click()
        expect(self.page.locator("#take-info")).to_contain_text("Unsaved take")
        self.click("save-take")
        expect(self.page.locator("#save-take")).to_have_text("Saved")
        self.page.locator("#video-file").set_input_files({
            "name": "renamed" + self.video_extension,
            "mimeType": "video/" + self.video_extension[1:],
            "buffer": self.fixtures[self.video_extension].read_bytes(),
        })
        expect(self.page.locator("#video-info")).to_contain_text("renamed")
        expect(self.page.locator("#my-dub")).to_be_disabled()
        self.click("more")
        self.click("relink-take")
        self.page.locator("#prompt").get_by_role("button", name="Relink", exact=True).click()
        expect(self.page.locator("#my-dub")).to_be_enabled()
        expect(self.page.locator("#take-info")).to_contain_text("0:00.250–")
        self.click("my-dub")
        self.page.wait_for_function("() => !document.querySelector('#voice').paused")

    def test_position_bookmarks_and_timing_survive_source_reselection(self):
        self.open_scene()
        self.page.get_by_role("button", name="Meet me by the clock.").click()
        self.click("find")
        self.click("bookmark")
        self.settings({"#subtitle-offset": -100})
        committed = self.page.evaluate("""async () => {
          const { Library } = await import('./js/storage.js');
          const library = new Library();
          const deadline = performance.now() + 4000;
          while (performance.now() < deadline) {
            const projects = await library.getAll('projects');
            if (projects.some(project => project.bookmarks.includes(1) &&
              project.subtitleOffset === -100 && Math.abs(project.position - 1.85) < .08)) return true;
            await new Promise(resolve => setTimeout(resolve, 40));
          }
          return false;
        }""")
        self.assertTrue(committed, "Position, bookmark and subtitle offset should commit together")
        self.page.reload()
        self.load(self.video_extension)
        self.page.wait_for_function("() => Math.abs(document.querySelector('#video').currentTime - 1.85) < .08")
        self.load(".srt")
        expect(self.page.locator("#cue-list [aria-current] span")).to_have_text("Meet me by the clock.")
        self.click("find")
        expect(self.page.locator("#bookmark")).to_have_text("Remove Bookmark")
        self.click("appearance")
        expect(self.page.locator("#subtitle-offset")).to_have_value("-100")

    def test_worker_upgrade_preserves_legacy_takes_preferences_and_unrelated_storage(self):
        context = self.browser.new_context()
        self.addCleanup(context.close)
        self.addCleanup(setattr, self.server, "legacy_worker", False)
        self.server.legacy_worker = True
        page = context.new_page()
        page.on("pageerror", lambda error: self.errors.append(str(error)))
        page.goto(self.url + "tests/fixture.html")
        encoded = base64.b64encode(self.external_wave.read_bytes()).decode()
        page.evaluate("""async encoded => {
          const { createTake, projectId, sourceMetadata } = await import('../js/storage.js');
          const now = new Date().toISOString();
          const video = sourceMetadata({ name: 'legacy.mp4', size: 700, lastModified: 42 }, 12);
          const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
          const blob = new Blob([bytes], { type: 'audio/wav' });
          const settings = {
            mode: 'repeat', speed: .85, repeats: 3, loop: true, gap: 0, speakingGap: 0, compareGap: .5,
            before: .25, after: .25, volume: .6, muted: false, subtitles: true, autoScroll: true, countdown: false,
          };
          const db = await new Promise(resolve => {
            const request = indexedDB.open("shadow-dub-studio", 1);
            request.onupgradeneeded = () => {
              for (const name of ["projects", "takes"]) {
                request.result.createObjectStore(name, { keyPath: "id" }).createIndex("video", "video.id");
              }
            };
            request.onsuccess = () => resolve(request.result);
          });
          const tx = db.transaction(["projects", "takes"], "readwrite");
          tx.objectStore("takes").put(createTake({
            video, subtitle: null, range: { start: 2, end: 4.8 }, mode: 'dub',
            blob, mimeType: blob.type, durationMs: 2800, onsetMs: -50, startupMs: 15,
          }));
          tx.objectStore("projects").put({
            id: projectId(video, null), video, subtitle: null, position: 3.2, updatedAt: now,
            selection: { type: 'manual', start: 2, end: 4.8 }, subtitleOffset: -75, bookmarks: [1, 3], settings,
          });
          await new Promise(resolve => { tx.oncomplete = resolve; });
          db.close();
          localStorage.setItem('shadow-dub-studio:preferences', JSON.stringify(settings));
          localStorage.setItem('unrelated-app', 'keep');
          await caches.open('unrelated-cache');
        }""", encoded)
        page.goto(self.url)
        page.wait_for_function("() => Boolean(navigator.serviceWorker.controller)")
        self.assertTrue(page.evaluate("async () => (await caches.keys()).some(key => key.endsWith(':1.1.0'))"))
        self.server.legacy_worker = False
        page.evaluate("""async () => {
          const registration = await navigator.serviceWorker.ready;
          await registration.update();
          for (let attempt = 0; attempt < 160 && !registration.waiting; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          if (!registration.waiting) throw new Error('The updated service worker did not finish installing.');
        }""")
        page.close()

        upgraded = context.new_page()
        upgraded.on("pageerror", lambda error: self.errors.append(str(error)))
        upgraded.on("console", self.log_console)
        upgraded.goto(self.url)
        upgraded.evaluate("""async () => {
          for (let attempt = 0; attempt < 160; attempt++) {
            const registration = await navigator.serviceWorker.getRegistration();
            const controller = navigator.serviceWorker.controller;
            const keys = await caches.keys();
            if (controller?.state === 'activated' && controller === registration?.active &&
                keys.some(key => key.endsWith(':1.2.0')) && !keys.some(key => key.endsWith(':1.1.0')) &&
                keys.includes('unrelated-cache')) return;
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          throw new Error('The new offline cache did not take control.');
        }""")
        upgraded.locator("#takes-button").click()
        expect(upgraded.locator("#take-list li")).to_have_count(1)
        context.set_offline(True)
        upgraded.reload()
        upgraded.locator("#takes-button").click()
        expect(upgraded.locator("#take-list li")).to_have_count(1)
        upgraded.locator("#take-list").get_by_role("button", name="Voice Only").click()
        upgraded.wait_for_function("() => document.querySelector('#voice').currentTime > .1")
        preserved = upgraded.evaluate("""async () => {
          const { Library, readPreferences } = await import('./js/storage.js');
          const [project] = await new Library().getAll('projects');
          const settings = readPreferences(localStorage);
          return [project.subtitleOffset, project.bookmarks, project.position, settings.speed, settings.volume,
            settings.preferredAudioLanguage, localStorage.getItem('unrelated-app')];
        }""")
        self.assertEqual(preserved, [-75, [1, 3], 3.2, .85, .6, "en", "keep"])

    def shot(self, name):
        folder = os.environ.get("SHADOW_SCREENSHOTS")
        if folder:
            self.page.screenshot(path=str(pathlib.Path(folder) / (name + ".png")))

    def test_delayed_permission_audio_first_and_quota_failure(self):
        p = self.page
        self.context.grant_permissions(["microphone"])
        p.locator("#external-file").set_input_files(self.external_wave)
        self.load(".srt")
        self.load(self.video_extension)
        expect(p.locator("#reference-status")).to_contain_text("External audio active")
        p.evaluate("""async () => {
          const { Library } = await import('./js/storage.js');
          Library.prototype.appendChunk = async () => { throw new DOMException("Full", "QuotaExceededError"); };
          const open = navigator.mediaDevices.getUserMedia;
          navigator.mediaDevices.getUserMedia = async options => {
            await new Promise(resolve => setTimeout(resolve, 600));
            return open(options);
          };
          video.currentTime = .45;
        }""")
        self.click("play")
        p.wait_for_function("() => !video.paused && video.currentTime > .55")
        p.evaluate("""() => {
          window.requested = video.currentTime;
          document.querySelector('#record-along').click();
        }""")
        expect(p.locator("#activity")).to_have_attribute("data-phase", "recording")
        expect(p.locator("#review")).to_be_visible()
        expect(p.locator("#message")).to_contain_text("Download")
        self.assertTrue(p.evaluate("video.paused && micTracks.every(track => track.readyState === 'ended')"))
        self.click("more")
        with p.expect_download() as transfer:
            self.click("download-take")
        self.assertGreater(transfer.value.path().stat().st_size, 1000)
        self.click("save-take")
        expect(p.locator("#save-take")).to_have_text("Saved")
        self.assertAlmostEqual(self.saved_audio()["metadata"]["range"]["start"], p.evaluate("requested"), delta=.17)

    def test_fullscreen_and_live_controls(self):
        p = self.page
        self.context.grant_permissions(["microphone"])
        expect(p.locator("#review")).to_be_hidden()
        self.shot("empty")
        self.open_scene()
        p.evaluate("video.currentTime = 5.1")
        p.wait_for_function("() => !video.seeking")
        expect(p.locator("#cue-list [aria-current]")).to_contain_text("remember")
        self.shot("window")
        self.click("fullscreen")
        p.wait_for_function("() => document.fullscreenElement?.id === 'player'")
        self.assertAlmostEqual(p.evaluate("video.currentTime"), 5.1, delta=.05)
        rows = p.locator("#subtitle-overlay > div")
        expect(rows).to_have_count(7)
        expect(rows.nth(3)).to_have_class("speaking")
        expect(p.locator("#subtitle-overlay")).to_have_css("background-color", "rgba(0, 0, 0, 0)")
        expect(p.locator("video[controls],track")).to_have_count(0)
        self.shot("fullscreen")
        self.click("appearance")
        self.shot("customize")
        for count in (5, 6, 7, 8):
            p.select_option("#count", str(count))
            expect(rows).to_have_count(count)
        self.click("larger")
        pixels = p.input_value("#size")
        p.locator("#ink [title$=White]").click()
        p.locator("#highlight [title$=Cyan]").click()
        expect(rows.first).to_have_css("color", "rgb(255, 255, 255)")
        expect(p.locator("#subtitle-overlay .speaking")).to_have_css("color", "rgb(50, 244, 255)")
        self.click("appearance")
        p.reload()
        self.click("appearance")
        expect(p.locator("#size")).to_have_value(pixels)
        expect(p.locator("#count")).to_have_value("8")
        expect(p.locator("#ink input")).to_have_value("#ffffff")
        self.click("reset-appearance")
        self.click("appearance")
        self.open_scene(".vtt")
        p.evaluate("video.currentTime = 3.3")
        self.click("record-along")
        expect(p.locator("#activity")).to_have_attribute("data-phase", "recording")
        self.click("fullscreen")
        expect(rows).to_have_count(7)
        expect(p.locator("#seek")).to_be_disabled()
        self.shot("recording")
        self.click("appearance")
        self.click("sub-later")
        self.click("larger")
        self.click("appearance")
        self.click("fullscreen")
        expect(p.locator("#activity")).to_have_attribute("data-phase", "recording")
        self.click("fullscreen")
        p.wait_for_function("() => document.querySelector('#player').classList.contains('asleep')", timeout=4600)
        expect(p.locator("#stop-recording")).to_be_visible()
        expect(p.locator("#subtitle-overlay")).to_be_visible()
        self.click("stop-recording")
        expect(p.locator("#review")).to_be_visible()
        self.shot("review")
        end = p.evaluate("video.currentTime")
        self.click("my-dub")
        p.wait_for_function("() => video.muted && !voice.paused")
        self.assertLess(p.evaluate("video.currentTime"), end - 1)
        self.click("save-take")
        expect(p.locator("#save-take")).to_have_text("Saved")
        self.click("continue")
        p.wait_for_function("end => !video.paused && video.currentTime >= end", arg=end)
        self.assertLess(p.evaluate("video.currentTime"), end + .5)

    def test_fallback_and_sizing(self):
        p = self.page
        self.open_scene()
        p.evaluate("video.currentTime = 5.1")
        p.evaluate("player.requestFullscreen = player.webkitRequestFullscreen = undefined")
        for w, h in [(1920, 1080), (390, 844), (320, 700), (844, 390)]:
            p.set_viewport_size({"width": w, "height": h})
            self.shot("window-" + str(w))
            self.click("fullscreen")
            expect(p.locator("#player")).to_have_class("wide")
            p.wait_for_timeout(150)
            self.shot("full-" + str(w))
            self.assertTrue(p.evaluate("""() => {
              const visible = [...player.querySelectorAll('button,select')].filter(el => el.offsetWidth);
              const rect = player.getBoundingClientRect();
              return rect.width === innerWidth && rect.height === innerHeight &&
                visible.every(el => {
                  const r = el.getBoundingClientRect();
                  return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && r.top >= 0;
                });
            }"""))
            expect(p.locator("#subtitle-overlay .speaking")).to_be_visible()
            p.keyboard.press("Escape")
            expect(p.locator("#player")).not_to_have_class("wide")

    def test_interrupted_chunk_prefix_can_be_downloaded(self):
        p = self.page
        self.context.grant_permissions(["microphone"])
        self.load(self.video_extension)
        self.click("record-along")
        committed = p.evaluate("""async () => {
          const { Library } = await import('./js/storage.js');
          const library = new Library();
          for (let i = 0; i < 70; i++) {
            const [draft] = await library.getAll('drafts');
            if (draft?.count > 0 && !video.paused) return draft.durationMs;
            await new Promise(resolve => setTimeout(resolve, 100));
          }
          return 0;
        }""")
        self.assertGreater(committed, 1000)
        # Terminate the page before any explicit stop or save.
        p.close()
        self.page = self.context.new_page()
        self.page.on("pageerror", lambda error: self.errors.append(str(error)))
        self.page.on("console", self.log_console)
        self.page.goto(self.url)
        self.click("takes-button")
        self.page.locator("#draft-list button").click(timeout=5000)
        self.click("more")
        with self.page.expect_download() as transfer:
            self.click("download-take")
        data = transfer.value.path().read_bytes()
        self.assertTrue(data.startswith(b"\x1aE\xdf\xa3"))
        self.assertGreater(len(data), 1000)
        self.click("discard-take")
        self.page.locator("#prompt").get_by_role("button", name="Discard Recording").click()
        expect(self.page.locator("#review")).to_be_hidden()
        self.click("takes-button")
        expect(self.page.locator("#draft-list button")).to_have_count(0)

    def test_pause_rate_map_seek_and_recovery(self):
        p = self.page
        self.context.grant_permissions(["microphone"])
        self.load(self.video_extension)
        p.evaluate("video.currentTime = 1.5")
        p.select_option("#speed", "0.75")
        self.click("record-along")
        p.wait_for_function("() => video.currentTime > 2.4")
        self.click("play")
        p.wait_for_timeout(800)
        stop = p.evaluate("video.currentTime")
        self.assertTrue(p.evaluate("video.paused"))
        self.click("play")
        p.wait_for_function("t => video.currentTime > t + .25", arg=stop)
        p.select_option("#speed", "1.25")
        p.wait_for_function("() => video.currentTime > 5.2")
        self.click("stop-recording")
        expect(p.locator("#review")).to_be_visible()
        p.reload()
        self.click("takes-button")
        p.locator("#draft-list button").click()
        self.click("save-take")
        expect(p.locator("#save-take")).to_have_text("Saved")
        result = self.saved_audio()
        take = result["metadata"]
        self.assertEqual([point["rate"] for point in take["timeline"]], [.75, .75, 1.25])
        self.assertAlmostEqual(result["duration"], take["durationMs"] / 1000, delta=.28)
        self.load(self.video_extension)
        self.click("my-dub")
        p.wait_for_function("() => video.playbackRate === .75 && !voice.paused")
        self.click("play")
        p.evaluate("video.currentTime = 4")
        self.click("play")
        p.wait_for_function("() => video.playbackRate === 1.25 && !voice.paused && !voice.seeking")
        anchor = take["timeline"][-1]
        drift = p.evaluate("a => voice.currentTime - a.elapsedMs/1000 - (video.currentTime - a.source)/a.rate", anchor)
        self.assertLess(abs(drift), .2)

    def test_offline_reopening_and_layouts(self):
        self.open_scene()
        self.page.wait_for_function("() => Boolean(navigator.serviceWorker.controller)")
        cached = self.page.evaluate("""async () => {
          const cachesForApp = (await caches.keys()).filter(key => key.startsWith('shadow-dub-studio:'));
          const app = await caches.open(cachesForApp[0]);
          return (await app.keys()).map(request => request.url);
        }""")
        self.assertTrue(cached)
        self.assertTrue(all(url.startswith(self.url) and "/tests/" not in url for url in cached))
        self.context.set_offline(True)
        self.page.reload(wait_until="domcontentloaded")
        expect(self.page.get_by_role("heading", name="Shadow Dub Studio")).to_be_visible()
        self.open_scene(".vtt")
        self.click("play")
        self.page.wait_for_function("() => !video.paused")
        for width, height in [(1366, 768), (760, 820), (390, 844), (320, 700)]:
            with self.subTest(width=width):
                self.page.set_viewport_size({"width": width, "height": height})
                expect(self.page.locator("#video")).to_be_visible()
                expect(self.page.locator("#record")).to_be_visible()
                expect(self.page.locator("#record-along")).to_be_visible()
                expect(self.page.locator("#load-external")).to_be_visible()
                expect(self.page.locator("#recording-range")).to_have_count(0)
                expect(self.page.locator("#compare")).to_be_hidden()
                self.assertTrue(self.page.evaluate("document.documentElement.scrollWidth <= innerWidth"))
                if width <= 760:
                    self.assertFalse(self.page.locator("#transcript").evaluate("(node) => node.open"))
                    self.assertGreaterEqual(self.page.locator("#record").bounding_box()["height"], 44)
                    self.assertGreaterEqual(self.page.locator("#record-along").bounding_box()["height"], 44)


if __name__ == "__main__":
    unittest.main(verbosity=2)
