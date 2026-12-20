// Local AAC demultiplexing for ordinary (unfragmented) ISO BMFF and Matroska.
// The output is a new audio-only MP4. Its payload is made from file-backed Blob
// slices, so neither the original file nor its video frames need to be copied.
const decoder = new TextDecoder();
const MIB = 1024 * 1024;
const MAX_METADATA = 32 * MIB;
const MAX_SAMPLES = 1_500_000;
const AAC_TYPE = 'audio/mp4; codecs="mp4a.40.2"';

function need(condition) {
  if (!condition) throw new Error("The container layout is unsupported or incomplete.");
}

function active(signal) {
  if (signal?.aborted) throw new DOMException("Audio selection cancelled.", "AbortError");
}

async function read(file, position, length, signal) {
  active(signal);
  need(position >= 0 && length >= 0 && position + length <= file.size && length <= MAX_METADATA);
  const bytes = new Uint8Array(length);
  for (let offset = 0; offset < length; offset += MIB) {
    const part = file.slice(position + offset, position + Math.min(length, offset + MIB));
    bytes.set(new Uint8Array(await part.arrayBuffer()), offset);
    active(signal);
  }
  return bytes;
}

const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const u16 = (bytes, at = 0) => view(bytes).getUint16(at);
const u32 = (bytes, at = 0) => view(bytes).getUint32(at);
function u64(bytes, at = 0) {
  const value = Number(view(bytes).getBigUint64(at));
  need(Number.isSafeInteger(value));
  return value;
}

function join(parts) {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let position = 0;
  for (const part of parts) {
    result.set(part, position);
    position += part.byteLength;
  }
  return result;
}

const ascii = string => Uint8Array.from(string, char => char.charCodeAt(0));
const zeros = length => new Uint8Array(length);
function words(...values) {
  const bytes = zeros(values.length * 4);
  const output = view(bytes);
  values.forEach((value, index) => output.setUint32(index * 4, value));
  return bytes;
}
function wide(value) {
  const bytes = zeros(8);
  view(bytes).setBigUint64(0, BigInt(value));
  return bytes;
}

function box(type, ...parts) {
  return join([words(8 + parts.reduce((sum, part) => sum + part.byteLength, 0)), ascii(type), ...parts]);
}

const full = (type, flags, ...parts) => box(type, words(flags), ...parts);
const matrix = words(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);
const fileType = box("ftyp", ascii("M4A "), words(0), ascii("isommp42"));
const dataReference = box("dinf", full("dref", 0, words(1), full("url ", 1)));

function muxAudio(file, { sampleEntry, timing, mapping, sizes, chunks, mediaScale, mediaDuration, movieScale,
  movieDuration, edits, composition, groups = [], offsetMs = 0 }) {
  let position = fileType.byteLength + 16;
  const data = [];
  let pending;
  const offsets = zeros(4 + chunks.length * 8);
  const index = view(offsets);
  index.setUint32(0, chunks.length);
  for (const [i, chunk] of chunks.entries()) {
    const [start, end] = chunk;
    index.setBigUint64(4 + i * 8, BigInt(position));
    position += end - start;
    if (pending?.[1] === start) pending[1] = end;
    else {
      if (pending) data.push(file.slice(...pending));
      pending = [start, end];
    }
  }
  if (pending) data.push(file.slice(...pending));
  const movie = full("mvhd", 1 << 24, zeros(16), words(movieScale), wide(movieDuration),
    words(0x10000, 0x01000000, 0, 0), matrix, zeros(24), words(2));
  const track = full("tkhd", (1 << 24) | 7, zeros(16), words(1, 0), wide(movieDuration),
    zeros(12), words(0x01000000), matrix, zeros(8));
  const media = full("mdhd", 1 << 24, zeros(16), words(mediaScale), wide(mediaDuration), words(0x55c40000));
  const handler = full("hdlr", 0, words(0), ascii("soun"), zeros(12), ascii("SoundHandler\0"));
  const table = box("stbl", sampleEntry, timing, mapping, sizes, full("co64", 0, offsets),
    ...(composition ? [composition] : []), ...groups);
  const info = box("minf", full("smhd", 0, words(0)), dataReference, table);
  const metadata = box("moov", movie, box("trak", track, ...(edits ? [edits] : []), box("mdia", media, handler, info)));
  const header = join([words(1), ascii("mdat"), wide(position - fileType.byteLength)]);
  return { blob: new Blob([fileType, header, ...data, metadata], { type: "audio/mp4" }), offsetMs };
}

