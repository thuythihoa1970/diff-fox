import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { snapshots } from '../src/git.mjs';
test('Git CLI uses merge base, skips non-JS changes and never runs the PR', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'difffox-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', ...args], {
      cwd,
    });
  const commit = (msg) => {
    git('add', '.');
    git('commit', '-qm', msg);
  };
  git('init', '-q', '-b', 'main');
  mkdirSync(join(cwd, 'lib'));
  const source = join(cwd, 'lib', 'price view.ts');
  writeFileSync(source, 'export function price(){return 1}\n');
  commit('baseline');
  git('branch', 'feature');
  writeFileSync(join(cwd, 'other.ts'), 'export const newBase=1');
  commit('upstream');
  git('switch', '-q', 'feature');
  writeFileSync(source, "export function price(){return '</script><x-tag>'}\n");
  writeFileSync(join(cwd, 'rule.sql'), 'example');
  writeFileSync(join(cwd, 'script.js'), "require('fs').writeFileSync('ran','bad')");
  commit('proposal');
  writeFileSync(source, 'local, uncommitted');
  const snap = snapshots(cwd, 'main', 'HEAD');
  assert.deepEqual(snap.skipped, ['rule.sql']);
  assert.ok(!snap.base.has('other.ts'));
  assert.ok(snapshots(cwd, 'main', 'HEAD', '', true).base.has('other.ts'));
  assert.ok(snapshots(cwd, 'main', 'HEAD', 'lib').head.get('price view.ts').includes('x-tag'));
  const cli = resolve('bin/difffox.mjs');
  execFileSync(process.execPath, [cli, '--out', 'out.html'], { cwd });
  const html = readFileSync(join(cwd, 'out.html'), 'utf8');
  assert.ok(!html.includes('</script><x-tag>'));
  const json = html.match(/<script id="model" type="application\/json">([\s\S]*?)<\/script>/)[1];
  assert.equal(JSON.parse(json).files.length, 2);
  assert.ok(!existsSync(join(cwd, 'ran')));
  assert.ok(!json.includes('uncommitted'));
  assert.ok(!json.includes('northstar/storefront'));
  const taskFile = join(cwd, 'task.md');
  writeFileSync(taskFile, 'Keep the same price');
  const preview = [cli, '--task', taskFile, '--ai', 'openai', '--model', 'chosen-id', '--preview-ai'];
  const plan = JSON.parse(
    execFileSync(process.execPath, preview, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, OPENAI_API_KEY: '' },
    }),
  );
  assert.equal(plan.model, 'chosen-id');
  assert.equal(plan.packets.length, 1);
  assert.equal(plan.packets[0].files.length, 2);
  assert.ok(!existsSync(join(cwd, 'review.html')));
  assert.throws(
    () => execFileSync(process.execPath, [cli, '--ai', 'openai'], { cwd, stdio: 'pipe' }),
    /Model ID/,
  );
  assert.throws(
    () =>
      execFileSync(process.execPath, [...preview.slice(0, -1), '--out', 'out.html'], { cwd, stdio: 'pipe' }),
    /Report exists/,
  );
  const noFetchTransport =
    'data:text/javascript,' +
    encodeURIComponent(`
    globalThis.fetch=async ()=>{throw new Error('Must not call network without --confirm-plan');};`);
  const unconfirmed = spawnSync(
    process.execPath,
    ['--import', noFetchTransport, ...preview.slice(0, -1), '--out', 'ai-unconfirmed.html'],
    {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, OPENAI_API_KEY: 'mock-test-secret' },
    },
  );
  assert.equal(unconfirmed.status, 3);
  assert.ok(!existsSync(join(cwd, 'ai-unconfirmed.html')));
  const transport =
    'data:text/javascript,' +
    encodeURIComponent(`
    globalThis.fetch=async (url,options)=>{
      const body=JSON.parse(options.body);
      if(!url.endsWith('/responses')||body.model!=='chosen-id')throw new Error('Unexpected transport');
      const text=JSON.stringify({summary:'Review </script><simulated>',impact:'Check price',findings:[]});
      return Response.json({output:[{content:[{type:'output_text',text}]}]});
    };`);
  execFileSync(
    process.execPath,
    [
      '--import',
      transport,
      ...preview.slice(0, -1),
      '--confirm-plan',
      plan.planId,
      '--confirm-execution',
      plan.executionKey,
      '--out',
      'ai.html',
    ],
    {
      cwd,
      stdio: 'pipe',
      env: { ...process.env, OPENAI_API_KEY: 'mock-test-secret' },
    },
  );
  const aiHTML = readFileSync(join(cwd, 'ai.html'), 'utf8');
  assert.doesNotMatch(aiHTML, /mock-test-secret|<\/script><simulated>/);
  const ai = JSON.parse(
    aiHTML.match(/<script id="model" type="application\/json">([\s\S]*?)<\/script>/)[1],
  ).ai;
  assert.equal(ai.model, 'chosen-id');
  assert.equal(ai.provider, 'openai');
  assert.equal(ai.summaries[0].summary, 'Review </script><simulated>');
  const observedPath = join(cwd, 'evidence.json');
  const measured = {
    schema: 2,
    repository: 'example/demo',
    baseSha: snap.baseSha,
    headSha: snap.headSha,
    scenarios: [
      {
        id: 'scenario-1',
        requirementId: 'REQ-01',
        input: {},
        testId: 'checkout',
        testRevision: '1',
        environment: 'local',
        head: { status: 'passed', runId: 'CI-1', observed: 'ok' },
      },
    ],
  };
  writeFileSync(observedPath, JSON.stringify(measured));
  const withEvidence = [
    cli,
    '--task',
    taskFile,
    '--repository',
    'example/demo',
    '--evidence',
    observedPath,
    '--out',
    'ci.html',
  ];
  const printed = execFileSync(process.execPath, withEvidence, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.match(printed, /Đối chiếu nguồn/);
  const embedded = JSON.parse(
    readFileSync(join(cwd, 'ci.html'), 'utf8').match(
      /<script id="model" type="application\/json">([\s\S]*?)<\/script>/,
    )[1],
  );
  assert.equal(embedded.evidence.scenarios[0].head.runId, 'CI-1');
  measured.headSha = snap.baseSha;
  writeFileSync(observedPath, JSON.stringify(measured));
  assert.throws(
    () => execFileSync(process.execPath, [...withEvidence, '--force'], { cwd, stdio: 'pipe' }),
    /SHA/,
  );
  assert.match(readFileSync(join(cwd, 'ci.html'), 'utf8'), /CI-1/);
  const checkFile = join(cwd, 'checks.json');
  const checks = [{ name: 'Checkout regression', status: 'failed', detail: 'Amount differs' }];
  writeFileSync(checkFile, JSON.stringify({ headSha: snap.headSha, checks }));
  const argv = [cli, '--checks', checkFile, '--out', 'report.json'];
  const output = execFileSync(process.execPath, argv, { cwd, encoding: 'utf8' });
  assert.match(output, /Nên yêu cầu sửa/);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'report.json'), 'utf8')).metadata.checks, checks);
  writeFileSync(checkFile, JSON.stringify({ headSha: snap.baseSha, checks }));
  assert.throws(
    () => execFileSync(process.execPath, [...argv, '--force'], { cwd, stdio: 'pipe' }),
    /không khớp commit/,
  );
});
