import { createClient } from '../api';
import { log, logger, logLines, mergeLogs, redact } from '../log';

describe('redact', () => {
  it('drops secrets, signed CDN queries and tracking params but keeps the post link', () => {
    const out = redact(
      'savesama://pair?host=10.0.0.2&port=8765&token=SECRET1 Bearer SECRET2 "token":"SECRET3" ' +
        'https://scontent.cdninstagram.com/v/a.jpg?oh=1&oe=2 https://www.instagram.com/reel/AbC/?igsh=xyz&img_index=2',
    );
    expect(out).not.toMatch(/SECRET|oh=1|igsh/);
    expect(out).toContain('https://scontent.cdninstagram.com/v/a.jpg?[signed]');
    expect(out).toContain('https://www.instagram.com/reel/AbC/?img_index=2');
    expect(out).toContain('host=10.0.0.2');
  });
});

describe('log', () => {
  it('collapses repeats so an offline server does not flood the log', () => {
    const before = logLines().length;
    for (let i = 0; i < 5; i++) logger.warn('api', 'GET /jobs -> offline');
    log('INFO', 'app', 'back online');
    const added = logLines().slice(before);
    expect(added).toHaveLength(3);
    expect(added[1]).toMatch(/previous line repeated 4 more time\(s\)$/);
    expect(added[2]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z INFO app \[app\] back online$/);
  });

  it('logs failed requests with the link but never the token', async () => {
    const fetchImpl = jest.fn(async () => new Response(JSON.stringify({ error: { code: 'not_found', message: 'gone' } }), { status: 404 }));
    const client = createClient({ host: '10.0.0.2', port: 8765, token: 'PAIRTOKEN' }, fetchImpl as unknown as typeof fetch);
    await expect(client.resolve('https://www.instagram.com/share/reel/BAx/')).rejects.toThrow();
    const line = logLines().at(-1)!;
    expect(line).toContain('POST /resolve https://www.instagram.com/share/reel/BAx/ -> 404 not_found');
    expect(line).not.toContain('PAIRTOKEN');
  });
});

describe('mergeLogs', () => {
  it('interleaves server and app entries by time, keeping tracebacks attached', () => {
    const server = [
      '# SaveSama server logs',
      'yt-dlp: 2026.11.23',
      '#'.repeat(40),
      '2026-11-28T10:00:01.000Z INFO savesama.resolve [r1] resolve x',
      '2026-11-28T10:00:03.000Z ERROR savesama.jobs [j1] boom',
      'Traceback (most recent call last):',
      '  File "x.py", line 1',
      '',
    ].join('\n');
    const app = ['2026-11-28T10:00:00.500Z INFO app [intake] 1 link(s)', '2026-11-28T10:00:02.000Z WARNING app [api] POST /resolve -> 404'];
    const out = mergeLogs(['app: SaveSama 1.0.0'], server, null, app).split('\n');
    const body = out.slice(out.indexOf('#'.repeat(40)) + 1);
    expect(out.slice(0, 4)).toEqual(['# SaveSama logs (app + server)', 'app: SaveSama 1.0.0', '# SaveSama server logs', 'yt-dlp: 2026.11.23']);
    expect(body).toEqual([
      app[0],
      '2026-11-28T10:00:01.000Z INFO savesama.resolve [r1] resolve x',
      app[1],
      '2026-11-28T10:00:03.000Z ERROR savesama.jobs [j1] boom',
      'Traceback (most recent call last):',
      '  File "x.py", line 1',
      '',
    ]);
  });

  it('says why the server part is missing', () => {
    expect(mergeLogs([], null, "couldn't fetch (offline)", [])).toContain("# server logs: couldn't fetch (offline)");
  });
});