function isoHeader(bytes, offset, base, limit) {
  need(offset + 8 <= bytes.length);
  const type = decoder.decode(bytes.subarray(offset + 4, offset + 8));
  const shortSize = u32(bytes, offset);
  const header = shortSize === 1 ? 16 : 8;
  const size = shortSize === 1 ? u64(bytes, offset + 8) : shortSize || limit - base;
  need(size >= header && base + size <= limit);
  return { type, start: base, body: base + header, end: base + size };
}

function isoChildren(bytes, start = 0, end = bytes.length) {
  const children = [];
  for (let at = start; at < end;) {
    const child = isoHeader(bytes, at, at, end);
    children.push(child);
    at = child.end;
  }
  return children;
}

const child = (bytes, parent, type, skip = 0) => parent &&
  isoChildren(bytes, parent.body + skip, parent.end).find(box => box.type === type);

function body(bytes, box) {
  need(box);
  return bytes.subarray(box.body, box.end);
}

function raw(bytes, box) {
  need(box);
  return bytes.subarray(box.start, box.end);
}

function isoTime(bytes) {
  need(bytes[0] === 0 || bytes[0] === 1);
  return bytes[0] ? { scale: u32(bytes, 20), duration: u64(bytes, 24), fieldsEnd: 32 }
    : { scale: u32(bytes, 12), duration: u32(bytes, 16), fieldsEnd: 20 };
}

const codecNames = {
  "ac-3": "AC-3", "ec-3": "E-AC-3", "dtsc": "DTS", "dtsh": "DTS-HD", alac: "ALAC",
  Opus: "Opus", fLaC: "FLAC", enca: "Encrypted audio", mp4a: "AAC",
  A_AC3: "AC-3", A_EAC3: "E-AC-3", A_DTS: "DTS", A_OPUS: "Opus", A_FLAC: "FLAC",
};

// ES_Descriptor -> DecoderConfigDescriptor -> DecoderSpecificInfo (ASC).
function aacDescription(data) {
  const desc = (at, tag, end) => {
    need(at < end && data[at++] === tag);
    let length = 0;
    for (let count = 0; count < 4; count += 1) {
      need(at < end);
      const byte = data[at++];
      length = length * 128 + (byte & 127);
      if (!(byte & 128)) {
        need(at + length <= end);
        return [at, at + length];
      }
    }
    need(false);
  };
  const [es, esEnd] = desc(4, 3, data.length);
  need(es + 3 <= esEnd);
  const flags = data[es + 2];
  let configAt = es + 3 + ((flags & 128) ? 2 : 0);
  if (flags & 64) configAt += 1 + data[configAt];
  if (flags & 32) configAt += 2;
  const [config, configEnd] = desc(configAt, 4, esEnd);
  need(data[config] === 0x40 && config + 13 <= configEnd);
  const [asc, end] = desc(config + 13, 5, configEnd);
  return data.subarray(asc, end);
}

const aacRates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
function aacLC(config) {
  // GASpecificConfig must use 1024 samples per packet and a declared channel configuration.
  const bits = u16(config);
  const rate = aacRates[(bits >> 7) & 15];
  const channels = [0, 1, 2, 3, 4, 5, 6, 8][(bits >> 3) & 15];
  need(bits >> 11 === 2 && rate && channels && !(bits & 7));
  // Explicit HE-AAC, unusual channel layouts and other profiles use the native/external path.
  return { rate, channels };
}

function languageFromMp4(bytes, mediaTime) {
  const packed = u16(bytes, mediaTime.fieldsEnd);
  const code = String.fromCharCode(96 + ((packed >> 10) & 31), 96 + ((packed >> 5) & 31), 96 + (packed & 31));
  return /^[a-z]{3}$/.test(code) ? code : "";
}

function localText(bytes) {
  return decoder.decode(bytes).split("\0", 1)[0].trim();
}

