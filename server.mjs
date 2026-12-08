import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { config as loadEnv } from 'dotenv';
import { serveApi, serveApiError } from './backend/api.mjs';
import { createLongbridgeLookup } from './backend/quotes.mjs';

loadEnv({ path: fileURLToPath(new URL('./.env', import.meta.url)), quiet: true });

const argument = process.argv[2];
const apiOnly = argument === '--api';
const frontendOnly = argument === '--frontend';
const defaultPort = apiOnly ? 3001 : frontendOnly ? 5173 : 3000;
const port = Number(process.env.PORT ?? defaultPort);
const host = process.env.HOST || '0.0.0.0';
const defaultOrigins = apiOnly ? 'http://127.0.0.1:5173,http://localhost:5173' : '';
const allowedOrigins = new Set(
  (process.env.CORS_ORIGINS ?? defaultOrigins).split(',').map(origin => origin.trim()).filter(Boolean),
);
const apiOrigin = frontendOnly ? new URL(process.env.API_ORIGIN || 'http://127.0.0.1:3001').origin : '';
const intelOrigin = new URL(process.env.INTEL_ORIGIN || 'http://127.0.0.1:8000').origin;

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/site-header.css', ['site-header.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
]);

async function serveIntel(request, response, url) {
  const method = request.method;
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const headers = new Headers();
  for (const key of ['accept', 'content-type', 'origin', 'access-control-request-method', 'access-control-request-headers']) {
    if (request.headers[key]) headers.set(key, request.headers[key]);
  }
  let upstream;
  try {
    upstream = await fetch(intelOrigin + url.pathname + url.search, {
      method, headers, redirect: 'manual', signal: AbortSignal.timeout(180000),
      ...(hasBody && { body: Readable.toWeb(request), duplex: 'half' }),
    });
  } catch {
    response.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ detail: 'A 股情报服务暂不可用。请启动 FastAPI 服务。' }));
    return;
  }
  const resultHeaders = {};
  for (const [key, value] of upstream.headers) {
    if (['content-type', 'cache-control', 'vary'].includes(key) || key.startsWith('access-control-')) {
      resultHeaders[key] = value;
    }
  }
  response.writeHead(upstream.status, resultHeaders);
  if (!upstream.body) {
    response.end();
    return;
  }
  await pipeline(Readable.fromWeb(upstream.body), response);
}

export function createApp(options = {}) {
  const appAllowedOrigins = options.allowedOrigins
    ? new Set(options.allowedOrigins)
    : allowedOrigins;
  const lookupQuote = options.lookupQuote ?? createLongbridgeLookup();

  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const { pathname } = url;
      if (!apiOnly && (pathname === '/intel' || pathname.startsWith('/intel/')
        || pathname === '/api/intel' || pathname === '/api/intel/fetch')) {
        return await serveIntel(request, response, url);
      }
      const apiRequest = pathname === '/api' || pathname.startsWith('/api/');

      if (!frontendOnly && apiRequest) {
        return await serveApi(request, response, pathname, appAllowedOrigins, lookupQuote);
      }

      if (!apiOnly && (request.method === 'GET' || request.method === 'HEAD')) {
        if (pathname === '/config.js') {
          response.writeHead(200, {
            'Content-Type': 'text/javascript; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          return response.end(`export const apiOrigin = ${JSON.stringify(apiOrigin)};\n`);
        }
        const asset = assets.get(pathname);
        if (asset) {
          const [filename, type] = asset;
          const content = await readFile(new URL(`./frontend/${filename}`, import.meta.url));
          response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
          return response.end(content);
        }
      }

      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return response.end('页面不存在。');
    } catch (error) {
      console.error(error);
      if (response.headersSent) {
        response.destroy();
        return;
      }
      return serveApiError(response);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createApp();
  server.listen(port, host, () => {
    const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    console.log(`Stock Lookup · http://${displayHost}:${server.address().port}`);
  });
}
