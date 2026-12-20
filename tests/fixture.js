const lines = [
  ["00:00:00.400", "00:00:01.350", "The train leaves at noon."],
  ["00:00:01.850", "00:00:02.750", "Meet me by the clock."],
  ["00:00:03.100", "00:00:04.600", "We have time for one more story."],
];

export async function generateFixtures() {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 180;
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
        graphics.fillStyle = "#25344b";
        graphics.fillRect(0, 0, 320, 180);
        graphics.fillStyle = "#dce9f7";
        graphics.fillRect(24 + seconds * 35, 84, 36, 36);
        graphics.font = "16px sans-serif";
        graphics.fillText("Synthetic test scene", 24, 38);
        if (seconds >= 5.7) recorder.stop();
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
