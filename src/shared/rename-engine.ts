import type {
  DownloadLocationConfig,
  MediaItem,
  RenameConfig,
} from './types';

const ILLEGAL_CHARS_REGEX = /[<>:"/\\|?*\x00-\x1f\x7f]/g;
const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

export const PATH_TOKENS = ['{date}', '{domain}', '{tabTitle}', '{type}'] as const;
export const NAME_TOKENS = [
  '{name}',
  '{index:03d}',
  '{tabTitle}',
  '{domain}',
  '{date}',
  '{width}x{height}',
] as const;

export function appendSubdirTokenValue(current: string, token: string): string {
  const trimmed = current.trim();
  if (!trimmed) return token;
  return trimmed.endsWith('/') ? `${trimmed}${token}` : `${trimmed}/${token}`;
}

export function appendTemplateTokenValue(current: string, token: string): string {
  return current ? `${current}_${token}` : token;
}

interface RenamePreviewEntry {
  mediaId: string;
  originalDisplay: string;
  targetFilename: string;
  targetSubdir: string;
  targetRelativePath: string;
  ext: string;
  collisionResolved: boolean;
  isManualOverride: boolean;
}

interface BatchRenameResult {
  entries: RenamePreviewEntry[];
  regexError?: string;
}

export function sanitizeSegment(raw: string, maxLength = 120): string {
  let clean = raw
    .replace(ILLEGAL_CHARS_REGEX, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/g, '')
    .replace(/\.+$/g, '')
    .trim();

  if (!clean) {
    clean = 'media';
  }

  // Guard Windows reserved device names (with or without extension)
  const baseUpper = clean.split('.')[0].toUpperCase();
  if (WINDOWS_RESERVED_NAMES.has(baseUpper)) {
    clean = `${clean}_`;
  }

  if (clean.length > maxLength) {
    clean = clean.slice(0, maxLength).replace(/[.\s]+$/g, '') || 'media';
  }

  return clean;
}

export function sanitizeFilenameWithExt(
  stem: string,
  ext: string,
  maxStemLength = 120
): string {
  const safeStem = sanitizeSegment(stem, maxStemLength);
  const safeExt = ext
    .trim()
    .toLowerCase()
    .replace(/^\.+/, '')
    .replace(/[^a-z0-9]/g, '');

  return safeExt ? `${safeStem}.${safeExt}` : safeStem;
}

export function sanitizeRelativeSubdir(rawSubdir: string): string {
  if (!rawSubdir || !rawSubdir.trim()) return '';

  // Normalize slashes and strip drive letters (e.g. C:\ or C:/) and leading slashes
  let normalized = rawSubdir.trim().replace(/\\/g, '/');
  normalized = normalized.replace(/^[a-zA-Z]:/, '');
  normalized = normalized.replace(/^\/+/, '');

  const segments = normalized
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..')
    .map((s) => sanitizeSegment(s, 80));

  return segments.join('/');
}

function formatDateParts(date: Date): { dateStr: string; timeStr: string } {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const dateStr = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const timeStr = `${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
  return { dateStr, timeStr };
}

interface TokenContext {
  item: MediaItem;
  seqNumber: number;
  defaultPadLength: number;
  dateStr: string;
  timeStr: string;
}

function resolveEffectiveOutputExt(item: MediaItem): string {
  const lowerExt = item.ext.toLowerCase();
  if (
    item.streamType === 'hls' ||
    item.streamType === 'dash' ||
    lowerExt === 'm3u8' ||
    lowerExt === 'mpd'
  ) {
    return 'mp4';
  }
  return item.ext;
}

function expandTokens(template: string, ctx: TokenContext): string {
  const { item, seqNumber, defaultPadLength, dateStr, timeStr } = ctx;

  return template.replace(/\{([a-zA-Z]+)(?::0?(\d+)d)?\}/g, (match, token: string, padSpec?: string) => {
    switch (token) {
      case 'name':
        return item.originalFilename || 'media';
      case 'ext':
        return resolveEffectiveOutputExt(item) || '';
      case 'index': {
        const pad = padSpec ? Math.max(1, Math.min(10, parseInt(padSpec, 10))) : defaultPadLength;
        return String(seqNumber).padStart(pad, '0');
      }
      case 'tabTitle':
        return sanitizeSegment(item.primaryTabTitle || 'tab', 60);
      case 'domain':
        return sanitizeSegment(item.domain || 'unknown', 60);
      case 'date':
        return dateStr;
      case 'time':
        return timeStr;
      case 'width':
        return String(item.width ?? 0);
      case 'height':
        return String(item.height ?? 0);
      case 'type':
        return item.type;
      default:
        return match;
    }
  });
}

function applyTransformations(
  stem: string,
  config: RenameConfig,
  compiledFindRegex: RegExp | null
): string {
  let result = stem;

  // Find & Replace
  if (config.findText) {
    if (config.useRegex) {
      if (compiledFindRegex) {
        result = result.replace(compiledFindRegex, config.replaceText);
      }
    } else {
      result = result.split(config.findText).join(config.replaceText);
    }
  }

  // Prefix / Suffix
  if (config.prefix) {
    result = `${config.prefix}${result}`;
  }
  if (config.suffix) {
    result = `${result}${config.suffix}`;
  }

  // Case transform
  if (config.caseTransform === 'lower') {
    result = result.toLowerCase();
  } else if (config.caseTransform === 'upper') {
    result = result.toUpperCase();
  }

  return result;
}

export function buildBatchRenamePlan(
  items: MediaItem[],
  renameConfig: RenameConfig,
  locationConfig: DownloadLocationConfig,
  overrides: Record<string, string> = {},
  now: Date = new Date()
): BatchRenameResult {
  const { dateStr, timeStr } = formatDateParts(now);

  let regexError: string | undefined;
  let compiledFindRegex: RegExp | null = null;
  if (renameConfig.enabled && renameConfig.useRegex && renameConfig.findText) {
    try {
      compiledFindRegex = new RegExp(renameConfig.findText, 'g');
    } catch (err) {
      regexError = err instanceof Error ? err.message : '無效的取代正規表達式';
    }
  }

  const startIndex = Number.isFinite(renameConfig.startIndex) ? renameConfig.startIndex : 1;
  const step = Number.isFinite(renameConfig.step) && renameConfig.step > 0 ? renameConfig.step : 1;
  const padLength = Math.max(1, Math.min(10, renameConfig.padLength || 3));

  // Track used relative paths (case-insensitive for cross-platform safety)
  const usedPaths = new Map<string, number>();
  const entries: RenamePreviewEntry[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const seqNumber = startIndex + i * step;
    const tokenCtx: TokenContext = {
      item,
      seqNumber,
      defaultPadLength: padLength,
      dateStr,
      timeStr,
    };

    const originalDisplay = item.ext ? `${item.originalFilename}.${item.ext}` : item.originalFilename;

    // Resolve subdir (supports path variables like {date}, {domain}, {tabTitle}, {type})
    const expandedSubdir = locationConfig.subdir
      ? expandTokens(locationConfig.subdir, tokenCtx)
      : '';
    const safeSubdir = sanitizeRelativeSubdir(expandedSubdir);

    const manualRaw = overrides[item.id]?.trim();
    let baseStem = item.originalFilename || 'media';
    let ext = resolveEffectiveOutputExt(item);
    let isManualOverride = false;

    if (manualRaw) {
      isManualOverride = true;
      // Allow manual override to specify or omit extension
      const dotIdx = manualRaw.lastIndexOf('.');
      if (dotIdx > 0 && dotIdx < manualRaw.length - 1) {
        const manualExt = manualRaw.slice(dotIdx + 1).toLowerCase();
        if (/^[a-z0-9]{1,8}$/.test(manualExt)) {
          baseStem = manualRaw.slice(0, dotIdx);
          ext = manualExt;
        } else {
          baseStem = manualRaw;
        }
      } else {
        baseStem = manualRaw;
      }
    } else if (renameConfig.enabled) {
      const rawTemplate = renameConfig.template.trim() || '{name}';
      const expanded = expandTokens(rawTemplate, tokenCtx);
      baseStem = applyTransformations(expanded, renameConfig, compiledFindRegex);
    }

    let safeFilename = sanitizeFilenameWithExt(baseStem, ext);
    let candidatePath = safeSubdir ? `${safeSubdir}/${safeFilename}` : safeFilename;
    let collisionResolved = false;

    const lowerKey = candidatePath.toLowerCase();
    if (usedPaths.has(lowerKey)) {
      collisionResolved = true;
      let counter = usedPaths.get(lowerKey) ?? 1;
      while (true) {
        const dedupStem = `${sanitizeSegment(baseStem, 112)}_${counter}`;
        safeFilename = sanitizeFilenameWithExt(dedupStem, ext);
        candidatePath = safeSubdir ? `${safeSubdir}/${safeFilename}` : safeFilename;
        if (!usedPaths.has(candidatePath.toLowerCase())) {
          usedPaths.set(lowerKey, counter + 1);
          usedPaths.set(candidatePath.toLowerCase(), 1);
          break;
        }
        counter++;
      }
    } else {
      usedPaths.set(lowerKey, 1);
    }

    entries.push({
      mediaId: item.id,
      originalDisplay,
      targetFilename: safeFilename,
      targetSubdir: safeSubdir,
      targetRelativePath: candidatePath,
      ext,
      collisionResolved,
      isManualOverride,
    });
  }

  return { entries, regexError };
}
