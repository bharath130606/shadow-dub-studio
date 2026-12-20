import test from "node:test";
import assert from "node:assert/strict";
import { CueTimeline, parseSubtitles, searchCues } from "../js/subtitles.js";
import { practiceRange } from "../js/segments.js";

test("parses SRT with a BOM, CRLF, Unicode, multiline text, and non-sequential identifiers", () => {
  const input = "\uFEFF9\r\n00:00:01,200 --> 00:00:02,900\r\n<i>Let’s go.</i>\r\nこんにちは &amp; café\r\n \t\r\n2\r\n 00:00:04,000 --> 00:00:05,000\r\nNow.";
  const result = parseSubtitles(input, "Wrong name.SRT");
  assert.deepEqual(result, {
    skipped: 0,
    cues: [
      { start: 1.2, end: 2.9, text: "Let’s go.\nこんにちは & café", index: 0 },
      { start: 4, end: 5, text: "Now.", index: 1 },
    ],
  });
});

test("parses WebVTT metadata, cue identifiers, short and long timestamps, and cue settings", () => {
  const input = [
    "WEBVTT Test clip\nKind: captions\nLanguage: en",
    "NOTE a note\n00:00.001 --> 00:00.100\nHide this note.",
    "STYLE\n::cue { color: red }",
    "REGION\nid:scene",
    "line-1\n  00:02.300 --> 00:04.000 line:90% align:center\n<v Ada><c.normal>Hold on.</c></v>",
    "00:01:01.000 --> 00:01:02.000 region:scene\n<u>I’m here</u><br>now.",
  ].join("\n\n");
  assert.deepEqual(parseSubtitles(input, "clip.vtt"), {
    skipped: 0,
    cues: [
      { start: 2.3, end: 4, text: "Hold on.", index: 0 },
      { start: 61, end: 62, text: "I’m here\nnow.", index: 1 },
    ],
  });
});

test("sorts unordered cues stably and returns all overlapping active cues", () => {
  const { cues } = parseSubtitles([
    "00:06.000 --> 00:07.000\nLater",
    "id\n00:02.000 --> 00:05.000\nFirst overlap",
    "00:02.000 --> 00:03.000\nSecond overlap",
    "00:00.000 --> 00:02.000\nFirst",
  ].join("\n\n").replace(/^/, "WEBVTT\n\n"), "scene.vtt");
  assert.deepEqual(cues.map(cue => cue.text), ["First", "First overlap", "Second overlap", "Later"]);
  const timeline = new CueTimeline(cues);
  assert.deepEqual(timeline.activeAt(2).map(cue => cue.index), [1, 2]);
  assert.deepEqual(timeline.activeAt(4).map(cue => cue.index), [1]);
  assert.deepEqual(timeline.activeAt(5), []);
});

test("counts malformed timestamps, inverted ranges, missing text, and broken cue lines", () => {
  const result = parseSubtitles([
    "0\n00:00:60,000 --> 00:00:61,000\nInvalid seconds",
    "1\n00:00:03,000 --> 00:00:02,000\nBackwards",
    "2\n00:00:02,000 --> 00:00:02,000\nZero length",
    "3\n00:00:02,000 --> 00:00:03,000\n<i></i>",
    "4\nnot a timecode\nBroken",
    "00:00:04,000-->00:00:05,000\nGood",
  ].join("\n\n"), "test.srt");
  assert.equal(result.skipped, 5);
  assert.equal(result.cues[0].text, "Good");
});

test("rejects malformed files and WebVTT without a header", () => {
  assert.deepEqual(parseSubtitles("", "blank.srt"), { cues: [], skipped: 0 });
  assert.deepEqual(parseSubtitles("This is not timed.", "bad.srt"), { cues: [], skipped: 1 });
  assert.deepEqual(parseSubtitles("00:01.000 --> 00:02.000\nNo header", "bad.vtt"), { cues: [], skipped: 1 });
});

test("removes expected formatting while leaving hostile markup as plain text", () => {
  const payload = '<img src=x onerror="window.bad=true"> &lt;script&gt;bad()&lt;/script&gt; &#x1f680;';
  const { cues } = parseSubtitles("1\n00:00:00,000 --> 00:00:02,000\n<font color=red><i>" + payload + "</i></font>");
  assert.equal(cues[0].text, '<img src=x onerror="window.bad=true"> <script>bad()</script> 🚀');
});

test("searches Unicode dialogue across lines and filters by bookmarks", () => {
  const cues = [
    { index: 0, text: "Café on Tuesday" },
    { index: 1, text: "Café\nnext Tuesday" },
    { index: 2, text: "Wednesday" },
  ];
  assert.deepEqual(searchCues(cues, "  CAFÉ Tuesday ", new Set([1]), false).map(cue => cue.index), [0, 1]);
  assert.deepEqual(searchCues(cues, "café tuesday", new Set([1]), true).map(cue => cue.index), [1]);
  assert.deepEqual(searchCues(cues, "wrong", new Set(), false), []);
});

test("applies signed offsets to display and clamps padded practice playback to both video boundaries", () => {
  const cue = { index: 0, start: 0.1, end: 0.9, text: "First" };
  const timeline = new CueTimeline([cue]);
  assert.deepEqual(timeline.activeAt(0.17, 100), []);
  assert.deepEqual(timeline.activeAt(0.25, 100), [cue]);
  assert.deepEqual(timeline.activeAt(0, -200), [cue]);
  const selected = { type: "cues", first: 0, last: 0 };
  assert.deepEqual(practiceRange(selected, [cue], 1, -100, .25, .25), { start: 0, end: 1 });
  assert.equal(practiceRange(selected, [cue], 1, 1000, .25, .25), null);
});
