import type { FilterConfig, MediaItem } from './types';

export const DEFAULT_FILTER_CONFIG: FilterConfig = {
  mediaTypes: ['image', 'video'],
  extensions: [],
  tabIds: [],
  urlInclude: '',
  urlExclude: '',
  urlUseRegex: false,
  filenameInclude: '',
  filenameExclude: '',
  filenameUseRegex: false,
  filenameCaseSensitive: false,
  minWidth: undefined,
  minHeight: undefined,
  minFileSize: undefined,
  maxFileSize: undefined,
  hideRestricted: false,
};

export interface FilterValidationErrors {
  urlInclude?: string;
  urlExclude?: string;
  filenameInclude?: string;
  filenameExclude?: string;
}

export interface FilterResult {
  items: MediaItem[];
  errors: FilterValidationErrors;
}

export function createDefaultFilterConfig(): FilterConfig {
  return structuredClone(DEFAULT_FILTER_CONFIG);
}

interface CompiledMatcher {
  match: (target: string) => boolean;
  error?: string;
}

function compileMatcher(
  pattern: string,
  useRegex: boolean,
  caseSensitive: boolean
): CompiledMatcher | null {
  const trimmed = pattern.trim();
  if (!trimmed) return null;

  if (useRegex) {
    try {
      const regex = new RegExp(trimmed, caseSensitive ? '' : 'i');
      return {
        match: (target: string) => regex.test(target),
      };
    } catch (err) {
      return {
        match: () => true,
        error: err instanceof Error ? err.message : '無效的正規表達式',
      };
    }
  }

  const needle = caseSensitive ? trimmed : trimmed.toLowerCase();
  return {
    match: (target: string) => {
      const haystack = caseSensitive ? target : target.toLowerCase();
      return haystack.includes(needle);
    },
  };
}

export function normalizeItemExt(ext: string): string {
  return ext.trim().toLowerCase() || 'unknown';
}

export function filterMediaItems(items: MediaItem[], config: FilterConfig): FilterResult {
  const errors: FilterValidationErrors = {};

  const urlIncludeMatcher = compileMatcher(config.urlInclude, config.urlUseRegex, false);
  if (urlIncludeMatcher?.error) errors.urlInclude = urlIncludeMatcher.error;

  const urlExcludeMatcher = compileMatcher(config.urlExclude, config.urlUseRegex, false);
  if (urlExcludeMatcher?.error) errors.urlExclude = urlExcludeMatcher.error;

  const filenameIncludeMatcher = compileMatcher(
    config.filenameInclude,
    config.filenameUseRegex,
    config.filenameCaseSensitive
  );
  if (filenameIncludeMatcher?.error) errors.filenameInclude = filenameIncludeMatcher.error;

  const filenameExcludeMatcher = compileMatcher(
    config.filenameExclude,
    config.filenameUseRegex,
    config.filenameCaseSensitive
  );
  if (filenameExcludeMatcher?.error) errors.filenameExclude = filenameExcludeMatcher.error;

  const allowedTypes = new Set(config.mediaTypes);
  const allowedExts = new Set(config.extensions.map((e) => e.toLowerCase()));
  const allowedTabs = new Set(config.tabIds);

  const filtered = items.filter((item) => {
    // 1. Media type (OR within dimension)
    if (allowedTypes.size > 0 && !allowedTypes.has(item.type)) {
      return false;
    }

    // 2. Restricted toggle
    if (config.hideRestricted && item.restricted) {
      return false;
    }

    // 3. File extension (OR within dimension; empty = all)
    if (allowedExts.size > 0) {
      const normalizedExt = normalizeItemExt(item.ext);
      if (!allowedExts.has(normalizedExt)) {
        return false;
      }
    }

    // 4. Source tab (OR within dimension; empty = all)
    if (allowedTabs.size > 0) {
      const hasMatchingTab = item.sourceTabIds.some((tid) => allowedTabs.has(tid));
      if (!hasMatchingTab) {
        return false;
      }
    }

    // 5. URL include / exclude
    if (urlIncludeMatcher && !urlIncludeMatcher.error && !urlIncludeMatcher.match(item.url)) {
      return false;
    }
    if (urlExcludeMatcher && !urlExcludeMatcher.error && urlExcludeMatcher.match(item.url)) {
      return false;
    }

    // 6. Filename include / exclude (matches full filename with ext)
    const fullName = item.ext ? `${item.originalFilename}.${item.ext}` : item.originalFilename;
    if (
      filenameIncludeMatcher &&
      !filenameIncludeMatcher.error &&
      !filenameIncludeMatcher.match(fullName)
    ) {
      return false;
    }
    if (
      filenameExcludeMatcher &&
      !filenameExcludeMatcher.error &&
      filenameExcludeMatcher.match(fullName)
    ) {
      return false;
    }

    // 7. Minimum dimensions (if item has known dimension and is smaller, filter out)
    if (typeof config.minWidth === 'number' && config.minWidth > 0) {
      if (typeof item.width === 'number' && item.width < config.minWidth) {
        return false;
      }
    }
    if (typeof config.minHeight === 'number' && config.minHeight > 0) {
      if (typeof item.height === 'number' && item.height < config.minHeight) {
        return false;
      }
    }

    // 8. File size range (if item has known fileSize)
    if (typeof config.minFileSize === 'number' && config.minFileSize > 0) {
      if (typeof item.fileSize === 'number' && item.fileSize < config.minFileSize) {
        return false;
      }
    }
    if (typeof config.maxFileSize === 'number' && config.maxFileSize > 0) {
      if (typeof item.fileSize === 'number' && item.fileSize > config.maxFileSize) {
        return false;
      }
    }

    return true;
  });

  return { items: filtered, errors };
}

export function computeExtensionCounts(
  items: MediaItem[]
): Array<{ ext: string; count: number }> {
  const map = new Map<string, number>();
  for (const item of items) {
    const ext = normalizeItemExt(item.ext);
    map.set(ext, (map.get(ext) ?? 0) + 1);
  }
  return Array.from(map.entries())
    .map(([ext, count]) => ({ ext, count }))
    .sort((a, b) => b.count - a.count || a.ext.localeCompare(b.ext));
}

export function computeDomainCounts(
  items: MediaItem[]
): Array<{ domain: string; count: number }> {
  const map = new Map<string, number>();
  for (const item of items) {
    map.set(item.domain, (map.get(item.domain) ?? 0) + 1);
  }
  return Array.from(map.entries())
    .map(([domain, count]) => ({ domain, count }))
    .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
}
