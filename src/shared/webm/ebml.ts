/**
 * Minimal, dependency-free EBML / Matroska / WebM binary primitives.
 *
 * Implements VINT (Variable-Size Integer) decoding/encoding for Element IDs,
 * Element Data Sizes, and Track Numbers, plus big-endian uint/int/float/UTF-8
 * codecs and a lightweight element walker for WebM demuxing and muxing.
 */

// ---------------------------------------------------------------------------
// Matroska / WebM Element IDs
// ---------------------------------------------------------------------------

export const EBML_ID = {
  // EBML Header
  EBML: 0x1a45dfa3,
  EBMLVersion: 0x4286,
  EBMLReadVersion: 0x42f7,
  EBMLMaxIDLength: 0x42f2,
  EBMLMaxSizeLength: 0x42f3,
  DocType: 0x4282,
  DocTypeVersion: 0x4287,
  DocTypeReadVersion: 0x4285,

  // Global
  Void: 0xec,

  // Segment & Top-level children
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Seek: 0x4dbb,
  SeekID: 0x53ab,
  SeekPosition: 0x53ac,

  // Segment Info
  Info: 0x1549a966,
  TimestampScale: 0x2ad7b1,
  Duration: 0x4489,
  MuxingApp: 0x4d80,
  WritingApp: 0x5741,

  // Tracks
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackUID: 0x73c5,
  TrackType: 0x83,
  FlagEnabled: 0xb9,
  FlagDefault: 0x88,
  FlagLacing: 0x9c,
  DefaultDuration: 0x23e383,
  Language: 0x22b59c,
  CodecID: 0x86,
  CodecPrivate: 0x63a2,
  CodecDelay: 0x56aa,
  SeekPreRoll: 0x56bb,
  Video: 0xe0,
  PixelWidth: 0xb0,
  PixelHeight: 0xba,
  DisplayWidth: 0x54b0,
  DisplayHeight: 0x54ba,
  Audio: 0xe1,
  SamplingFrequency: 0xb5,
  OutputSamplingFrequency: 0x78b5,
  Channels: 0x9f,
  BitDepth: 0x6264,

  // Cluster & Blocks
  Cluster: 0x1f43b675,
  Timestamp: 0xe7,
  SimpleBlock: 0xa3,
  BlockGroup: 0xa0,
  Block: 0xa1,
  BlockDuration: 0x9b,
  ReferenceBlock: 0xfb,
  DiscardPadding: 0x75a2,
  BlockAdditions: 0x75a1,

  // Cues
  Cues: 0x1c53bb6b,
  CuePoint: 0xbb,
  CueTime: 0xb3,
  CueTrackPositions: 0xb7,
  CueTrack: 0xf7,
  CueClusterPosition: 0xf1,
} as const;

export const WEBM_TRACK_TYPE_VIDEO = 1;
export const WEBM_TRACK_TYPE_AUDIO = 2;
export const DEFAULT_TIMESTAMP_SCALE = 1_000_000; // 1 ms in nanoseconds

/** Root-level Matroska element IDs that can terminate an unknown-size Segment */
export const ROOT_LEVEL_ELEMENTS = new Set<number>([EBML_ID.EBML, EBML_ID.Segment]);

/** Top-level Segment child IDs that can terminate an unknown-size Cluster or sibling */
export const TOP_LEVEL_SEGMENT_CHILDREN = new Set<number>([
  EBML_ID.SeekHead,
  EBML_ID.Info,
  EBML_ID.Tracks,
  EBML_ID.Cluster,
  EBML_ID.Cues,
  EBML_ID.Void,
  EBML_ID.EBML,
  EBML_ID.Segment,
  0x1254c367, // Tags
  0x1043a770, // Chapters
  0x1941a469, // Attachments
]);

// ---------------------------------------------------------------------------
// VINT Decoding
// ---------------------------------------------------------------------------

