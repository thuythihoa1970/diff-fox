import { attest } from '../fixtures/review.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { findings, assess, validateChecks, commentFor } from '../src/advice.mjs';
import { analyze } from '../src/analyze.mjs';
import { checklist, canApprove, markdown } from '../src/review.mjs';

const demo = JSON.parse(readFileSync('web/sample.json', 'utf8'));
const task = 'Confirm behavior [price]';
const sample = (a, b, checks = []) =>
  analyze(new Map([['app.ts', a]]), new Map([['app.ts', b]]), { checks, title: 'test', task });
const small = () => sample('function price(){return 1}', 'function price(){return 2}');
function state(m) {
  const rows = checklist(m, m.metadata.task);
  const review = {
    viewed: m.files.map((f) => f.path),
    results: Object.fromEntries(rows.map((r) => [r.key, { status: 'pass' }])),
    findings: {},
    notes: [],
    confirm: true,
  };
  attest(m, rows, review);
  return { rows, review, read: () => assess(m, rows, review) };
}
test('fixture verdict comes from actual regression checks even after manual confirmation', () => {
  const { rows, review, read } = state(demo);
  for (const f of findings(demo)) review.findings[f.id] = { status: 'pass', note: 'Checked' };
  assert.equal(read().status, 'changes');
  assert.equal(read().counts.block, 1);
  assert.equal(canApprove(demo, rows, review), false);
  const draft = markdown(demo, rows, review, 'approve');
  assert.match(draft, /21\.5892/);
  assert.match(draft, /pricing\.ts:6/);
  assert.doesNotMatch(draft, /Đồng ý merge/);
});
test('optional improvements allow ready only after mandatory checks', () => {
  const m = small(),
    { rows, review, read } = state(m);
  assert.equal(read().counts.tip, 1);
  assert.equal(read().status, 'ready');
  assert.ok(canApprove(m, rows, review));
  review.confirm = false;
  assert.equal(read().status, 'review');
  review.testsFailed = true;
  assert.equal(read().status, 'changes');
  review.testsFailed = false;
  review.confirm = true;
  review.results[rows[0].key].status = 'fail';
  assert.equal(read().status, 'changes');
});
test('a changed guard suggests actual boundary cases and can be reviewed explicitly', () => {
  const code = (n) =>
    `function price(x:number){if(x>=${n})return apply(x);return x} function apply(n:number){return n*0.9}`;
  const m = sample(code(50), code(100)),
    { read, review } = state(m);
  assert.equal(read().status, 'review');
  assert.equal(read().counts.check, 1);
  const f = read().items[0];
  assert.equal(f.rule, 'guard');
  assert.match(commentFor(f), /49, 50, 51, 99, 100, 101/);
  review.findings[f.id] = { status: 'pass', note: '  ' };
  assert.equal(read().status, 'review');
  review.findings[f.id] = { status: 'pass', note: 'Business rule confirmed' };
  assert.equal(read().status, 'ready');
  review.findings[f.id] = { status: 'fail' };
  assert.equal(read().status, 'changes');
});
test('a newly broken file blocks and fixed baseline error no longer blocks', () => {
  const ok = 'export function price(){return 1}',
    broken = 'export function price( {';
  assert.equal(state(sample(ok, broken)).read().status, 'changes');
  assert.equal(state(sample(broken, ok)).read().status, 'ready');
  assert.equal(state(sample(broken, '\n' + broken)).read().counts.block, 0);
});
test('new TypeScript arity diagnostics are review prompts, not definite runtime failures', () => {
  const code = (arg) => `function price(){return fee(5)} function fee(a:number${arg}){return a}`;
  const m = sample(code(''), code(',b:number'));
  const f = findings(m).find((f) => f.rule === 'contract');
  assert.match(f.detail, /TS2554/);
  assert.equal(f.kind, 'check');
  assert.equal(f.location, 'app.ts:1');
  assert.equal(
    findings(sample(code(',b:number'), '\n' + code(',b:number'))).filter((f) => f.rule === 'contract').length,
    0,
  );
});
test('removing await yields a targeted check', () => {
  const run = (word) => `async function price(){${word}fee()} async function fee(){return 3}`;
  assert.ok(findings(sample(run('await '), run(''))).some((f) => f.rule === 'await'));
});
test('wrong commit or invalid check format rejected, pending checks cannot be dismissed', () => {
  const data = { headSha: 'abc', checks: [{ name: 'order', status: 'passed' }] };
  assert.throws(() => validateChecks(data, 'xyz'));
  assert.throws(() => validateChecks({ ...data, checks: [{ name: 'foo', status: 'invalid' }] }, 'abc'));
  assert.deepEqual(validateChecks(data, 'abc'), data.checks);
  const m = small();
  m.metadata.checks = [{ name: 'ci', status: 'pending' }];
  const { read, review } = state(m);
  review.findings['test:0'] = { status: 'pass', note: 'bypass' };
  assert.equal(read().status, 'review');
  m.metadata.checks[0].status = 'failed';
  assert.equal(read().status, 'changes');
  m.metadata.checks[0].status = 'passed';
  assert.equal(read().status, 'ready');
});
test('review suggestions work with v0.1 schema and no CI metadata', () => {
  const m = small();
  delete m.stats.contracts;
  delete m.metadata.checks;
  const { read, review } = state(m);
  review.confirm = false;
  assert.equal(read().status, 'review');
  assert.equal(read().counts.block, 0);
});
