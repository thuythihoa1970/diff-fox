#!/usr/bin/env node
import { validateEvidence } from '../src/evidence.mjs';
import { generate, listModels } from '../src/providers.mjs';
import { providerName, modelName } from '../src/models.mjs';
import { packets, instructions, parseReview, combine } from '../src/ai.mjs';
import { validateChecks, assess } from '../src/advice.mjs';
import { checklist } from '../src/review.mjs';
import { parseArgs } from 'node:util';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { analyze } from '../src/analyze.mjs';
import { snapshots } from '../src/git.mjs';

const usage = `DiffFox 0.4 · local Git review for TypeScript and JavaScript
difffox --repo ./project --base main --head HEAD --task task.md --out review.html
  --repo PATH       repository root (default .)
  --base REF        target branch (default main)
  --head REF        proposed commit (default HEAD)
  --direct          compare tips directly instead of using the merge base
  --dir PATH        limit both revisions to one subdirectory
  --repository ID   canonical repository ID, defaults to the clone directory name
  --evidence PATH   schema 2 observations for both commits, requires source review
  --checks PATH     JSON test results stamped with the full proposed commit SHA
  --task PATH       one acceptance criterion per line, optional [functionName]
  --title TITLE     pull request title
  --pr NUMBER       pull request number
  --out FILE        standalone HTML or .json (default review.html)
  --force           overwrite an existing report
  --models PROVIDER list available models, then exit
  --ai PROVIDER     opt in to review by openai, anthropic, gemini or ollama
  --model ID        required with --ai, no substitutions
  --preview-ai      print instructions and all input packets only, no provider calls
  --max-requests N  cap review requests (default 5)
AI sends task, changed files (both revisions) and related caller names to your chosen provider.
API usage can cost money. Inspect --preview-ai before using --ai on private repositories.
Only committed sources are read. Reports contain code. Keep them private.`;
try {
  const strings = Object.fromEntries(
    [
      'base',
      'head',
      'task',
      'checks',
      'evidence',
      'repository',
      'repo',
      'dir',
      'title',
      'pr',
      'out',
      'ai',
      'model',
      'models',
      'max-requests',
    ].map((k) => [k, { type: 'string' }]),
  );
  const { values: v } = parseArgs({
    options: {
      ...strings,
      'preview-ai': { type: 'boolean' },
      direct: { type: 'boolean' },
      force: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (v.help) {
    console.log(usage);
    process.exit(0);
  }
  if (v.models !== undefined) {
    if (Object.keys(v).length !== 1) throw new Error('Use --models PROVIDER on its own.');
    console.log((await listModels(providerName(v.models))).join('\n'));
    process.exitCode = 0;
  } else {
    if (!v.ai && ['model', 'ai', 'preview-ai', 'max-requests'].some((k) => k in v))
      throw new Error('Choose --ai PROVIDER with --model ID.');
    const provider = v.ai && providerName(v.ai);
    const chosen = provider && modelName(provider, v.model);
    const repo = resolve(v.repo || '.'),
      base = v.base || 'main',
      head = v.head || 'HEAD',
      out = v.out || 'review.html';
    if (!/\.(html|json)$/i.test(out)) throw new Error('Use .html or .json');
    const task = v.task ? readFileSync(v.task, 'utf8') : '';
    const snap = snapshots(repo, base, head, v.dir, v.direct);
    const model = analyze(snap.base, snap.head, {
      title: v.title || 'Review ' + head,
      repo: v.repository || basename(repo),
      pr: v.pr,
      task,
      base,
      head,
      baseSha: snap.baseSha,
      headSha: snap.headSha,
      dir: v.dir,
      skipped: snap.skipped,
      checks: v.checks ? validateChecks(JSON.parse(readFileSync(v.checks, 'utf8')), snap.headSha) : [],
    });
    if (v.evidence) model.evidence = validateEvidence(JSON.parse(readFileSync(v.evidence, 'utf8')), model);
    if (provider) {
      const plan = packets(model, task);
      if (v['preview-ai']) {
        console.log(JSON.stringify({ provider, model: chosen, instructions, packets: plan }, null, 2));
      } else {
        const max = Number(v['max-requests'] ?? 5);
        if (!Number.isSafeInteger(max) || max < 1) throw new Error('Use a positive --max-requests.');
        if (plan.length > max)
          throw new Error(plan.length + ' requests needed. Narrow --dir or increase --max-requests.');
        if (!v.force && existsSync(out)) throw new Error('Report exists. Choose a new --out or use --force.');
        const parts = [];
        for (const packet of plan) {
          console.error(provider + ' · ' + chosen + ' · ' + packet.part + '/' + packet.total);
          parts.push(parseReview(await generate(provider, chosen, packet), packet));
        }
        model.ai = combine(parts, provider, chosen, plan, task);
      }
    }
    if (!v['preview-ai']) {
      const json = JSON.stringify(model);
      const result = /\.html$/i.test(out)
        ? readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8').replace(
            /<script id="model" type="application\/json">[\s\S]*?<\/script>/,
            () => '<script id="model" type="application/json">' + json.replace(/</g, '\\u003c') + '</script>',
          )
        : json;
      writeFileSync(out, result, { flag: v.force ? 'w' : 'wx', mode: 0o600 });
      console.log(
        `${out} · ${model.files.length} changed files · ${model.impacts.length} possible caller paths · ${model.stats.diagnostics.length} syntax diagnostics · ${snap.skipped.length} excluded changes`,
      );
      const advice = assess(model, checklist(model, task), { viewed: [], results: {}, ai: model.ai });
      console.log(advice.label + ' · ' + advice.reason);
      for (const c of advice.cases)
        console.log(
          '  ' +
            c.row.requirementId +
            ' · ' +
            (c.scenario?.testId || c.row.text) +
            ' · ' +
            (c.before ?? '—') +
            ' → ' +
            (c.actual ?? '—') +
            ' · ' +
            c.reason,
        );
      for (const item of advice.items.slice(0, 5))
        console.log('  ' + (item.location || '') + ' · ' + item.title + ' · ' + item.action);
      if (snap.skipped.length) console.warn('Outside analysis:', snap.skipped.slice(0, 10).join(', '));
      if (!model.files.length) console.warn('No supported changes. Check refs, scope and committed files.');
    }
  }
} catch (e) {
  console.error(
    'DiffFox:',
    e.code === 'EEXIST' ? 'Report exists. Choose a new --out or use --force.' : e.message,
  );
  process.exitCode = 1;
}