export interface VintResult {
  /** Decoded value (for IDs: includes marker bit; for sizes: marker bit stripped; -1 if unknown size) */
  value: number;
  /** Number of bytes consumed (1..8) */
  length: number;
  /** True when all VINT data bits are 1 (unknown/indeterminate size) */
  isUnknown: boolean;
}

/**
 * Counts the byte width of an EBML VINT from its leading byte (1..8), or 0 if invalid.
 */
export function vintWidth(firstByte: number): number {
  if (firstByte === 0) return 0;
  let mask = 0x80;
  for (let width = 1; width <= 8; width++) {
    if ((firstByte & mask) !== 0) return width;
    mask >>>= 1;
  }
  return 0;
}

/**
 * Reads an EBML Element ID (1..4 bytes, preserving the leading marker bit).
 */
export function readElementId(data: Uint8Array, offset: number, end = data.byteLength): VintResult | null {
  if (offset >= end) return null;
  const first = data[offset];
  const width = vintWidth(first);
  if (width === 0 || width > 4 || offset + width > end) return null;

  let value = 0;
  for (let i = 0; i < width; i++) {
    value = value * 256 + data[offset + i];
  }
  return { value, length: width, isUnknown: false };
}

/**
 * Reads an EBML VINT data value (1..8 bytes, stripping the leading marker bit).
 * Used for element data sizes and block track numbers.
 */
export function readVintValue(data: Uint8Array, offset: number, end = data.byteLength): VintResult | null {
  if (offset >= end) return null;
  const first = data[offset];
  const width = vintWidth(first);
  if (width === 0 || offset + width > end) return null;

  const firstMask = width === 8 ? 0x00 : (1 << (8 - width)) - 1;
  const firstData = first & firstMask;
  let allOnes = firstData === firstMask;
  let value = firstData;

  for (let i = 1; i < width; i++) {
    const b = data[offset + i];
    if (b !== 0xff) allOnes = false;
    value = value * 256 + b;
  }

  return {
    value: allOnes ? -1 : value,
    length: width,
    isUnknown: allOnes,
  };
}

// ---------------------------------------------------------------------------
// Element Iteration
// ---------------------------------------------------------------------------

export interface EbmlElement {
  id: number;
  /** Offset of the first byte of the Element ID */
  start: number;
  /** Offset of the first byte of the element payload */
  dataStart: number;
  /** Offset one byte past the end of the element payload */
  end: number;
  /** Declared payload size, or -1 if unknown size */
  size: number;
  isUnknownSize: boolean;
}

/**
 * Iterates child EBML elements within `[start, end)`.
 * Handles unknown-size elements cleanly by stopping at the next sibling/parent
 * boundary (or `end` when no boundary matcher is provided).
 */
export function iterateEbmlElements(
  data: Uint8Array,
  start: number,
  end = data.byteLength,
  stopBoundaryIds?: Set<number>
): EbmlElement[] {
  const elements: EbmlElement[] = [];
  let pos = start;

  while (pos < end) {
    const idRes = readElementId(data, pos, end);
    if (!idRes) break;
    const sizeRes = readVintValue(data, pos + idRes.length, end);
    if (!sizeRes) break;

    const dataStart = pos + idRes.length + sizeRes.length;
    let elemEnd: number;

    if (sizeRes.isUnknown) {
      elemEnd = end;
      const boundaries =
        idRes.value === EBML_ID.Segment ? ROOT_LEVEL_ELEMENTS : stopBoundaryIds;
      if (boundaries) {
        // Scan child elements inside this unknown-size master until a boundary ID appears
        let scan = dataStart;
        while (scan < end) {
          const nextId = readElementId(data, scan, end);
          if (!nextId) break;
          if (boundaries.has(nextId.value)) {
            elemEnd = scan;
            break;
          }
          const nextSize = readVintValue(data, scan + nextId.length, end);
          if (!nextSize) break;
          if (nextSize.isUnknown) {
            // Nested unknown-size element (e.g. unknown-size Cluster inside unknown-size Segment):
            // advance past its children until a segment-level boundary appears
            let inner = scan + nextId.length + nextSize.length;
            while (inner < end) {
              const innerId = readElementId(data, inner, end);
              if (!innerId || TOP_LEVEL_SEGMENT_CHILDREN.has(innerId.value)) break;
              const innerSize = readVintValue(data, inner + innerId.length, end);
              if (!innerSize || innerSize.isUnknown) {
                inner = end;
                break;
              }
              const innerEnd = inner + innerId.length + innerSize.length + innerSize.value;
              if (innerEnd <= inner || innerEnd > end) {
                inner = end;
                break;
              }
              inner = innerEnd;
            }
            scan = inner;
            continue;
          }
          const nextEnd = scan + nextId.length + nextSize.length + nextSize.value;
          if (nextEnd <= scan || nextEnd > end) break;
          scan = nextEnd;
        }
      }
    } else {
      elemEnd = Math.min(end, dataStart + sizeRes.value);
    }

    elements.push({
      id: idRes.value,
      start: pos,
      dataStart,
      end: elemEnd,
      size: sizeRes.isUnknown ? -1 : sizeRes.value,
      isUnknownSize: sizeRes.isUnknown,
    });

    if (elemEnd <= pos) break;
    pos = elemEnd;
  }

  return elements;
}

