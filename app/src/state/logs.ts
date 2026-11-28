import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Application from 'expo-application';
import Constants from 'expo-constants';
import { Platform } from 'react-native';

import { ApiError } from '@/lib/api';
import { logger, logLines, mergeLogs, onLog, restoreLines } from '@/lib/log';

import { exportText } from './exportText';
import { clientFor } from './servers';
import { activeServer, serversStore } from './stores';

const KEY = 'savesama.log';
let timer: ReturnType<typeof setTimeout> | null = null;

function save() {
  timer = null;
  AsyncStorage.setItem(KEY, JSON.stringify(logLines())).catch(() => undefined);
}

/** Restores the previous runs' lines, persists new ones and records crashes. Call once at start. */
export async function initLogs(): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (raw) restoreLines(JSON.parse(raw) as string[]);
  } catch {
    // a corrupt log is not worth failing the start for
  }
  onLog((level) => {
    if (level === 'ERROR') return save(); // a crash may follow; don't wait
    if (!timer) timer = setTimeout(save, 2000);
  });
  const g = globalThis as { ErrorUtils?: { getGlobalHandler(): (e: unknown, fatal?: boolean) => void; setGlobalHandler(h: (e: unknown, fatal?: boolean) => void): void } };
  const prev = g.ErrorUtils?.getGlobalHandler();
  g.ErrorUtils?.setGlobalHandler((e, fatal) => {
    logger.error('crash', fatal ? 'fatal JS error' : 'JS error', e);
    prev?.(e, fatal);
  });
  logger.info('app', `start ${appVersion()} on ${Platform.OS} ${String(Platform.Version)}`);
}

function appVersion(): string {
  const version = Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? '?';
  const build = Application.nativeBuildVersion ?? String(Constants.expoConfig?.android?.versionCode ?? '?');
  return `${version} (${build})`;
}

/** Builds app + server logs into one file and opens the share sheet. */
export async function shareLogs(): Promise<void> {
  const server = activeServer();
  const info = server ? serversStore.get().info[server.id] : undefined;
  let bundle: string | null = null;
  let note: string | null = null;
  const client = clientFor(server);
  if (!client) note = 'no server paired';
  else {
    try {
      bundle = await client.logs();
    } catch (e) {
      note = e instanceof ApiError ? `couldn't fetch (${e.code}${e.message ? `: ${e.message}` : ''})` : `couldn't fetch (${String(e)})`;
      logger.warn('logs', 'server logs unavailable', e);
    }
  }
  const header = [
    `generated: ${new Date().toISOString()}`,
    `app: SaveSama ${appVersion()} on ${Platform.OS} ${String(Platform.Version)}`,
    server ? `paired server: ${server.name} at ${server.host}:${server.port}${info ? ` (server ${info.version}, yt-dlp ${info.extractor_version})` : ''}` : 'paired server: none',
  ];
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  await exportText(`savesama-logs-${stamp}.txt`, mergeLogs(header, bundle, note, logLines()));
}
