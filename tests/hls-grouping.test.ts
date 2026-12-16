import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { useMediaStore } from '@/sidepanel/stores/mediaStore';
import type { MediaItem } from '@/shared/types';

function playlist(name: string, tab = 1): MediaItem {
  return {
    id: name, originalFilename: name, url: 'https://example.org/' + name,
    sourceTabIds: [tab], primaryTabTitle: 'Player', primaryTabUrl: '',
    type: 'video', ext: 'm3u8', domain: 'example.org',
    sourceTag: 'perf-hls', streamType: 'hls',
  };
}

const master = playlist('master.m3u8');
const low = playlist('low.m3u8?key=1');
const high = playlist('high.m3u8');
const manifest = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=300000
low.m3u8?key=1
#EXT-X-STREAM-INF:BANDWIDTH=900000
high.m3u8`;

beforeEach(() => {
  setActivePinia(createPinia());
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    url === master.url ? new Response(manifest) : new Response('', { status: 403 })
  ));
});
afterEach(() => vi.unstubAllGlobals());

it('groups before filtering and keeps one batch target when all are selected', async () => {
  const store = useMediaStore();
  store.rawItems = [low, high, master];
  store.selectedMediaIds = new Set([low.id, high.id, master.id]);
  await vi.waitFor(() => expect(store.items).toHaveLength(1));
  expect(store.selectedItems).toEqual([master]);
  expect(store.batchTargetItems).toEqual([master]);
  expect(store.videoCount).toBe(1);
  expect(store.selectedHlsVariant[master.id]).toBe(high.url);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('moves a single selection to the matching quality and groups later captures', async () => {
  const store = useMediaStore();
  store.rawItems = [low];
  store.selectedMediaIds = new Set([low.id]);
  await nextTick();
  expect(fetch).not.toHaveBeenCalled();
  store.rawItems = [low, master];
  await vi.waitFor(() => expect(store.selectedItems).toEqual([master]));
  expect(store.selectedHlsVariant[master.id]).toBe(low.url);
  store.rawItems = [high, ...store.rawItems];
  await nextTick();
  expect(store.items).toEqual([master]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('keeps other tabs, distinct signed URLs and failed probes visible', async () => {
  const store = useMediaStore();
  const signed = playlist('low.m3u8?key=2');
  const other = playlist('high.m3u8', 2);
  store.rawItems = [master, low, signed, other];
  await vi.waitFor(() => expect(store.hlsProbeMap[signed.id]?.error).toContain('403'));
  expect(store.items).toEqual([master, signed, other]);
  expect(store.statusToast).toBeNull();
});
