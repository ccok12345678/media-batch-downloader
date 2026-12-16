import type { ExtractedRawMedia } from './types';

export type PreviewSource = Pick<ExtractedRawMedia, 'type' | 'previewUrl' | 'sourceTag' | 'width' | 'height'>;
const PLAYER_SOURCES = new Set(['video', 'video-source', 'perf-hls', 'perf-dash']);

// Network-only manifests don't identify their player. Use the largest player
// in the same document/tab and fall back to the page cover.
export function streamPreview(items: PreviewSource[], cover?: string) {
  let player: PreviewSource | undefined;
  let largestArea = -1;
  for (const item of items) {
    if (item.type === 'image' && item.sourceTag === 'meta') cover ??= item.previewUrl;
    if (item.type !== 'video' || !PLAYER_SOURCES.has(item.sourceTag ?? '')) continue;
    const area = (item.width ?? 0) * (item.height ?? 0);
    if (area > largestArea || (area === largestArea && !player?.previewUrl && item.previewUrl)) {
      player = item;
      largestArea = area;
    }
  }
  return { width: player?.width, height: player?.height, previewUrl: player?.previewUrl ?? cover };
}
