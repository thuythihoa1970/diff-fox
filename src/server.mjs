import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { generate, listModels } from './providers.mjs';
import { providers, providerName, modelName } from './models.mjs';
import { DEFAULT_LIMITS } from './plan.mjs';
import { sanitizeOutgoingPacket } from './run-core.mjs';
import {
  LocalGitError,
  checkLocalGitSnapshot,
  createLocalRepoRegistry,
  inspectLocalRepo,
  loadLocalGitReview,
} from './git-local.mjs';
import {
  PrivateGitHubError,
  createPrivateGitHubRegistry,
} from './github-private.mjs';
import {
  AgentError,
  createAgentController,
} from './agent.mjs';
import { sanitizeReportForOutput } from './session.mjs';
import { redactSecrets } from './shared.mjs';

const LOCAL_GIT_ENDPOINTS = new Set([
  '/api/local-git/status',
  '/api/local-git/inspect',
  '/api/local-git/load',
  '/api/local-git/check',
]);

const PRIVATE_GITHUB_ENDPOINTS = new Set([
  '/api/github-private/pair',
  '/api/github-private/status',
  '/api/github-private/load',
  '/api/github-private/check',
  '/api/github-private/switch-account',
  '/api/github-private/revoke-repo',
  '/api/github-private/revoke-account',
]);

const AGENT_ENDPOINTS = new Set([
  '/api/agent/session',
  '/api/agent/status',
  '/api/agent/context',
  '/api/agent/preview',
  '/api/agent/run',
  '/api/agent/cancel',
]);

function safeErrText(msg, fallback = 'Yêu cầu không hợp lệ.', extraSecrets = []) {
  return redactSecrets(String(msg || fallback), {
    secrets: extraSecrets,
    redactLocalPaths: true,
  });
}

