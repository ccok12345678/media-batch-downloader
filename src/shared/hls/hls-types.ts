export interface DemuxedSample {
  data: Uint8Array;
  /** Presentation timestamp in track timescale units */
  pts: number;
  /** Decode timestamp in track timescale units */
  dts: number;
  /** Optional explicit sample duration in track timescale units */
  duration?: number;
  isKeyframe: boolean;
}

export interface DemuxedVideoTrack {
  codec: 'avc1' | 'hvc1' | 'raw';
  timescale: number;
  width: number;
  height: number;
  sps?: Uint8Array[];
  pps?: Uint8Array[];
  vps?: Uint8Array[];
  /** Exact stsd sample-entry box bytes (e.g. avc1/hvc1/vp09) when demuxed from fMP4 */
  rawStsdEntry?: Uint8Array;
  samples: DemuxedSample[];
}

export interface DemuxedAudioTrack {
  codec: 'mp4a' | 'mp3' | 'raw';
  timescale: number;
  sampleRate: number;
  channelCount: number;
  /** Raw AudioSpecificConfig bytes for AAC esds */
  audioSpecificConfig?: Uint8Array;
  /** MPEG-4 objectTypeIndication (0x40 = AAC, 0x6B = MP3) */
  objectTypeIndication?: number;
  /** Exact stsd sample-entry box bytes when demuxed from fMP4 */
  rawStsdEntry?: Uint8Array;
  samples: DemuxedSample[];
}

export interface DemuxResult {
  video?: DemuxedVideoTrack;
  audio?: DemuxedAudioTrack;
}
