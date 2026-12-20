"""Headless Chromium checks using generated video and the browser's fake microphone."""
import functools
import http.server
import json
import os
import pathlib
import shutil
import tempfile
import threading
import unittest

from playwright.sync_api import expect, sync_playwright


ROOT = pathlib.Path(__file__).resolve().parents[1]
PREFIX = "/shadow-dub-studio/"


class SiteHandler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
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
        cls.browser = cls.runner.chromium.launch(
            executable_path=executable,
            args=["--use-fake-device-for-media-stream", "--disable-dev-shm-usage"],
        )
        cls.addClassCleanup(cls.browser.close)
        cls.fixtures = {}
        directory = tempfile.TemporaryDirectory(prefix="shadow-dub-fixtures-", dir=ROOT)
        cls.addClassCleanup(directory.cleanup)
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
        self.click("settings-button")
        for selector, value in values.items():
            field = self.page.locator(selector)
            if isinstance(value, bool):
                field.set_checked(value)
            else:
                field.fill(str(value))
                field.press("Tab")
        self.page.locator("#settings-dialog [data-close]").click()

    def record(self, *, countdown=False, save=False):
        self.context.grant_permissions(["microphone"])
        self.settings({'[data-setting="countdown"]': countdown})
        self.click("record")
        if countdown:
            expect(self.page.locator("#countdown")).to_be_visible()
        expect(self.page.locator("#activity")).to_have_attribute("data-phase", "recording", timeout=9000)
        self.assertTrue(self.page.locator("#video").evaluate("(video) => video.muted"))
        expect(self.page.locator("#take-info")).to_contain_text("Unsaved take", timeout=6000)
        self.assertEqual(self.page.evaluate("micRequests"), [{"audio": True, "video": False}])
        self.assertEqual(self.page.evaluate("micTracks.map(track => track.readyState)"), ["ended"])
        self.assertTrue(self.page.locator("#video").evaluate("(video) => video.paused"))
        if save:
            self.click("save-take")
            expect(self.page.locator("#save-take")).to_have_text("Saved")

    def test_subtitles_loading_navigation_search_and_loops(self):
        self.load(".srt")
        self.load(self.video_extension)
        expect(self.page.locator("#cue-list button")).to_have_count(3)
        self.page.get_by_role("button", name="Meet me by the clock.").click()
        self.page.wait_for_function("() => Math.abs(document.querySelector('video').currentTime - 1.85) < .08")
        self.click("bookmark")
        self.page.locator("#bookmarked-only").check()
        expect(self.page.locator("#cue-list button")).to_have_count(1)
        self.page.locator("#bookmarked-only").uncheck()
        self.page.locator("#search-dialogue").fill("one more")
        expect(self.page.locator("#cue-list button")).to_have_count(1)
        self.page.locator("#search-dialogue").fill("")
        self.load(".vtt")
        expect(self.page.locator("#cue-list button")).to_have_count(3)
        self.click("loop")
        self.page.locator("#repeats").select_option("3")
        self.click("mute")
        self.assertTrue(self.page.locator("#video").evaluate("(video) => video.muted"))
        self.click("replay-segment")
        expect(self.page.locator("#activity")).to_contain_text("1/3")
        expect(self.page.locator("#subtitle-overlay")).to_be_visible()
        self.click("toggle-subtitles")
        expect(self.page.locator("#subtitle-overlay")).to_be_hidden()
        expect(self.page.locator("#activity")).to_contain_text("2/3", timeout=5000)
        expect(self.page.locator("#activity")).to_have_attribute("data-phase", "idle", timeout=7000)
        self.assertEqual(self.page.evaluate("micRequests"), [])

    def test_listen_repeat_manual_segment_and_own_words(self):
        self.open_scene()
        self.page.locator("#mode").select_option("repeat")
        self.click("replay-segment")
        expect(self.page.locator("#activity")).to_contain_text("Your turn", timeout=5000)
        self.assertTrue(self.page.locator("#video").evaluate("(video) => video.paused"))
        self.click("play-segment")
        expect(self.page.locator("#activity")).to_contain_text("Paused")
        self.click("play-segment")
        expect(self.page.locator("#activity")).to_have_attribute("data-phase", "idle", timeout=5500)
        self.assertEqual(self.page.evaluate("micRequests"), [])
        self.page.locator("#mode").select_option("own")
        expect(self.page.locator("#current-dialogue")).to_contain_text("Dialogue hidden")
        expect(self.page.locator("#cue-list")).not_to_contain_text("The train")
        expect(self.page.locator("#subtitle-overlay")).to_be_hidden()
        self.click("reveal-dialogue")
        expect(self.page.locator("#cue-list")).to_contain_text("The train")
        self.page.locator("#video").evaluate("(video) => video.currentTime = 0.5")
        self.click("set-a")
        self.page.locator("#video").evaluate("(video) => video.currentTime = 2")
        self.click("set-b")
        expect(self.page.locator("#segment-info")).to_contain_text("B 0:02.000")
        expect(self.page.locator("#replay-segment")).to_be_enabled()
        self.click("replay-segment")
        expect(self.page.locator("#activity")).to_have_attribute("data-phase", "listen")
        expect(self.page.locator("#activity")).to_have_attribute("data-phase", "idle", timeout=4500)

    def test_real_recorder_and_comparison(self):
        self.open_scene()
        self.record(countdown=True, save=True)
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
        self.click("play-segment")
        self.page.wait_for_function("() => document.querySelector('#voice').paused && document.querySelector('video').paused")
        self.click("play-segment")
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
        self.load(self.video_extension)
        self.page.locator("#take-list").get_by_role("button", name="Use for Comparison").click()
        expect(self.page.locator("#my-dub")).to_be_enabled()
        self.click("my-dub")
        self.page.wait_for_function("() => !document.querySelector('#voice').paused && document.querySelector('#video').muted")

    def test_permission_denial_and_microphone_cleanup(self):
        self.open_scene()
        self.settings({'[data-setting="countdown"]': False})
        cdp = self.context.new_cdp_session(self.page)
        context_id = cdp.send("Target.getTargetInfo")["targetInfo"]["browserContextId"]
        cdp.send("Browser.setPermission", {
            "permission": {"name": "microphone"}, "setting": "denied",
            "origin": self.url.split(PREFIX)[0], "browserContextId": context_id,
        })
        self.click("record")
        expect(self.page.locator("#message")).to_contain_text("permission was denied or dismissed", timeout=6000)
        expect(self.page.locator("#record")).to_be_enabled()
        self.click("original")
        expect(self.page.locator("#activity")).to_have_attribute("data-phase", "original")
        self.click("stop-activity")
        cdp.send("Browser.setPermission", {
            "permission": {"name": "microphone"}, "setting": "granted",
            "origin": self.url.split(PREFIX)[0], "browserContextId": context_id,
        })
        self.click("test-microphone")
        expect(self.page.locator("#activity")).to_have_text("Testing microphone")
        self.page.wait_for_function("() => micTracks.length && document.getElementById('mic-level').value > .01")
        self.click("test-microphone")
        expect(self.page.locator("#activity")).to_have_text("Ready")
        self.assertEqual(self.page.evaluate("micTracks.map(track => track.readyState)"), ["ended"])
        self.click("record")
        expect(self.page.locator("#activity")).to_have_attribute("data-phase", "recording")
        self.click("cancel-recording")
        expect(self.page.locator("#record")).to_be_enabled()
        self.assertEqual(self.page.evaluate("micTracks.map(track => track.readyState)"), ["ended", "ended"])

    def test_manual_dubbing_retake_protection_and_relink(self):
        self.load(self.video_extension)
        self.page.locator("#video").evaluate("(video) => video.currentTime = .25")
        self.click("set-a")
        self.page.locator("#video").evaluate("(video) => video.currentTime = 2.2")
        self.click("set-b")
        self.record()
        self.click("record")
        self.page.get_by_role("button", name="Replace on Success").click()
        expect(self.page.locator("#activity")).to_have_attribute("data-phase", "recording")
        self.click("cancel-recording")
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
        self.click("relink-take")
        self.page.locator("#prompt").get_by_role("button", name="Relink", exact=True).click()
        expect(self.page.locator("#my-dub")).to_be_enabled()
        expect(self.page.locator("#take-info")).to_contain_text("0:00.250–0:02.200")
        self.click("my-dub")
        self.page.wait_for_function("() => !document.querySelector('#voice').paused")

    def test_practice_position_bookmarks_and_timing_survive_source_reselection(self):
        self.open_scene()
        self.page.get_by_role("button", name="Meet me by the clock.").click()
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
        self.assertTrue(committed, "The practice session should commit its position, bookmark, and offset")
        self.page.reload()
        self.load(self.video_extension)
        self.page.wait_for_function("() => Math.abs(document.querySelector('#video').currentTime - 1.85) < .08")
        self.load(".srt")
        expect(self.page.locator("#current-dialogue")).to_have_text("Meet me by the clock.")
        expect(self.page.locator("#bookmark")).to_have_text("Remove Bookmark")
        self.click("settings-button")
        expect(self.page.locator("#subtitle-offset")).to_have_value("-100")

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
        self.click("original")
        expect(self.page.locator("#activity")).to_have_attribute("data-phase", "original")
        for width, height in [(1366, 768), (760, 820), (390, 844), (320, 700)]:
            with self.subTest(width=width):
                self.page.set_viewport_size({"width": width, "height": height})
                expect(self.page.locator("#video")).to_be_visible()
                expect(self.page.locator("#record")).to_be_visible()
                expect(self.page.locator("#compare")).to_be_visible()
                self.assertTrue(self.page.evaluate("document.documentElement.scrollWidth <= innerWidth"))
                if width <= 760:
                    expect(self.page.locator("#subtitle-overlay")).to_be_hidden(timeout=5000)
                    self.assertFalse(self.page.locator("#transcript").evaluate("(node) => node.open"))
                    self.assertGreaterEqual(self.page.locator("#record").bounding_box()["height"], 44)


if __name__ == "__main__":
    unittest.main(verbosity=2)