function equal(a, b) {
  const x = Buffer.from(a || ''),
    y = Buffer.from(b || '');
  return x.length === y.length && timingSafeEqual(x, y);
}
export function server({
  env = process.env,
  pair,
  allowedOrigin,
  fetcher,
  repos = [],
  localGitTestHooks = null,
  githubPrivate = null,
  agent = null,
} = {}) {
  const localRepoRegistry = createLocalRepoRegistry(repos);
  const privateGitHubRegistry = createPrivateGitHubRegistry({
    env,
    ...(githubPrivate && typeof githubPrivate === 'object' ? githubPrivate : {}),
  });
  const agentController = createAgentController({
    env,
    ...(agent && typeof agent === 'object' ? agent : {}),
  });
  const srv = createServer(async (req, res) => {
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
    const guardLoopbackPost = async () => {
      const own = origin === 'http://' + host;
      const paired = !!pair && !!allowedOrigin && origin === allowedOrigin;
      if (!own && !paired) {
        json(
          {
            error: 'Hãy mở DiffFox từ máy cục bộ hoặc ghép nối lại.',
            code: 'forbidden_origin',
            deliveryStatus: 'not_sent',
            providerState: 'not_called',
            providerCalled: false,
          },
          403,
        );
        return null;
      }
      if (paired) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-DiffFox');
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204).end();
        return null;
      }
      if (
        req.method !== 'POST' ||
        !req.headers['content-type']?.startsWith('application/json') ||
        !equal(req.headers['x-difffox'], own ? 'local' : pair)
      ) {
        json(
          {
            error: 'Mã ghép nối không hợp lệ hoặc đã hết hạn.',
            code: 'invalid_pairing',
            deliveryStatus: 'not_sent',
            providerState: 'not_called',
            providerCalled: false,
          },
          403,
        );
        return null;
      }
      const controller = new AbortController();
      res.once('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 200000) {
          json(
            {
              error: 'Gói review quá lớn.',
              code: 'payload_too_large',
              deliveryStatus: 'not_sent',
              providerState: 'not_called',
              providerCalled: false,
            },
            413,
          );
          return null;
        }
        chunks.push(chunk);
      }
      try {
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        return { input, signal: controller.signal };
      } catch {
        json(
          {
            error: 'JSON không hợp lệ.',
            code: 'invalid_json',
            deliveryStatus: 'not_sent',
            providerState: 'not_called',
            providerCalled: false,
          },
          400,
        );
        return null;
      }
    };

    if (PRIVATE_GITHUB_ENDPOINTS.has(path)) {
      const own = origin === 'http://' + host;
      const paired = !!pair && !!allowedOrigin && origin === allowedOrigin;
      if (!own && !paired) {
        return json(
          { error: 'Origin not allowed for private GitHub bridge.', code: 'forbidden_origin' },
          403,
        );
      }
      if (paired) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-DiffFox-Private-Pair');
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204).end();
        return;
      }
      if (req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) {
        return json({ error: 'Invalid request method or content type.', code: 'invalid_request' }, 400);
      }
      const rawPairHeader = req.headers['x-difffox-private-pair'];
      const pairCode = typeof rawPairHeader === 'string' ? rawPairHeader.trim() : '';
      if (!pairCode) {
        return json({ error: 'Private pairing code required.', code: 'pairing_required' }, 403);
      }
      if (pairCode === 'local' || !privateGitHubRegistry.findGrant(pairCode)) {
        return json({ error: 'Invalid or expired private pairing code.', code: 'invalid_pairing' }, 403);
      }
      const controller = new AbortController();
      res.once('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 200000) {
          return json({ error: 'Request payload too large.', code: 'payload_too_large' }, 413);
        }
        chunks.push(chunk);
      }
      let input;
      try {
        input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return json({ error: 'Invalid JSON payload.', code: 'invalid_json' }, 400);
      }
      try {
        if (path === '/api/github-private/pair') {
          return json(privateGitHubRegistry.pair({ pairCode, profileId: input?.profileId || null }));
        }
        if (path === '/api/github-private/status') {
          return json(
            privateGitHubRegistry.status({
              pairCode,
              bridgeSessionId: input?.bridgeSessionId,
              expectedEpoch: input?.expectedEpoch,
            }),
          );
        }
        if (path === '/api/github-private/switch-account') {
          return json(
            privateGitHubRegistry.switchAccount({
              pairCode,
              bridgeSessionId: input?.bridgeSessionId,
              expectedEpoch: input?.expectedEpoch,
              targetProfileId: input?.targetProfileId ?? input?.profileId,
            }),
          );
        }
        if (path === '/api/github-private/revoke-repo') {
          return json(
            privateGitHubRegistry.revokeRepo({
              pairCode,
              bridgeSessionId: input?.bridgeSessionId,
              expectedEpoch: input?.expectedEpoch,
              profileId: input?.profileId,
              repo: input?.repo,
            }),
          );
        }
        if (path === '/api/github-private/revoke-account') {
          return json(
            privateGitHubRegistry.revokeAccount({
              pairCode,
              bridgeSessionId: input?.bridgeSessionId,
              expectedEpoch: input?.expectedEpoch,
              profileId: input?.profileId,
            }),
          );
        }
        if (path === '/api/github-private/load') {
          const result = await privateGitHubRegistry.loadPr({
            pairCode,
            bridgeSessionId: input?.bridgeSessionId,
            expectedEpoch: input?.expectedEpoch,
            profileId: input?.profileId,
            repo: input?.repo,
            prNumber: input?.prNumber,
            signal: controller.signal,
          });
          agentController.recordPrivatePayload(result);
          return json(result);
        }
        if (path === '/api/github-private/check') {
          const result = await privateGitHubRegistry.checkPr({
            pairCode,
            bridgeSessionId: input?.bridgeSessionId,
            expectedEpoch: input?.expectedEpoch,
            profileId: input?.profileId,
            repo: input?.repo,
            prNumber: input?.prNumber,
            expectedHeadSha: input?.expectedHeadSha || '',
            expectedBaseSha: input?.expectedBaseSha || '',
            probedSources: input?.probedSources || {},
            trigger: input?.trigger || 'action',
            signal: controller.signal,
          });
          return json(result, result.ok === false ? 403 : 200);
        }
      } catch (err) {
        if (res.destroyed || res.writableEnded) return;
        const secrets = privateGitHubRegistry.getRedactionSecrets();
        if (err instanceof PrivateGitHubError) {
          const payload = {
            error: safeErrText(err.message, err.code, secrets),
            code: err.code,
          };
          const inferredScope =
            err.details?.scope ||
            (err.code === 'repo_revoked' ? 'repo' : err.code === 'token_expired' ? 'account' : null);
          if (inferredScope) payload.scope = inferredScope;
          if (err.details?.accountHash) payload.accountHash = err.details.accountHash;
          if (err.details?.repoHash) payload.repoHash = err.details.repoHash;
          if (Number.isInteger(err.details?.sessionEpoch)) payload.sessionEpoch = err.details.sessionEpoch;
          if (err.details?.resetAt) payload.resetAt = err.details.resetAt;
          if (err.details?.oldHeadSha) payload.oldHeadSha = err.details.oldHeadSha;
          if (err.details?.newHeadSha) payload.newHeadSha = err.details.newHeadSha;
          return json(payload, err.status || 400);
        }
        return json(
          {
            error: safeErrText(err?.message, 'Private GitHub bridge error.', secrets),
            code: 'github_private_error',
          },
          500,
        );
      }
      return;
    }

    if (AGENT_ENDPOINTS.has(path)) {
      const guarded = await guardLoopbackPost();
      if (!guarded) return;
      const { input } = guarded;
      try {
        if (path === '/api/agent/session') {
          return json(agentController.createSession());
        }
        if (path === '/api/agent/status') {
          const result = await agentController.status({
            agentSessionId: input?.agentSessionId || null,
            checkBinary: Boolean(input?.checkBinary),
          });
          return json(result);
        }
        if (path === '/api/agent/context') {
          return json(agentController.updateContext(input));
        }
        if (path === '/api/agent/preview') {
          return json(agentController.preview(input));
        }
        if (path === '/api/agent/run') {
          const result = await agentController.run(input);
          return json(result, result.ok ? 200 : result.cancelled ? 409 : 400);
        }
        if (path === '/api/agent/cancel') {
          return json(agentController.cancel(input));
        }
      } catch (err) {
        if (res.destroyed || res.writableEnded) return;
        if (err instanceof AgentError) {
          return json(
            {
              ok: false,
              error: safeErrText(err.message, err.code),
              code: err.code,
              ...(err.details ? { details: err.details } : {}),
            },
            err.status || 400,
          );
        }
        return json(
          {
            ok: false,
            error: safeErrText(err?.message, 'Agent bridge error.'),
            code: 'agent_runtime_error',
          },
          500,
        );
      }
      return;
    }

    if (LOCAL_GIT_ENDPOINTS.has(path)) {
      const guarded = await guardLoopbackPost();
      if (!guarded) return;
      const { input, signal } = guarded;
      try {
        if (path === '/api/local-git/status') {
          return json({
            ok: true,
            connected: true,
            readOnly: true,
            externalNetwork: false,
            repos: localRepoRegistry.listPublic(),
          });
        }
        const entry = localRepoRegistry.get(input?.repoId);
        if (path === '/api/local-git/inspect') {
          const info = await inspectLocalRepo(entry, {
            dir: input?.dir || '',
            signal,
            testHooks: localGitTestHooks,
          });
          return json(info);
        }
        if (path === '/api/local-git/load') {
          const rawModel = await loadLocalGitReview(entry, {
            scopeMode: input?.scopeMode || 'commits',
            baseRef: input?.baseRef || 'main',
            headRef: input?.headRef || 'HEAD',
            direct: Boolean(input?.direct),
            dir: input?.dir || '',
            includeUntracked: Boolean(input?.includeUntracked),
            task: typeof input?.task === 'string' ? input.task : '',
            signal,
            testHooks: localGitTestHooks,
          });
          const cleanModel = sanitizeReportForOutput(rawModel);
          return json({ model: cleanModel });
        }
        if (path === '/api/local-git/check') {
          const result = await checkLocalGitSnapshot(entry, {
            scopeMode: input?.scopeMode || 'commits',
            baseRef: input?.baseRef || 'main',
            headRef: input?.headRef || 'HEAD',
            direct: Boolean(input?.direct),
            dir: input?.dir || '',
            includeUntracked: Boolean(input?.includeUntracked),
            expectedFingerprint: input?.expectedFingerprint || '',
            expectedParts: input?.expectedParts || {},
            signal,
            testHooks: localGitTestHooks,
          });
          return json(result);
        }
      } catch (err) {
        if (res.destroyed || res.writableEnded) return;
        if (err instanceof LocalGitError) {
          const payload = {
            error: safeErrText(err.message, err.code),
            code: err.code,
          };
          if (err.details && typeof err.details === 'object') {
            if (Array.isArray(err.details.changedParts)) payload.changedParts = err.details.changedParts;
            if (err.details.buckets) payload.buckets = err.details.buckets;
            if (err.details.scopeMode) payload.scopeMode = err.details.scopeMode;
          }
          return json(payload, err.status || 400);
        }
        return json(
          {
            error: safeErrText(err?.message, 'Local Git read error.'),
            code: 'git_error',
          },
          400,
        );
      }
      return;
    }

    if (path === '/api/ai') {
      const guarded = await guardLoopbackPost();
      if (!guarded) return;
      const { input, signal } = guarded;
      const opts = { env, fetcher, signal };
      try {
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
  srv.githubPrivateRegistry = privateGitHubRegistry;
  srv.agentController = agentController;
  return srv;
}