function mp4Track(bytes, trak, file, mediaData, movieScale, fragmented) {
  const mdia = child(bytes, trak, "mdia");
  const handler = body(bytes, child(bytes, mdia, "hdlr"));
  if (decoder.decode(handler.subarray(8, 12)) !== "soun") return null;
  const tkhd = body(bytes, child(bytes, trak, "tkhd"));
  const id = String(u32(tkhd, tkhd[0] ? 20 : 12));
  const media = body(bytes, child(bytes, mdia, "mdhd"));
  const mediaTime = isoTime(media);
  const extended = child(bytes, mdia, "elng");
  const language = (extended && localText(body(bytes, extended).subarray(4))) || languageFromMp4(media, mediaTime);
  const label = localText(handler.subarray(24));
  const minf = child(bytes, mdia, "minf");
  const stbl = child(bytes, minf, "stbl");
  const stsd = child(bytes, stbl, "stsd");
  const entries = stsd ? isoChildren(bytes, stsd.body + 8, stsd.end) : [];
  const entry = entries[0];
  const codec = codecNames[entry?.type] ?? entry?.type ?? "Unknown codec";
  const result = { id, language, label: /^\s*(sound|audio)\s*handler\s*$/i.test(label) ? "" : label, codec };
  if (entry?.type !== "mp4a") return result;
  try {
    need(entries.length === 1 && u32(bytes, stsd.body + 4) === 1 &&
      u16(bytes, entry.body + 6) === 1 && u16(bytes, entry.body + 8) === 0);
    const esds = child(bytes, entry, "esds", 28);
    const { channels } = aacLC(aacDescription(body(bytes, esds)));
    const dref = child(bytes, child(bytes, minf, "dinf"), "dref");
    const url = child(bytes, dref, "url ", 8);
    need(dref && u32(bytes, dref.body + 4) === 1 && u32(body(bytes, url)) === 1);
    result.channels = channels;
  } catch {
    result.codec = "AAC profile or data reference";
    return result;
  }
  result.mime = AAC_TYPE;
  if (fragmented) {
    result.limitation = "Local extraction is unavailable for fragmented MP4. Use a native track or external audio.";
    return result;
  }
  result.extract = signal => {
    active(signal);
    const stts = child(bytes, stbl, "stts");
    const stsz = child(bytes, stbl, "stsz");
    const stsc = child(bytes, stbl, "stsc");
    const stco = child(bytes, stbl, "stco");
    const offsetsBox = stco ?? child(bytes, stbl, "co64");
    const sizes = body(bytes, stsz);
    const timing = body(bytes, stts);
    const mapping = body(bytes, stsc);
    const offsets = body(bytes, offsetsBox);
    const step = stco ? 4 : 8;
    const fixed = u32(sizes, 4);
    const samples = u32(sizes, 8);
    const count = u32(offsets, 4);
    const runs = u32(mapping, 4);
    const timeRuns = u32(timing, 4);
    need(samples > 0 && samples <= MAX_SAMPLES && count > 0 && count <= samples && runs > 0 &&
      offsets.length === 8 + count * step && mapping.length === 8 + runs * 12 &&
      sizes.length === 12 + (fixed ? 0 : samples * 4) && timing.length === 8 + timeRuns * 8);
    let timed = 0;
    let duration = 0;
    for (let i = 0; i < timeRuns; i += 1) {
      const n = u32(timing, 8 + i * 8);
      const delta = u32(timing, 12 + i * 8);
      need(n > 0 && delta > 0);
      timed += n;
      duration += n * delta;
    }
    need(timed === samples && Number.isSafeInteger(duration));
    let last = 0;
    for (let i = 0; i < runs; i += 1) {
      const first = u32(mapping, 8 + i * 12);
      need(first > last && first <= count && (i || first === 1) && u32(mapping, 16 + i * 12) === 1);
      last = first;
    }
    const chunks = [];
    const sizeView = view(sizes);
    let sample = 0;
    let run = 0;
    for (let chunk = 1; chunk <= count; chunk += 1) {
      if (run + 1 < runs && u32(mapping, 20 + run * 12) === chunk) run += 1;
      const n = u32(mapping, 12 + run * 12);
      need(n > 0 && sample + n <= samples);
      const from = step === 4 ? u32(offsets, 4 + chunk * step) : u64(offsets, 4 + chunk * step);
      let length = n * fixed;
      if (!fixed) {
        for (let i = 0; i < n; i += 1) length += sizeView.getUint32(12 + 4 * (sample + i));
      }
      sample += n;
      const end = from + length;
      need(length > 0 && mediaData.some(box => from >= box.body && end <= box.end));
      chunks.push([from, end]);
    }
    need(sample === samples && movieScale > 0 && mediaTime.scale > 0);
    const edit = child(bytes, child(bytes, trak, "edts"), "elst");
    const movieDuration = tkhd[0] ? u64(tkhd, 28) : u32(tkhd, 20);
    const composition = child(bytes, stbl, "ctts");
    const groups = isoChildren(bytes, stbl.body, stbl.end).filter(box => ["sbgp", "sgpd"].includes(box.type));
    return muxAudio(file, {
      sampleEntry: raw(bytes, stsd), timing: raw(bytes, stts), mapping: raw(bytes, stsc), sizes: raw(bytes, stsz),
      chunks, mediaScale: mediaTime.scale, mediaDuration: duration, movieScale,
      movieDuration: movieDuration || Math.ceil(duration * movieScale / mediaTime.scale),
      edits: edit && box("edts", raw(bytes, edit)), composition: composition && raw(bytes, composition),
      groups: groups.map(group => raw(bytes, group)),
    });
  };
  return result;
}

