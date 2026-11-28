/**
 * The app's rolling log, in the server's line format (docs/API.md, GET /logs) so both merge by
 * time: `<UTC ISO ms> <LEVEL> app [<area>] <message>`. Secrets are redacted on the way in.
 */

export type Level = 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR';

export const MAX_LINES = 3000;
const SEPARATOR = '#'.repeat(40);
const TS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /;
const CDN_HOST = /(?:^|\.)(?:cdninstagram\.com|fbcdn\.net|googlevideo\.com|ytimg\.com|ggpht\.com|tiktokcdn(?:-[a-z]+)?\.com|tiktokv\.[a-z]+|ibyteimg\.com|byteoversea\.com|akamaized\.net)$/i;
const DROP_PARAM = /^(?:igsh|igshid|si|fbclid|utm_\w+|ref|ref_src|_r|_t|is_from_webapp|sender_device|token|access_token)$/i;

function cleanUrl(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const base = url.slice(0, q);
  const host = base.replace(/^[a-z]+:\/\//i, '').split(/[/:]/)[0];
  if (CDN_HOST.test(host)) return `${base}?[signed]`;
  const [query, hash] = url.slice(q + 1).split('#', 2);
  const kept = query.split('&').filter((kv) => kv && !DROP_PARAM.test(decodeURIComponentSafe(kv.split('=')[0])));
  return base + (kept.length ? `?${kept.join('&')}` : '') + (hash !== undefined ? `#${hash}` : '');
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function redact(text: string): string {
  return text
    .replace(/(savesama:\/\/pair\?[^\s]*?\btoken=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\b(Bearer\s+)[^\s"',}]+/gi, '$1[redacted]')
    .replace(/(["']?\b(?:token|authorization|lsd|csrftoken)\b["']?\s*[:=]\s*["']?)[^\s"'&,;}\]]+/gi, '$1[redacted]')
    .replace(/https?:\/\/[^\s"'<>\\]+/g, cleanUrl);
}

function describe(extra: unknown): string {
  if (extra === undefined) return '';
  if (extra instanceof Error) {
    const code = (extra as { code?: unknown }).code;
    const head = `${extra.name}${code ? ` (${String(code)})` : ''}: ${extra.message}`;
    const stack = extra.stack?.split('\n').slice(1, 6).join('\n') ?? '';
    return stack ? `${head}\n${stack}` : head;
  }
  if (typeof extra === 'string') return extra;
  try {
    return JSON.stringify(extra);
  } catch {
    return String(extra);
  }
}

let lines: string[] = [];
let last = '';
let repeats = 0;
const listeners = new Set<(level: Level) => void>();

function push(line: string) {
  lines.push(line);
  if (lines.length > MAX_LINES) lines = lines.slice(lines.length - MAX_LINES);
}

export function log(level: Level, area: string, message: string, extra?: unknown): void {
  const detail = describe(extra);
  const body = redact(detail ? `${message}: ${detail}` : message);
  const key = `${level} ${area} ${body}`;
  const now = new Date().toISOString();
  // The app polls every second; an offline server must not flood the log with one line per poll.
  if (key === last) {
    repeats += 1;
    return;
  }
  if (repeats) push(`${now} INFO app [log] previous line repeated ${repeats} more time(s)`);
  last = key;
  repeats = 0;
  push(`${now} ${level} app [${area}] ${body}`);
  listeners.forEach((fn) => fn(level));
}

export const logger = {
  debug: (area: string, message: string, extra?: unknown) => log('DEBUG', area, message, extra),
  info: (area: string, message: string, extra?: unknown) => log('INFO', area, message, extra),
  warn: (area: string, message: string, extra?: unknown) => log('WARNING', area, message, extra),
  error: (area: string, message: string, extra?: unknown) => log('ERROR', area, message, extra),
};

export function logLines(): string[] {
  return lines.slice();
}

/** Puts lines saved by an earlier run in front of this run's. */
export function restoreLines(saved: string[]): void {
  lines = [...saved, ...lines].slice(-MAX_LINES);
}

export function onLog(fn: (level: Level) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Groups lines into entries: a timestamped line plus its continuation lines (stack traces). */
function entries(text: string[]): string[][] {
  const out: string[][] = [];
  for (const line of text) {
    if (TS.test(line) || !out.length) out.push([line]);
    else out[out.length - 1].push(line);
  }
  return out;
}

/**
 * One shareable file: the app's header, the server bundle's header (or why it's missing),
 * then both logs interleaved by timestamp.
 */
export function mergeLogs(appHeader: string[], serverBundle: string | null, serverNote: string | null, appLines: string[]): string {
  let serverHeader: string[] = [];
  let serverLines: string[] = [];
  if (serverBundle) {
    const all = serverBundle.split('\n');
    const sep = all.indexOf(SEPARATOR);
    serverHeader = sep >= 0 ? all.slice(0, sep) : [];
    serverLines = (sep >= 0 ? all.slice(sep + 1) : all).filter((l, i, a) => l || i < a.length - 1);
  }
  const tagged = [...entries(serverLines), ...entries(appLines)].map((e, i) => ({ e, i, t: TS.test(e[0]) ? e[0].slice(0, 24) : '' }));
  tagged.sort((a, b) => (a.t && b.t && a.t !== b.t ? (a.t < b.t ? -1 : 1) : a.i - b.i));
  const head = [
    '# SaveSama logs (app + server)',
    ...appHeader,
    ...(serverHeader.length ? serverHeader : [`# server logs: ${serverNote ?? 'missing'}`]),
    SEPARATOR,
  ];
  return redact([...head, ...tagged.flatMap((x) => x.e)].join('\n')) + '\n';
}
