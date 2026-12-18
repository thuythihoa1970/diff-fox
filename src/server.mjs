import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { generate, listModels } from './providers.mjs';
import { providers, providerName, modelName } from './models.mjs';
import { DEFAULT_LIMITS } from './plan.mjs';
import { sanitizeOutgoingPacket } from './run-core.mjs';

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
      return json(
        {
          error: 'Host không hợp lệ.',
          code: 'invalid_host',
          deliveryStatus: 'not_sent',
          providerState: 'not_called',
          providerCalled: false,
        },
        403,
      );
    if (path === '/api/ai') {
      const own = origin === 'http://' + host;
      const paired = !!pair && !!allowedOrigin && origin === allowedOrigin;
      if (!own && !paired)
        return json(
          {
            error: 'Hãy mở DiffFox từ máy cục bộ hoặc ghép nối lại.',
            code: 'forbidden_origin',
            deliveryStatus: 'not_sent',
            providerState: 'not_called',
            providerCalled: false,
          },
          403,
        );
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
        return json(
          {
            error: 'Mã ghép nối không hợp lệ hoặc đã hết hạn.',
            code: 'invalid_pairing',
            deliveryStatus: 'not_sent',
            providerState: 'not_called',
            providerCalled: false,
          },
          403,
        );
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
          if (bytes > 200000)
            return json(
              {
                error: 'Gói review quá lớn.',
                code: 'payload_too_large',
                deliveryStatus: 'not_sent',
                providerState: 'not_called',
                providerCalled: false,
              },
              413,
            );
          chunks.push(chunk);
        }
        let input;
        try {
          input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return json(
            {
              error: 'JSON không hợp lệ.',
              code: 'invalid_json',
              deliveryStatus: 'not_sent',
              providerState: 'not_called',
              providerCalled: false,
            },
            400,
          );
        }
        const id = providerName(input?.provider);
        if (input.action === 'status')
          return json({ ready: !providers[id].key || !!env[providers[id].key]?.trim() });
        if (input.action === 'models') return json({ models: await listModels(id, opts) });
        const isV05 =
          Object.hasOwn(input, 'packetVersion') ||
          Object.hasOwn(input, 'limits') ||
          (input.packet != null && typeof input.packet === 'object' && Object.hasOwn(input.packet, 'context'));
        if (input.action !== 'review') {
          return json(
            isV05
              ? {
                  error: 'Thiếu tệp hoặc yêu cầu.',
                  code: 'invalid_action',
                  deliveryStatus: 'not_sent',
                  providerState: 'not_called',
                  providerCalled: false,
                }
              : { error: 'Thiếu tệp hoặc yêu cầu.' },
            400,
          );
        }
        if (isV05) {
          if (Object.hasOwn(input, 'packetVersion') && input.packetVersion !== 'context-v1') {
            return json(
              {
                error: 'Phiên bản gói review không được hỗ trợ.',
                code: 'unsupported_packet_version',
                deliveryStatus: 'not_sent',
                providerState: 'not_called',
                providerCalled: false,
              },
              400,
            );
          }
          if (Object.hasOwn(input, 'limits')) {
            const rawLim = input.limits;
            const validObj = rawLim !== null && typeof rawLim === 'object' && !Array.isArray(rawLim);
            const validFields =
              validObj &&
              ['maxPacketChars', 'maxPayloadBytes', 'maxRequests'].every(
                (k) => rawLim[k] === undefined || (Number.isSafeInteger(rawLim[k]) && rawLim[k] > 0),
              );
            if (!validFields) {
              return json(
                {
                  error: 'Giới hạn gói review không hợp lệ.',
                  code: 'invalid_limits',
                  deliveryStatus: 'not_sent',
                  providerState: 'not_called',
                  providerCalled: false,
                },
                400,
              );
            }
          }
          const effectiveLimits = {
            maxPacketChars: input.limits?.maxPacketChars ?? DEFAULT_LIMITS.maxPacketChars,
            maxPayloadBytes: input.limits?.maxPayloadBytes ?? DEFAULT_LIMITS.maxPayloadBytes,
            maxRequests: input.limits?.maxRequests ?? DEFAULT_LIMITS.maxRequests,
          };
          let validModel;
          try {
            validModel = modelName(id, input.model);
          } catch (err) {
            return json(
              {
                error: err.message,
                code: 'invalid_model',
                deliveryStatus: 'not_sent',
                providerState: 'not_called',
                providerCalled: false,
              },
              400,
            );
          }
          let cleanPacket;
          try {
            cleanPacket = sanitizeOutgoingPacket(input.packet, effectiveLimits);
          } catch (err) {
            return json(
              {
                error: err.message,
                code: err?.code || 'invalid_packet',
                deliveryStatus: 'not_sent',
                providerState: 'not_called',
                providerCalled: false,
              },
              400,
            );
          }
          try {
            const text = await generate(id, validModel, cleanPacket, {
              ...opts,
              maxPacketChars: effectiveLimits.maxPacketChars,
              maxPayloadBytes: effectiveLimits.maxPayloadBytes,
            });
            return json({ text, providerState: 'called', providerCalled: true });
          } catch (e) {
            if (!res.destroyed) {
              const deliveryStatus = e?.deliveryStatus || 'sent_no_valid_result';
              const providerState =
                deliveryStatus === 'not_sent' || deliveryStatus === 'cancelled_before_send'
                  ? 'not_called'
                  : deliveryStatus === 'transport_unknown' || deliveryStatus === 'aborted_in_flight'
                    ? 'unknown'
                    : 'called';
              const providerCalled =
                providerState === 'called' ? true : providerState === 'not_called' ? false : null;
              return json(
                {
                  error: e instanceof TypeError ? 'Dữ liệu trả về không hợp lệ.' : e.message,
                  code: e?.code || 'provider_error',
                  deliveryStatus,
                  providerState,
                  providerCalled,
                },
                400,
              );
            }
            return;
          }
        }
        if (!Array.isArray(input.packet?.files) || !Array.isArray(input.packet?.requirements))
          return json({ error: 'Thiếu tệp hoặc yêu cầu.' }, 400);
        const text = await generate(id, input.model, input.packet, opts);
        return json({ text });
      } catch (e) {
        if (!res.destroyed) {
          const deliveryStatus = e?.deliveryStatus || 'not_sent';
          const providerState =
            deliveryStatus === 'not_sent' || deliveryStatus === 'cancelled_before_send'
              ? 'not_called'
              : deliveryStatus === 'transport_unknown' || deliveryStatus === 'aborted_in_flight'
                ? 'unknown'
                : 'called';
          const providerCalled =
            providerState === 'called' ? true : providerState === 'not_called' ? false : null;
          return json(
            {
              error: e instanceof TypeError ? 'Dữ liệu trả về không hợp lệ.' : e.message,
              code: e?.code || 'invalid_request',
              deliveryStatus,
              providerState,
              providerCalled,
            },
            400,
          );
        }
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