async function inspectMp4(file, signal) {
  let init;
  let fragmented = false;
  const data = [];
  for (let at = 0, count = 0; at < file.size;) {
    need(++count <= 100000);
    const bytes = await read(file, at, Math.min(16, file.size - at), signal);
    const header = isoHeader(bytes, 0, at, file.size);
    if (header.type === "moov") {
      need(!init);
      init = await read(file, header.body, header.end - header.body, signal);
    } else if (header.type === "mdat") data.push(header);
    else if (header.type === "moof") fragmented = true;
    at = header.end;
  }
  need(init);
  const boxes = isoChildren(init);
  const movieScale = isoTime(body(init, boxes.find(box => box.type === "mvhd"))).scale;
  const tracks = boxes.filter(box => box.type === "trak")
    .map(box => mp4Track(init, box, file, data, movieScale, fragmented)).filter(Boolean);
  return { tracks, complete: true };
}

const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const TRACKS = 0x1654ae6b;
const CLUSTER = 0x1f43b675;

function vint(bytes, at, id = false) {
  const first = bytes[at];
  need(first > 0);
  let marker = 128;
  let length = 1;
  while (!(first & marker)) {
    marker >>= 1;
    length += 1;
  }
  need(at + length <= bytes.length && (!id || length <= 4));
  let value = id ? first : first & (marker - 1);
  let unknown = !id && value === marker - 1;
  for (let i = 1; i < length; i += 1) {
    value = value * 256 + bytes[at + i];
    unknown &&= bytes[at + i] === 255;
  }
  need(unknown || Number.isSafeInteger(value));
  return { value, length, unknown };
}

function ebmlHeader(bytes, at, base, limit) {
  const id = vint(bytes, at, true);
  const size = vint(bytes, at + id.length);
  const body = base + id.length + size.length;
  const end = size.unknown ? limit : body + size.value;
  need(end <= limit && end >= body);
  return { id: id.value, body, end, unknown: size.unknown };
}

function ebmlChildren(bytes) {
  const children = [];
  for (let at = 0; at < bytes.length;) {
    const element = ebmlHeader(bytes, at, at, bytes.length);
    need(!element.unknown);
    children.push(element);
    at = element.end;
  }
  return children;
}

class EbmlReader {
  constructor(file, signal) {
    Object.assign(this, { file, signal });
    this.window = new Uint8Array();
    this.start = 0;
  }

  async at(position, length) {
    active(this.signal);
    if (position < this.start || position + length > this.start + this.window.length) {
      this.start = position;
      this.window = await read(this.file, position, Math.min(Math.max(16384, length), this.file.size - position), this.signal);
    }
    return this.window.subarray(position - this.start, position - this.start + length);
  }

  async element(position, limit) {
    return ebmlHeader(await this.at(position, Math.min(12, limit - position)), 0, position, limit);
  }

  data({ body, end }) {
    return read(this.file, body, end - body, this.signal);
  }
}

function unsigned(bytes) {
  need(bytes.length > 0 && bytes.length <= 8);
  let value = 0;
  for (const byte of bytes) value = value * 256 + byte;
  need(Number.isSafeInteger(value));
  return value;
}

function float(bytes) {
  need(bytes.length === 4 || bytes.length === 8);
  return bytes.length === 4 ? view(bytes).getFloat32(0) : view(bytes).getFloat64(0);
}

