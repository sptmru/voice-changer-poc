import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import { clientControl, effectiveSettings, providers } from '../shared/protocol.js';
import type { ServerEvent } from '../shared/protocol.js';
import { ConversionSession } from './session.js';
import { AuraAllowance, createStt, createTts } from './providers.js';
import type { ProviderEnv, ProviderFactory } from './providers.js';

const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.wav': 'audio/wav', '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};

export function createApp(options: {
  env: ProviderEnv; cartesiaPrice: number; webRoot?: string; origin?: string; development?: boolean; factory?: ProviderFactory;
}) {
  const webRoot = resolve(options.webRoot ?? 'dist/web');
  const app = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/api/config') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify({
          available: providers.filter(name => options.env.keys[name]), cartesiaPrice: options.cartesiaPrice,
        }));
        return;
      }
      const path = resolve(webRoot, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
      if (!path.startsWith(webRoot + sep)) { res.writeHead(404).end(); return; }
      const info = await stat(path);
      if (!info.isFile()) { res.writeHead(404).end(); return; }
      res.writeHead(200, {
        'Content-Type': contentTypes[extname(path)] ?? 'application/octet-stream',
        'Content-Length': info.size,
        'Cache-Control': path.includes(sep + 'assets' + sep) ? 'public, max-age=31536000, immutable' : 'no-cache',
      });
      if (req.method === 'HEAD') res.end();
      else createReadStream(path).on('error', () => res.destroy()).pipe(res);
    } catch { res.writeHead(404).end(); }
  });

  function originAllowed(req: IncomingMessage) {
    if (!req.headers.origin) return false;
    if (options.origin && req.headers.origin === options.origin) return true;
    try {
      const origin = new URL(req.headers.origin);
      const address = app.address();
      if (typeof address !== 'object' || !address) return false;
      const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
      return isLoopback && origin.protocol === 'http:' && (
        origin.port === String(address.port) ||
        (options.development && Number(origin.port) >= 5173 && Number(origin.port) <= 5183)
      );
    } catch { return false; }
  }

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 16_384, perMessageDeflate: false });
  app.on('upgrade', (req, socket, head) => {
    if (req.url !== '/stream' || !originAllowed(req) || sockets.clients.size >= 24) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(req, socket, head, client => sockets.emit('connection', client));
  });

  sockets.on('connection', client => {
    let session: ConversionSession | undefined;
    let closeSoon: ReturnType<typeof setTimeout> | undefined;
    const allowance = new AuraAllowance();
    const factory = options.factory ?? {
      stt: (...args) => createStt(options.env, ...args),
      tts: (...args) => createTts(options.env, ...args, allowance),
    } satisfies ProviderFactory;
    const event = (value: ServerEvent) => {
      if (client.readyState !== WebSocket.OPEN) return;
      if (client.bufferedAmount > 512 * 1024) { client.terminate(); return; }
      client.send(JSON.stringify(value));
      if (value.type === 'done') {
        closeSoon = setTimeout(() => client.close(1000), 15_000);
        closeSoon.unref();
      }
    };
    const startTimer = setTimeout(() => {
      if (!session) client.close(1008, 'Start required');
    }, 8000);
    startTimer.unref();
    client.on('error', () => client.terminate());
    client.on('close', () => { clearTimeout(startTimer); clearTimeout(closeSoon); session?.close(); });
    client.on('message', (data: RawData, binary) => {
      const receivedAt = performance.now();
      const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      if (binary) { session?.media(bytes, receivedAt); return; }
      let parsed: ReturnType<typeof clientControl.safeParse>;
      try { parsed = clientControl.safeParse(JSON.parse(bytes.toString())); }
      catch { client.close(1007, 'Invalid JSON'); return; }
      if (!parsed.success) { client.close(1008, 'Invalid control message'); return; }
      const message = parsed.data;
      if (message.type === 'ping') event({ type: 'pong', clientAt: message.at, receivedAt, sentAt: performance.now() });
      else if (message.type === 'start' && !session) {
        clearTimeout(startTimer);
        session = new ConversionSession(effectiveSettings(message.settings), factory, {
          event,
          audio: value => { if (client.readyState === WebSocket.OPEN) client.send(value); },
          buffered: () => client.bufferedAmount,
        });
        session.start();
      } else if (message.type === 'cancel') {
        session?.close();
        client.close(1000, 'Cancelled');
      } else if (message.type === 'stop') session?.stop();
      else if (message.type === 'played') session?.played(message.released);
      else if (message.type === 'resume') session?.resume();
    });
  });
  const dispose = () => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    app.close();
  };
  return { app, dispose };
}
