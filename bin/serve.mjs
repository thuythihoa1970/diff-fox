import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { server } from '../src/server.mjs';

// Refuse raw CLI token flags so secrets never leak via process listings.
if (process.argv.some((arg) => arg === '--github-token' || arg.startsWith('--github-token='))) {
  throw new Error('Never pass raw tokens on the CLI. Use DIFFFOX_GITHUB_TOKEN or --github-token-file (0600).');
}

const port = Number(process.env.PORT || 4173);
const { values } = parseArgs({
  options: {
    pair: { type: 'string' },
    repo: { type: 'string', multiple: true },
    'github-repo': { type: 'string', multiple: true },
    'github-profile': { type: 'string', multiple: true },
    'github-token-env': { type: 'string' },
    'github-token-file': { type: 'string' },
    'github-grant-profiles': { type: 'string', multiple: true },
    'github-fixture': { type: 'boolean' },
    'github-live-confirm': { type: 'boolean' },
    'agent-fake': { type: 'boolean' },
    'agent-live-demo-once': { type: 'boolean' },
  },
});

let allowedOrigin, pair;
if (values.pair) {
  if (values.pair === 'file') allowedOrigin = 'null';
  else {
    const url = new URL(values.pair);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      throw new Error('Use a trusted HTTPS origin or file for --pair.');
    allowedOrigin = url.origin;
  }
  pair = randomBytes(18).toString('hex');
}

const ghRepos = values['github-repo'] || [];
const ghProfiles = (values['github-profile'] || []).map((raw) => {
  const [id, tokenEnv, reposCsv] = String(raw).split(':');
  return {
    id: (id || '').trim(),
    tokenEnv: (tokenEnv || values['github-token-env'] || 'DIFFFOX_GITHUB_TOKEN').trim(),
    tokenFile: values['github-token-file'] || '',
    repos: reposCsv
      ? reposCsv
          .split(',')
          .map((r) => r.trim())
          .filter(Boolean)
      : ghRepos,
  };
});

const liveConfirm = Boolean(values['github-live-confirm']) && !values['github-fixture'];
const githubPrivate = {
  liveConfirm,
  fixture: !liveConfirm,
  repos: ghRepos,
  profiles: ghProfiles.length ? ghProfiles : undefined,
  tokenEnv: values['github-token-env'] || 'DIFFFOX_GITHUB_TOKEN',
  tokenFile: values['github-token-file'] || '',
  grantProfiles: values['github-grant-profiles'] || [],
};

if (process.env.DIFFFOX_GITHUB_TOKEN && !liveConfirm) {
  console.log(
    'Note: DIFFFOX_GITHUB_TOKEN is present, but --github-live-confirm is not set. Running offline fixture mode.',
  );
}

const agentConfig = values['agent-fake']
  ? { mode: 'fake' }
  : values['agent-live-demo-once']
    ? { mode: 'live_demo_once', liveDemoOnce: true }
    : { mode: 'live_locked' };

const repos = values.repo || [];
const srv = server({ allowedOrigin, pair, repos, githubPrivate, agent: agentConfig });
srv.listen(port, '127.0.0.1', () => {
  const reg = srv.githubPrivateRegistry;
  console.log('DiffFox · http://127.0.0.1:' + port);
  console.log('Local Git allowlist: ' + repos.length + ' repo(s) (read-only)');
  console.log('Private GitHub bridge mode: ' + reg.mode + ' (' + reg.tokenScopeBanner + ')');
  console.log('Coding agent trial mode: ' + srv.agentController.getMode());
  console.log('Private GitHub pair code(s) (this session only, do not share):');
  for (const [profileId, code] of Object.entries(reg.pairCodesByProfile)) {
    console.log('  [' + profileId + '] ' + code);
  }
  for (const g of reg.multiGrantCodes) {
    console.log('  [multi:' + g.allowedProfiles.join(',') + '] ' + g.pairCode);
  }
  if (pair) console.log('Pair only with ' + values.pair + ' · this session only\n' + pair);
});