function ebmlFields(bytes) {
  const fields = new Map(ebmlChildren(bytes).map(element => [element.id, bytes.subarray(element.body, element.end)]));
  return {
    has: id => fields.has(id),
    bytes: id => fields.get(id) ?? zeros(0),
    text: id => localText(fields.get(id) ?? zeros(0)),
    number: (id, fallback = 0) => fields.has(id) ? unsigned(fields.get(id)) : fallback,
  };
}

function descriptor(tag, ...parts) {
  const data = join(parts);
  need(data.length < 128);
  return join([Uint8Array.of(tag, data.length), data]);
}

function mkvSampleEntry(config, rate, channels) {
  const header = zeros(28);
  const output = view(header);
  output.setUint16(6, 1);
  output.setUint16(16, channels);
  output.setUint16(18, 16);
  output.setUint32(24, rate * 65536);
  const description = descriptor(3, Uint8Array.of(0, 1, 0),
    descriptor(4, Uint8Array.of(0x40, 0x15), zeros(11), descriptor(5, config)),
    descriptor(6, Uint8Array.of(2)));
  return full("stsd", 0, words(1), box("mp4a", header, full("esds", 0, description)));
}

function blockLayout(bytes, length, header) {
  const mode = (bytes[header - 1] >> 1) & 3;
  if (!mode) return { header, sizes: [length - header] };
  need(header < bytes.length);
  const count = bytes[header] + 1;
  header += 1;
  need(count > 1);
  const sizes = [];
  let total = 0;
  if (mode === 2) {
    const size = (length - header) / count;
    need(Number.isInteger(size) && size > 0);
    return { header, sizes: Array(count).fill(size) };
  }
  for (let i = 0; i < count - 1; i += 1) {
    let size;
    if (mode === 1) {
      size = 0;
      let byte;
      do {
        need(header < bytes.length);
        byte = bytes[header++];
        size += byte;
      } while (byte === 255);
    } else {
      const item = vint(bytes, header);
      header += item.length;
      size = i ? sizes[i - 1] + item.value - (2 ** (7 * item.length - 1) - 1) : item.value;
    }
    need(Number.isSafeInteger(size) && size > 0);
    sizes.push(size);
    total += size;
  }
  sizes.push(length - header - total);
  need(sizes.at(-1) > 0);
  return { header, sizes };
}

