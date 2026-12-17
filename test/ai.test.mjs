import { attest } from '../fixtures/review.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import {
  packets,
  parseReview,
  combine,
  importReview,
  aiFindings,
  replaceAI,
  instructions,
} from '../src/ai.mjs';
import { generate, listModels } from '../src/providers.mjs';
import { server } from '../src/server.mjs';
import { preferences, providerName, modelName } from '../src/models.mjs';
import { assess } from '../src/advice.mjs';
import { markdown } from '../src/review.mjs';

const report = JSON.parse(readFileSync(new URL('../web/sample.json', import.meta.url), 'utf8'));
const task = report.metadata.task;
const plan = packets(report, task);
const finding = {
  path: 'pricing.ts',
  side: 'current',
  line: 6,
  quote: 'return net + tax;',
  requirement: 3,
  severity: 'high',
  title: 'Mất bước làm tròn',
  why: 'Số tiền có hơn hai chữ số thập phân.',
  fix: 'Giữ roundMoney.',
  test: 'Kiểm tra 19.99 trả 21.59.',
};
const reply = (findings = [finding]) =>
  JSON.stringify({ summary: 'Thêm coupon', impact: 'Có thể ảnh hưởng renewPlan', findings, approve: true });
const result = combine([parseReview(reply(), plan[0])], 'openai', 'custom-model', plan, task, true);
const env = { OPENAI_API_KEY: 'token-a', ANTHROPIC_API_KEY: 'token-b', GEMINI_API_KEY: 'token-c' };
test('provider preferences retain four independent model IDs and ignore invalid settings', () => {
  const saved = {
    provider: 'gemini',
    models: {
      openai: 'ft:gpt-4.1:team:custom',
      anthropic: 'sonnet-custom',
      gemini: 'gemini-abc',
      ollama: 'user/custom:7b',
    },
  };
  assert.deepEqual(preferences(saved), saved);
  assert.equal(preferences(null).provider, 'ollama');
  assert.equal(preferences({ provider: '__proto__' }).provider, 'ollama');
  assert.equal(providerName('claude'), 'anthropic');
  assert.throws(() => modelName('openai', 'sk-example'));
  assert.throws(() => modelName('gemini', 'abc/?'));
  assert.throws(() => providerName('constructor'));
});
test('selected source, two revisions, task and caller labels only', () => {
  const subset = packets({ ...report, notes: ['private note'] }, task, ['pricing.ts']);
  assert.equal(subset.length, 1);
  assert.equal(subset[0].requirements.length, 3);
  assert.deepEqual(
    subset[0].files.map((f) => f.path),
    ['pricing.ts'],
  );
  assert.ok(subset[0].files[0].old.some(([n, v]) => v.includes('roundMoney')));
  assert.ok(subset[0].callers.some((c) => c.route.includes('renewPlan')));
  assert.doesNotMatch(JSON.stringify(subset), /private note|checkout\.ts|coupon\.ts/);
  assert.throws(() => packets(report, task, []), /tệp/);
  assert.throws(() => packets(report, ''), /task/);
});
test('large changes cover all lines exactly once, without applying a partial result', () => {
  const text = Array.from({ length: 4000 }, (_, i) => 'function fn' + i + '() {}').join('\n');
  const parts = packets(
    { ...report, files: [{ path: 'file.js', old: text, current: text + '\nconst a=1' }] },
    task,
  );
  assert.ok(parts.length > 5);
  for (const side of ['old', 'current']) {
    const nums = parts.flatMap((p) => p.files[0][side].map(([n]) => n));
    assert.deepEqual(
      nums,
      Array.from({ length: side === 'old' ? 4000 : 4001 }, (_, i) => i + 1),
    );
  }
  assert.throws(() => combine([], 'openai', 'm', parts, task), /đủ/);
  assert.throws(
    () => packets({ ...report, files: [{ path: 'long.js', current: 'x'.repeat(26000) }] }, task),
    /quá dài/,
  );
});
test('reject ungrounded claims and verify imports again', () => {
  const errors = [
    null,
    { line: 7 },
    { side: 'old' },
    { path: 'not-in-pr.ts' },
    { quote: 'invented' },
    { severity: 'override' },
    { requirement: 4 },
  ];
  const raw = reply([finding, ...errors.map((x) => x && { ...finding, ...x })]);
  const checked = parseReview('```json\n' + raw + '\n```', plan[0]);
  assert.deepEqual(checked.issues, [finding]);
  assert.equal(checked.rejected, 7);
  assert.throws(() => parseReview('no JSON', plan[0]), /JSON/);
  assert.throws(() => parseReview('{}', plan[0]), /summary/);
  assert.deepEqual(importReview(result, report, task), result);
  assert.throws(() => importReview(result, report, 'other task'), /task/);
  const bad = importReview({ ...result, issues: [{ ...finding, quote: 'invented' }] }, report, task);
  assert.equal(bad.issues.length, 0);
  assert.equal(aiFindings(report, bad)[0].kind, 'check');
  assert.equal(aiFindings(report, result)[0].node, 'pricing.ts::calculateTotal');
});
test('AI cannot approve, clear a human blocker or carry over a prior dismissal', () => {
  const rows = [{ kind: 'task', key: 't', ids: [], text: 'Task' }];
  const review = {
    findings: {},
    results: { t: { status: 'pass' } },
    confirm: true,
    notes: [],
    viewed: report.files.map((f) => f.path),
    ai: result,
  };
  const state = () => assess(report, rows, review, []);
  assert.equal(state().status, 'review');
  const id = state().items[0].id;
  review.findings[id] = { status: 'pass', note: 'Verified' };
  assert.equal(state().status, 'review');
  attest(report, rows, review);
  assert.equal(state().status, 'ready');
  replaceAI(review, result, report);
  assert.equal(state().items[0].tier, 'check');
  review.findings[id] = { status: 'fail', note: 'Confirmed' };
  const clean = combine([parseReview(reply([]), plan[0])], 'ollama', 'second:7b', plan, task);
  replaceAI(review, clean, report);
  assert.equal(state().status, 'changes');
  assert.ok(state().items[0].prior);
  const md = markdown(report, rows, review, 'approve', '', []);
  assert.match(md, /Bình luận/);
  assert.match(md, /second:7b/);
  assert.match(md, /return net \+ tax/);
  replaceAI(review, null, report);
  assert.equal(state().status, 'changes');
  review.findings[id] = { status: 'pass', note: 'Resolved' };
  assert.equal(state().status, 'review');
  assert.equal(state().items.length, 0);
});
const adapters = [
  [
    'openai',
    '/v1/responses',
    'Authorization',
    'Bearer token-a',
    { output: [{ content: [{ type: 'output_text', text: reply() }] }] },
    { data: [{ id: 'embedding-skip' }, { id: 'mine' }] },
  ],
  [
    'anthropic',
    '/v1/messages',
    'x-api-key',
    'token-b',
    { content: [{ type: 'text', text: reply() }] },
    { data: [{ id: 'mine' }] },
  ],
  [
    'gemini',
    '/v1beta/models/mine:generateContent',
    'x-goog-api-key',
    'token-c',
    { candidates: [{ content: { parts: [{ text: reply() }] } }] },
    {
      models: [
        { name: 'models/mine', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/skip', supportedGenerationMethods: ['embedContent'] },
      ],
    },
  ],
  [
    'ollama',
    '/api/chat',
    'Authorization',
    undefined,
    { message: { content: reply() } },
    { models: [{ name: 'mine' }] },
  ],
];
for (const [id, endpoint, key, expected, data, list] of adapters) {
  test(id + ' uses the chosen model, correct transport and discovery endpoint', async () => {
    const requests = [];
    const fetcher = async (url, opts) => {
      requests.push({ url, opts });
      return Response.json(opts.method === 'GET' ? list : data);
    };
    assert.deepEqual(await listModels(id, { env, fetcher }), ['mine']);
    const raw = await generate(id, 'mine', plan[0], { env, fetcher });
    assert.deepEqual(parseReview(raw, plan[0]).issues, [finding]);
    const [first, last] = requests;
    assert.ok(first.url.includes(id === 'ollama' ? '/api/tags' : '/models'));
    assert.ok(last.url.endsWith(endpoint));
    assert.equal(last.opts.headers[key], expected);
    assert.equal(last.opts.redirect, 'error');
    assert.ok(last.opts.body.includes('pricing.ts'));
    assert.ok(last.opts.body.includes(instructions.slice(0, 30)));
    assert.doesNotMatch(last.opts.body, /token-[abc]/);
    if (id !== 'gemini') assert.equal(JSON.parse(last.opts.body).model, 'mine');
    if (id === 'openai') assert.equal(JSON.parse(last.opts.body).store, false);
  });
}
test('model discovery follows page tokens and deduplicates', async () => {
  let calls = 0;
  const fetcher = async (url) => {
    calls++;
    return Response.json(
      url.includes('pageToken=next')
        ? { models: [{ name: 'models/a' }, { name: 'models/b' }] }
        : { models: [{ name: 'models/a' }], nextPageToken: 'next' },
    );
  };
  assert.deepEqual(await listModels('gemini', { fetcher, env }), ['a', 'b']);
  assert.equal(calls, 2);
});
test('provider errors are sanitized, with no paid fallback or hidden retry', async () => {
  let calls = 0;
  const fetcher = async () => {
    calls++;
    return new Response('private content', { status: 429 });
  };
  await assert.rejects(() => generate('openai', 'm', plan[0], { env: {}, fetcher }), /OPENAI_API_KEY/);
  assert.equal(calls, 0);
  await assert.rejects(
    () => generate('openai', 'm', plan[0], { env, fetcher }),
    (e) => /429/.test(e.message) && !/private|token-a/.test(e.message),
  );
  assert.equal(calls, 1);
});
test('local API requires the intended origin and session code, never returns a key', async (t) => {
  const allowedOrigin = 'https://example.org',
    pair = 'a'.repeat(36);
  let calls = 0;
  const s = server({
    env,
    allowedOrigin,
    pair,
    fetcher: async (url, init) => {
      calls++;
      return Response.json(adapters[0][4]);
    },
  });
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  t.after(() => s.close());
  const local = 'http://127.0.0.1:' + s.address().port;
  const post = (origin, code, action = 'status') =>
    fetch(local + '/api/ai', {
      method: 'POST',
      headers: { origin, 'X-DiffFox': code, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, provider: 'openai', model: 'mine', packet: plan[0] }),
    });
  assert.equal((await post('https://other.example', pair, 'review')).status, 403);
  assert.equal((await post(allowedOrigin, 'local', 'review')).status, 403);
  assert.equal(calls, 0);
  const status = await post(allowedOrigin, pair);
  assert.equal(status.headers.get('Access-Control-Allow-Origin'), allowedOrigin);
  assert.deepEqual(await status.json(), { ready: true });
  const res = await post(local, 'local', 'review');
  assert.deepEqual(await res.json(), { text: reply() });
  assert.equal(calls, 1);
  assert.equal((await fetch(local + '/src/providers.mjs')).status, 404);
});