// ---------------------------------------------------------------------------
// Scalar Decoders
// ---------------------------------------------------------------------------

export function readEbmlUint(data: Uint8Array, start: number, end: number): number {
  let value = 0;
  for (let i = start; i < end; i++) {
    value = value * 256 + data[i];
  }
  return value;
}

export function readEbmlInt(data: Uint8Array, start: number, end: number): number {
  const len = end - start;
  if (len <= 0) return 0;
  // Sign-extend first byte
  let value = data[start] & 0x80 ? data[start] - 256 : data[start];
  for (let i = start + 1; i < end; i++) {
    value = value * 256 + data[i];
  }
  return value;
}

export function readEbmlFloat(data: Uint8Array, start: number, end: number): number {
  const len = end - start;
  if (len === 0) return 0;
  const view = new DataView(data.buffer, data.byteOffset + start, len);
  if (len === 4) return view.getFloat32(0, false);
  if (len === 8) return view.getFloat64(0, false);
  return 0;
}

const utf8Decoder = new TextDecoder('utf-8');
const utf8Encoder = new TextEncoder();

export function readEbmlString(data: Uint8Array, start: number, end: number): string {
  let trimEnd = end;
  while (trimEnd > start && data[trimEnd - 1] === 0) {
    trimEnd--;
  }
  return utf8Decoder.decode(data.subarray(start, trimEnd));
}

// ---------------------------------------------------------------------------
// EBML Encoders
// ---------------------------------------------------------------------------

export function encodeElementId(id: number): Uint8Array {
  if (id <= 0xff) return new Uint8Array([id]);
  if (id <= 0xffff) return new Uint8Array([(id >>> 8) & 0xff, id & 0xff]);
  if (id <= 0xffffff) return new Uint8Array([(id >>> 16) & 0xff, (id >>> 8) & 0xff, id & 0xff]);
  return new Uint8Array([(id >>> 24) & 0xff, (id >>> 16) & 0xff, (id >>> 8) & 0xff, id & 0xff]);
}

/**
 * Encodes an unsigned integer as an EBML VINT size/track value.
 * Never produces the reserved all-ones unknown-size sentinel unless `fixedWidth`
 * is explicitly passed with value `-1`.
 */
