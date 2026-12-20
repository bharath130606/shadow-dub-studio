// Each anchor ties source seconds to the microphone's pause-free clock.
// Between anchors, the video advances at the recorded rate, the voice at 1x.
export function markRate(points, source, elapsedMs, rate) {
  const previous = points.at(-1);
  const point = { source, elapsedMs: Math.round(elapsedMs), rate };
  if (!previous || source > previous.source) points.push(point);
  else if (source === previous.source) previous.rate = rate;
}

export function anchorAt(points, time) {
  let low = 0;
  let high = points.length;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if (points[mid].source <= time) low = mid;
    else high = mid;
  }
  return points[low];
}

export function mappedTime(take, time) {
  const anchor = anchorAt(take.timeline, time);
  return (anchor.elapsedMs - take.offsetMs) / 1000 + (time - anchor.source) / anchor.rate;
}
