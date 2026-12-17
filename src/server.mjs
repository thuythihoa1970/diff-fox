import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { generate, listModels } from './providers.mjs';
import { providers, providerName } from './models.mjs';

function equal(a, b) {
  const x = Buffer.from(a || ''),
    y = Buffer.from(b || '');
  return x.length === y.length && timingSafeEqual(x, y);
}
export function server({ env = process.env, pair, allowedOrigin, fetcher } = {}) {
  return createServer(async (req, res) => {
    const path = req.url;
    const port = req.socket.localPort;
    const origin = req.headers.origin;
    const host = req.headers.host;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    const json = (data, status = 200) =>
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    if (!['127.0.0.1:' + port, 'localhost:' + port].includes(host))
      return json({ error: 'Host không hợp lệ.' }, 403);
    if (path === '/api/ai') {
      const own = origin === 'http://' + host;
      const paired = !!pair && !!allowedOrigin && origin === allowedOrigin;
      if (!own && !paired) return json({ error: 'Hãy mở DiffFox từ máy cục bộ hoặc ghép nối lại.' }, 403);
      if (paired) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-DiffFox');
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      if (req.method === 'OPTIONS') return res.writeHead(204).end();
      if (
        req.method !== 'POST' ||
        !req.headers['content-type']?.startsWith('application/json') ||
        !equal(req.headers['x-difffox'], own ? 'local' : pair)
      )
        return json({ error: 'Mã ghép nối không hợp lệ hoặc đã hết hạn.' }, 403);
      const controller = new AbortController();
      res.once('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      const opts = { env, fetcher, signal: controller.signal };
      try {
        const chunks = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > 200000) return json({ error: 'Gói review quá lớn.' }, 413);
          chunks.push(chunk);
        }
        let input;
        try {
          input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return json({ error: 'JSON không hợp lệ.' }, 400);
        }
        const id = providerName(input?.provider);
        if (input.action === 'status')
          return json({ ready: !providers[id].key || !!env[providers[id].key]?.trim() });
        if (input.action === 'models') return json({ models: await listModels(id, opts) });
        if (
          input.action !== 'review' ||
          !Array.isArray(input.packet?.files) ||
          !Array.isArray(input.packet?.requirements)
        )
          return json({ error: 'Thiếu tệp hoặc yêu cầu.' }, 400);
        const text = await generate(id, input.model, input.packet, opts);
        return json({ text });
      } catch (e) {
        if (!res.destroyed)
          return json({ error: e instanceof TypeError ? 'Dữ liệu trả về không hợp lệ.' : e.message }, 400);
      }
      return;
    }
    if (req.method !== 'GET' || !['/', '/index.html', '/analyzer.js'].includes(path))
      return res.writeHead(404).end();
    try {
      const file = path === '/' ? 'index.html' : path.slice(1);
      const body = await readFile(new URL('../dist/' + file, import.meta.url));
      res.setHeader('X-Frame-Options', 'DENY');
      res
        .writeHead(200, {
          'Content-Type': path.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8',
        })
        .end(body);
    } catch {
      res.writeHead(500).end('Run npm run build');
    }
  });
}