export function encodeVintValue(value: number, fixedWidth?: number): Uint8Array {
  if (value < 0) {
    // Unknown size sentinel
    const width = fixedWidth ?? 8;
    const out = new Uint8Array(width);
    out.fill(0xff);
    out[0] = (1 << (8 - width)) | (width === 8 ? 0x00 : (1 << (8 - width)) - 1);
    return out;
  }

  let width = fixedWidth ?? 1;
  if (!fixedWidth) {
    // Max encodable non-sentinel value for width w is (2^(7*w) - 2)
    while (width < 8) {
      const limit = Math.pow(2, 7 * width) - 2;
      if (value <= limit) break;
      width++;
    }
  }

  const out = new Uint8Array(width);
  let remaining = Math.floor(value);
  for (let i = width - 1; i >= 0; i--) {
    out[i] = remaining % 256;
    remaining = Math.floor(remaining / 256);
  }
  out[0] |= 1 << (8 - width);
  return out;
}

export function encodeUintBytes(value: number, minBytes = 1): Uint8Array {
  const safe = Math.max(0, Math.floor(value));
  const bytes: number[] = [];
  let rem = safe;
  do {
    bytes.unshift(rem % 256);
    rem = Math.floor(rem / 256);
  } while (rem > 0);
  while (bytes.length < minBytes) {
    bytes.unshift(0);
  }
  return new Uint8Array(bytes);
}

export function encodeIntBytes(value: number): Uint8Array {
  const n = Math.trunc(value);
  // Find minimum signed big-endian byte width (1..8)
  for (let width = 1; width <= 8; width++) {
    const half = Math.pow(2, width * 8 - 1);
    if (n >= -half && n < half) {
      const out = new Uint8Array(width);
      let v = BigInt(n);
      if (v < 0n) {
        v += 1n << BigInt(width * 8);
      }
      for (let i = width - 1; i >= 0; i--) {
        out[i] = Number(v & 0xffn);
        v >>= 8n;
      }
      return out;
    }
  }
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, BigInt(n), false);
  return out;
}

export function encodeFloat64Bytes(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, value, false);
  return out;
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i].byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], offset);
    offset += parts[i].byteLength;
  }
  return out;
}

export function ebmlElement(id: number, ...payloads: Uint8Array[]): Uint8Array {
  let payloadLen = 0;
  for (let i = 0; i < payloads.length; i++) payloadLen += payloads[i].byteLength;
  const idBytes = encodeElementId(id);
  const sizeBytes = encodeVintValue(payloadLen);
  const out = new Uint8Array(idBytes.byteLength + sizeBytes.byteLength + payloadLen);
  let offset = 0;
  out.set(idBytes, offset);
  offset += idBytes.byteLength;
  out.set(sizeBytes, offset);
  offset += sizeBytes.byteLength;
  for (let i = 0; i < payloads.length; i++) {
    out.set(payloads[i], offset);
    offset += payloads[i].byteLength;
  }
  return out;
}

export function ebmlUint(id: number, value: number, minBytes = 1): Uint8Array {
  return ebmlElement(id, encodeUintBytes(value, minBytes));
}

export function ebmlInt(id: number, value: number): Uint8Array {
  return ebmlElement(id, encodeIntBytes(value));
}

export function ebmlFloat64(id: number, value: number): Uint8Array {
  return ebmlElement(id, encodeFloat64Bytes(value));
}

export function ebmlString(id: number, text: string): Uint8Array {
  return ebmlElement(id, utf8Encoder.encode(text));
}

/**
 * Builds an EBML Void element occupying exactly `totalBytes` bytes (must be >= 2).
 */
export function ebmlVoid(totalBytes: number): Uint8Array {
  if (totalBytes < 2) {
    throw new Error(`Void element requires at least 2 bytes, got ${totalBytes}`);
  }
  // ID (0xEC) is 1 byte; choose minimal size VINT width such that 1 + sizeWidth + payload = totalBytes
  let sizeWidth = 1;
  while (sizeWidth < 8) {
    const payload = totalBytes - 1 - sizeWidth;
    if (payload <= Math.pow(2, 7 * sizeWidth) - 2) break;
    sizeWidth++;
  }
  const payloadLen = totalBytes - 1 - sizeWidth;
  const out = new Uint8Array(totalBytes);
  out[0] = EBML_ID.Void;
  out.set(encodeVintValue(payloadLen, sizeWidth), 1);
  return out;
}
