const lines = [
  ["00:00:00.400", "00:00:01.350", "The train leaves at noon."],
  ["00:00:01.850", "00:00:02.750", "Meet me by the clock."],
  ["00:00:03.100", "00:00:04.600", "We have time for one more story."],
  ["00:00:04.700", "00:00:05.700", "Do you remember this place?"],
  ["00:00:05.900", "00:00:06.900", "The old lighthouse?"],
  ["00:00:07.000", "00:00:08.400", "We used to count the ships."],
  ["00:00:08.600", "00:00:09.600", "All the way to the horizon."],
  ["00:00:09.800", "00:00:10.800", "I can still hear the bells."],
  ["00:00:11.000", "00:00:12.200", "Come on, let's go!"],
];

export async function generateFixtures() {
  const canvas = document.createElement("canvas");
  canvas.width = 960;
  canvas.height = 540;
  const graphics = canvas.getContext("2d");
  const canvasStream = canvas.captureStream(25);
  const context = new AudioContext();
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  const tone = context.createMediaStreamDestination();
  oscillator.frequency.value = 330;
  gain.gain.value = 0.035;
  oscillator.connect(gain).connect(tone);
  const stream = new MediaStream([...canvasStream.getVideoTracks(), ...tone.stream.getAudioTracks()]);
  const mimeType = ["video/webm;codecs=vp8,opus", "video/webm", "video/mp4"]
    .find(type => MediaRecorder.isTypeSupported(type));
  try {
    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    await context.resume();
    oscillator.start();
    const video = await new Promise((resolve, reject) => {
      const chunks = [];
      const started = performance.now();
      let frame;
      const draw = () => {
        const seconds = (performance.now() - started) / 1000;
        lighthouse(graphics, seconds);
        if (seconds >= 12.6) recorder.stop();
        else frame = requestAnimationFrame(draw);
      };
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recorder.onerror = () => { cancelAnimationFrame(frame); reject(new Error("Test video generation failed.")); };
      recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType }));
      recorder.start(250);
      draw();
    });
    const srt = lines.map(([start, end, line], index) =>
      [index + 1, start.replace(".", ",") + " --> " + end.replace(".", ","), line].join("\n")).join("\n\n");
    const vtt = "WEBVTT\n\n" + lines.map(([start, end, line]) => start + " --> " + end + "\n" + line).join("\n\n");
    const extension = video.type.startsWith("video/mp4") ? "mp4" : "webm";
    return [
      ["test-scene." + extension, video],
      ["test-scene.srt", new Blob([srt], { type: "application/x-subrip" })],
      ["test-scene.vtt", new Blob([vtt], { type: "text/vtt" })],
    ];
  } finally {
    for (const track of stream.getTracks()) track.stop();
    await context.close();
  }
}

const button = document.getElementById("generate");
let urls = [];
button.addEventListener("click", async () => {
  button.disabled = true;
  const status = document.getElementById("fixture-status");
  status.textContent = "Generating test media…";
  try {
    for (const url of urls) URL.revokeObjectURL(url);
    urls = [];
    const entries = await generateFixtures();
    document.getElementById("fixture-files").replaceChildren(...entries.map(([name, blob]) => {
      const row = document.createElement("li");
      const link = document.createElement("a");
      const url = URL.createObjectURL(blob);
      urls.push(url);
      link.href = url;
      link.download = name;
      link.textContent = name;
      row.append(link);
      return row;
    }));
    status.textContent = "Fixtures ready.";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

// Original coastal scene. Moving ripples and gulls make frozen frames visible.
function lighthouse(ctx, seconds) {
  const rect = (color, ...box) => { ctx.fillStyle = color; ctx.fillRect(...box); };
  const path = (color, d) => { ctx.fillStyle = color; ctx.fill(new Path2D(d)); };
  const sky = ctx.createLinearGradient(0, 0, 0, 317);
  sky.addColorStop(0, "#68add0");
  sky.addColorStop(.62, "#fcd8b0");
  sky.addColorStop(1, "#ffb27f");
  rect(sky, 0, 0, 960, 540);
  ctx.beginPath();
  ctx.arc(364, 207, 64, 0, Math.PI * 2);
  ctx.fillStyle = "#fff8cf";
  ctx.fill();
  path("#fff2d4", "M0 123Q41 113 84 115Q120 79 158 113L243 119L106 123L0 132 M483 155L562 148L632 153Z M590 86L750 77Q784 52 824 62Q911 17 960 40V75Z");
  path("#aa8890", "M0 272L110 245L210 279L254 264L300 285L336 275L370 288L490 252L550 274L661 250L769 274L940 221L960 226V330H0Z");
  path("#716e86", "M0 280L121 290L234 278L300 287L354 302L435 294L536 306L692 278L845 270L960 247V320H0Z");
  rect("#4c91a6", 0, 317, 960, 240);
  rect("#f7cba1", 0, 317, 960, 3);
  for (let i = 0; i < 300; i++) {
    const y = i * 71 % 209;
    const x = (i * 139 % 990) - 30 + 6 * Math.cos(i + seconds);
    rect(Math.abs(x - 345) < 50 + y / 3 ? "#ffdfaa" : i % 2 ? "#8bc4c7" : "#35758c", x, 320 + y, 4 + i % 46, y / 95 + 1);
  }
  path("#294960", "M0 258L60 272L131 266L242 282L272 304L263 339L313 378L283 381L326 425L0 454Z");
  path("#142f46", "M0 317L86 330L65 374L133 408L94 457L0 472 M134 297L222 312L203 361L263 409L202 392L149 352");
  path("#517465", "M0 246L47 263L131 259L192 273L241 275L272 304L112 288L50 300L0 282Z");
  path("#fff0cd", "M133 273L150 120H185L204 276Z");
  path("#ce5344", "M145 166H191L196 203H141Z M144 106L167 87L191 106Z");
  path("#25394d55", "M133 273L150 122L166 122L164 273Z");
  rect("#233646", 148, 106, 39, 17);
  rect("#ffe195", 165, 108, 18, 13);
  rect("#233646", 140, 122, 55, 6);
  rect("#233646", 165, 79, 3, 15);
  for (const y of [139, 179, 220]) rect("#223746", 167, y, 6, 12);
  rect("#1a3047", 161, 253, 17, 21);
  rect("#faf2d3", 61, 241, 81, 28);
  path("#b3423c", "M50 245L72 225H127L150 245Z");
  for (const x of [75, 94, 113]) rect("#374957", x, 249, 8, 12);
  for (let i = 0; i < 5; i++) {
    ctx.save();
    ctx.translate(285 + i * 32 + seconds * 5, 80 + i * 9 + 18 * Math.cos(i));
    const wing = 5 + Math.sin(seconds * 2 + i) * 4;
    path("#254359", `M-12 -4Q-6 -${wing} 0 0Q6 -${wing} 12 -4Q4 -3 0 4Q-4 -3 -12 -4`);
    ctx.restore();
  }
  path("#162d40", "M0 396L98 443L147 438L225 475L327 472L419 520L535 540H0Z M680 540L840 492L895 504L960 472V540Z");
}