async function extractMkv(file, segment, number, scale, config, rate, channels, delay, signal) {
  const reader = new EbmlReader(file, signal);
  const chunks = [];
  const sizes = [];
  const mapping = [];
  let firstTime;
  let lastCount;
  let visited = 0;
  const packet = async (block, timecode, padded) => {
    const length = block.end - block.body;
    const head = await reader.at(block.body, Math.min(12, length));
    const track = vint(head, 0);
    if (track.value !== number) return;
    const flags = track.length + 2;
    need(!padded && timecode !== undefined && flags < head.length);
    const timestamp = (timecode + view(head).getInt16(track.length)) * scale / 1e9;
    firstTime ??= timestamp;
    // The output uses the sample clock. Permit timestamp rounding, but reject
    // discontinuities that cannot be represented by a continuous AAC track.
    need(Math.abs(timestamp - firstTime - sizes.length * 1024 / rate) <= 0.025);
    const lace = (head[flags] >> 1) & 3;
    const header = lace ? await reader.at(block.body, Math.min(4096, length)) : head;
    const layout = blockLayout(header, length, flags + 1);
    need(layout.sizes[0] > 0 && sizes.length + layout.sizes.length <= MAX_SAMPLES);
    chunks.push([block.body + layout.header, block.end]);
    if (layout.sizes.length !== lastCount) {
      lastCount = layout.sizes.length;
      mapping.push([chunks.length, lastCount, 1]);
    }
    sizes.push(...layout.sizes);
  };
  for (let at = segment.body; at < segment.end;) {
    const cluster = await reader.element(at, segment.end);
    need(!cluster.unknown);
    at = cluster.end;
    if (cluster.id !== CLUSTER) continue;
    let timecode;
    for (let pos = cluster.body; pos < cluster.end;) {
      if (++visited % 4096 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      const item = await reader.element(pos, cluster.end);
      need(!item.unknown);
      pos = item.end;
      if (item.id === 0xe7) timecode = unsigned(await reader.data(item));
      if (item.id === 0xa3) await packet(item, timecode, false);
      if (item.id === 0xa0) {
        let block;
        let padded = false;
        for (let next = item.body; next < item.end;) {
          const field = await reader.element(next, item.end);
          need(!field.unknown);
          next = field.end;
          if (field.id === 0xa1) block = field;
          if (field.id === 0x75a2) padded = unsigned(await reader.data(field)) !== 0;
        }
        if (block) await packet(block, timecode, padded);
      }
    }
  }
  need(sizes.length > 0);
  active(signal);
  const sizeTable = zeros(sizes.length * 4);
  const sizeView = view(sizeTable);
  sizes.forEach((size, index) => sizeView.setUint32(index * 4, size));
  const mapTable = zeros(mapping.length * 12);
  const mapView = view(mapTable);
  mapping.forEach((row, index) => row.forEach((value, column) => mapView.setUint32(index * 12 + column * 4, value)));
  const duration = sizes.length * 1024;
  return muxAudio(file, {
    sampleEntry: mkvSampleEntry(config, rate, channels),
    timing: full("stts", 0, words(1, sizes.length, 1024)),
    mapping: full("stsc", 0, words(mapping.length), mapTable),
    sizes: full("stsz", 0, words(0, sizes.length), sizeTable),
    chunks, mediaScale: rate, mediaDuration: duration, movieScale: rate, movieDuration: duration,
    offsetMs: firstTime * 1000 - delay / 1e6,
  });
}

async function inspectMkv(file, signal) {
  const reader = new EbmlReader(file, signal);
  const header = await reader.element(0, file.size);
  need(header.id === EBML && !header.unknown);
  const doc = ebmlFields(await reader.data(header)).text(0x4282);
  need(doc === "matroska" || doc === "webm");
  let segment;
  for (let at = header.end; at < file.size;) {
    const next = await reader.element(at, file.size);
    if (next.id === SEGMENT) { segment = next; break; }
    need(!next.unknown);
    at = next.end;
  }
  need(segment);
  let tracks;
  let scale;
  for (let at = segment.body; at < segment.end;) {
    const element = await reader.element(at, segment.end);
    if (element.unknown) break;
    if (element.id === INFO) scale = ebmlFields(await reader.data(element)).number(0x2ad7b1, 1000000);
    if (element.id === TRACKS) tracks = await reader.data(element);
    if (tracks && scale !== undefined) break;
    at = element.end;
  }
  need(tracks && (scale === undefined || scale > 0));
  const audio = [];
  for (const element of ebmlChildren(tracks)) {
    if (element.id !== 0xae) continue;
    const fields = ebmlFields(tracks.subarray(element.body, element.end));
    if (fields.number(0x83) !== 2 || fields.number(0xb9, 1) !== 1) continue;
    const number = fields.number(0xd7);
    const tag = fields.text(0x86);
    const aac = /^A_AAC(?:\/|$)/.test(tag);
    const track = {
      id: String(number), language: fields.text(0x22b59d) || fields.text(0x22b59c),
      label: fields.text(0x536e), codec: aac ? "AAC" : codecNames[tag] ?? (tag || "Unknown codec"),
    };
    audio.push(track);
    if (!aac) continue;
    if (fields.has(0x6d80) || fields.has(0x537f) || (fields.has(0x23314f) && float(fields.bytes(0x23314f)) !== 1)) {
      track.limitation = "This MKV audio uses track encoding or timing unavailable for local extraction. Use external audio.";
      continue;
    }
    try {
      const config = fields.bytes(0x63a2);
      const { rate, channels } = aacLC(config);
      need(rate < 65536 && config.length <= 64 && number > 0);
      const delay = fields.number(0x56aa);
      track.channels = channels;
      track.mime = AAC_TYPE;
      track.extract = captureSignal => extractMkv(file, segment, number, scale ?? 1000000, config, rate, channels, delay, captureSignal);
    } catch {
      track.codec = "AAC profile";
    }
  }
  return { tracks: audio, complete: true };
}

export async function inspectAudio(file, signal) {
  const marker = await read(file, 0, Math.min(12, file.size), signal);
  if (marker.length >= 4 && u32(marker) === EBML) return inspectMkv(file, signal);
  const type = decoder.decode(marker.subarray(4, 8));
  if (["ftyp", "moov", "mdat", "free", "wide", "skip"].includes(type)) return inspectMp4(file, signal);
  return { tracks: [], complete: false };
}
