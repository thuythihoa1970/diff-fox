import { attest } from '../fixtures/review.mjs';
import { findings } from '../src/advice.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { analyze, indexSnapshot } from '../src/analyze.mjs';
import { fileDiff } from '../src/shared.mjs';
import { checklist, markdown, canApprove } from '../src/review.mjs';
const files = (obj) => new Map(Object.entries(obj));
const read = (dir) => new Map(readdirSync(dir).map((name) => [name, readFileSync(dir + '/' + name, 'utf8')]));
const task = readFileSync('sample/task.md', 'utf8');
const sample = analyze(read('sample/base'), read('sample/head'), {
  task,
  repo: 'demo',
  base: 'main',
  head: 'feat',
  title: 'Sample',
});
test('sample has exactly two existing product paths and real line anchors', () => {
  assert.deepEqual(sample.impacts.map((p) => p.id).sort(), ['billing.ts::renewPlan', 'cart.ts::previewCart']);
  assert.equal(sample.files.length, 3);
  assert.equal(sample.edges.find((e) => e.to.endsWith('::applyCoupon')).current[0].guard, 'code');
  assert.equal(sample.nodes.find((n) => n.name === 'roundMoney').old.line, 10);
  assert.equal(sample.edges.find((e) => e.to.endsWith('::roundMoney')).state, 'removed');
  assert.equal(sample.edges.find((e) => e.to.endsWith('::calculateTax')).state, 'modified');
  assert.equal(sample.stats.diagnostics.length, 0);
});
test('references bind by symbol even when imports and methods have the same name', () => {
  const snap = indexSnapshot(
    files({
      'math.ts': 'export const get=(x:number)=>x',
      'view.ts':
        "import {get as read} from './math'; class Model { get(){return 7} call(){ return this.get()+read(5) }}",
      'other.ts': 'export function get(){return 0}',
    }),
  );
  const names = snap.calls.filter((e) => e.from === 'view.ts::Model.call').map((e) => e.to);
  assert.deepEqual(names.sort(), ['math.ts::get', 'view.ts::Model.get']);
});
test('tsconfig paths, JSX render, references and conditional callback', () => {
  const snap = indexSnapshot(
    files({
      'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}',
      'src/item.tsx': 'export const Item=()=> <b/>; export function cb(){}',
      'src/home.tsx': "import {Item,cb} from '@/item'; export function Home(){ return <Item onClick={cb}/> }",
    }),
  );
  assert.ok(snap.calls.some((c) => c.kind === 'jsx' && c.to.endsWith('::Item')));
  assert.ok(snap.calls.some((c) => c.kind === 'ref' && c.to.endsWith('::cb')));
});
test('recursive path terminates and indirect unchanged callers are included', () => {
  const make = (num) =>
    files({
      'x.js': `export function start(){return go(5)}
    function go(n){return n ? go(n-1) : compute()}
    function compute(){return ${num}}`,
    });
  const m = analyze(make(1), make(2));
  assert.deepEqual(m.impacts[0].current, ['x.js::start', 'x.js::go', 'x.js::compute']);
  assert.ok(m.edges.some((e) => e.from === e.to));
});
test('unchanged call to deleted code is reported as an impact', () => {
  const common = 'export function checkout(){return oldTax()}';
  const m = analyze(files({ 'x.ts': common + ' function oldTax(){return 0}' }), files({ 'x.ts': common }));
  assert.ok(m.nodes.find((n) => n.name === 'checkout').rewired);
  assert.deepEqual(m.impacts.find((p) => p.id === 'x.ts::checkout')?.old, ['x.ts::checkout', 'x.ts::oldTax']);
  assert.ok(!m.impacts[0].current);
});
test('test references do not hide the product entry point', () => {
  const make = (x) =>
    files({
      'app.ts': `export function page(){return total()} function total(){return ${x}}`,
      'app.test.ts': "import {page} from './app'; test('works',()=>page())",
    });
  const m = analyze(make(1), make(2));
  assert.ok(m.impacts.some((p) => p.id === 'app.ts::page'));
  assert.ok(m.impacts.some((p) => p.test));
});
test('invalid syntax is visible, unresolved dynamic calls are explicit', () => {
  const snap = indexSnapshot(
    files({ 'bad.ts': 'function broken( {', 'dynamic.ts': 'export function run(x:any){ x.unknown() }' }),
  );
  assert.ok(snap.errors.length > 0);
  assert.equal(snap.nodes.get('dynamic.ts::run').unresolved, 1);
});
test('large changes include every relevant caller, independent of graph display limit', () => {
  const make = (n) => {
    const s = files({ 'value.ts': `export const factor=${n};` });
    for (let i = 0; i < 300; i++)
      s.set(
        'src/' + i + '.ts',
        `import {factor} from '../value';export function row${i}(){return factor*${i}}`,
      );
    return s;
  };
  const m = analyze(make(3), make(5));
  assert.equal(m.impacts.length, 300);
  assert.equal(m.nodes.length, 301);
});
test('line counts distinguish final newline and empty sources', () => {
  assert.equal(fileDiff('', 'first\nsecond').added, 2);
  assert.equal(fileDiff('abc\n', '').removed, 1);
});
test('text matching only suggests evidence and never approves', () => {
  const rows = checklist(sample, task);
  assert.equal(rows.length, 5);
  assert.deepEqual(rows[0].ids, ['coupon.ts::applyCoupon']);
  assert.equal(checklist(sample, 'Validate the request')[0].ids.length, 0);
  const review = { viewed: [], results: {}, notes: [] };
  assert.ok(!canApprove(sample, rows, review));
  for (const r of rows) review.results[r.key] = { status: 'pass' };
  assert.ok(!canApprove(sample, rows, review));
  review.viewed = sample.files.map((f) => f.path);
  review.confirm = true;
  assert.ok(!canApprove(sample, rows, review), 'unverified findings still require a decision');
  review.findings = Object.fromEntries(
    findings(sample)
      .filter((f) => f.kind === 'check')
      .map((f) => [
        f.id,
        { status: 'pass', note: 'Inspected replacement and asserted the old and new branches' },
      ]),
  );
  assert.ok(!canApprove(sample, rows, review), 'signals alone do not prove behavior');
  attest(sample, rows, review);
  assert.ok(canApprove(sample, rows, review));
  assert.ok(!canApprove({ ...sample, metadata: { skipped: ['migrate.sql'] } }, rows, review));
  review.results[rows[0].key] = { status: 'fail', note: 'Verify a boundary' };
  assert.ok(!canApprove(sample, rows, review));
  review.shareNotes = true;
  const draft = markdown(sample, rows, review, 'approve');
  assert.ok(!draft.includes('Đồng ý merge'));
  assert.ok(draft.includes('Verify a boundary') && draft.includes('pricing.ts:10'));
});

import { coverage } from '../src/coverage.mjs';
test('scope review separates missing links, removed calls and changed guards', () => {
  const summary = coverage(sample, checklist(sample, task));
  assert.equal(summary.removed.length, 1);
  assert.deepEqual(
    summary.unlinked.map((n) => n.name),
    ['submitOrder'],
  );
  const make = (x) =>
    files({ 'x.ts': `function entry(t:number){if(t>${x})return run()} function run(){return 1}` });
  const result = coverage(analyze(make(5), make(10)), []);
  assert.equal(result.conditions[0].current[0].guard, 't>10');
});
test('unchanged downstream helpers are available for full-path inspection', () => {
  const make = (x) =>
    files({ 'x.ts': `function entry(){return a()+${x}} function a(){return b()} function b(){return 1}` });
  const m = analyze(make(1), make(3));
  assert.equal(m.nodes.length, 3);
  assert.equal(m.edges.length, 2);
});
