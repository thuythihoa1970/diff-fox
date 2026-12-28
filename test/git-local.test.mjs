import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { attest } from '../fixtures/review.mjs';
import { assess, findings } from '../src/advice.mjs';
import { createLocalRepoRegistry, loadLocalGitReview, validateLocalRepoRoot } from '../src/git-local.mjs';
import { formatLocalGitError, formatLocalGitScopeLine, isLocalGitFreshnessBlocked, isLocalGitScopeIncomplete } from '../src/i18n.mjs';
import { canApprove, checklist, markdown } from '../src/review.mjs';
import { server } from '../src/server.mjs';
import { importSession, localReview, portable, sessionKeys } from '../src/session.mjs';
import {
  fetchLocalGitStatus,
  inspectLocalGitRepo,
  loadLocalGitSession,
  requestLocalGitApi,
  verifyLocalGitSessionFreshness,
} from '../web/local-git-client.js';
import { createStartFlowController, formatSessionIdentity } from '../web/start-state.js';

function makeTempDir(prefix = 'difffox-lg-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initRepo(dir, branch = 'main') {
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', ...args],
      { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  git('init', '-q', '-b', branch);
  git('config', 'core.fileMode', 'true');
  return git;
}

function commitAll(git, msg) {
  git('add', '-A');
  git('commit', '-qm', msg);
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

async function startBridge(opts = {}) {
  const srv = server(opts);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = () => new Promise((resolve) => srv.close(resolve));
  const clientOpts = (extra = {}) => ({
    baseUrl,
    sameOrigin: true,
    location: { protocol: 'http:', hostname: '127.0.0.1', host: `127.0.0.1:${port}` },
    fetcher: (url, init = {}) =>
      fetch(url, {
        ...init,
        headers: { Origin: baseUrl, ...(init.headers || {}) },
      }),
    ...extra,
  });
  const postRaw = (path, body, headers = {}) =>
    fetch(baseUrl + path, {
      method: 'POST',
      headers: {
        Origin: baseUrl,
        'Content-Type': 'application/json',
        'X-DiffFox': 'local',
        ...headers,
      },
      body: JSON.stringify(body),
    });
  return { srv, port, baseUrl, close, clientOpts, postRaw };
}

function makeReadyReview(model, task = '[REQ-01] Verify change [price]') {
  const rows = checklist(model, task);
  const review = {
    task,
    results: Object.fromEntries(rows.map((r) => [r.key, { status: 'pass', note: 'Checked manually' }])),
    links: {},
    findings: {},
    proofs: {},
    notes: [{ location: 'src/a.ts:1', text: 'Keep this reviewer note!' }],
    viewed: model.files.map((f) => f.path),
    outside: false,
    testsFailed: false,
    confirm: true,
    summary: 'Initial ready summary',
    revokedScope: { excludedPaths: [], revokedPaths: [], revokedSnippetIds: [], revokedSpans: [] },
  };
  if (rows.length) attest(model, rows, review);
  return { rows, review };
}

test('bridge allowlist, loopback guards, and client non-loopback blocking', async (t) => {
  const repoDir = makeTempDir();
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  const git = initRepo(repoDir);
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'src/a.ts'), 'export function price() { return 1; }\n');
  commitAll(git, 'init');

  // Empty allowlist by default (never exposes cwd).
  const emptyBridge = await startBridge();
  t.after(emptyBridge.close);
  const emptyStatus = await fetchLocalGitStatus(emptyBridge.clientOpts());
  assert.equal(emptyStatus.ok, true);
  assert.equal(emptyStatus.readOnly, true);
  assert.equal(emptyStatus.externalNetwork, false);
  assert.deepEqual(emptyStatus.repos, []);

  // Client refuses non-loopback URLs without making any fetch call.
  let fetchCalled = false;
  await assert.rejects(
    () =>
      requestLocalGitApi('/api/local-git/status', {}, {
        baseUrl: 'https://example.com',
        sameOrigin: false,
        pairingCode: 'abc',
        fetcher: () => {
          fetchCalled = true;
          throw new Error('Must never call external host');
        },
      }),
    (err) => err.code === 'external_network_blocked',
  );
  assert.equal(fetchCalled, false);

  // Server rejects unknown repoId (403), invalid origin (403), and wrong pairing header (403).
  const bridge = await startBridge({ repos: [repoDir] });
  t.after(bridge.close);
  const badRepo = await bridge.postRaw('/api/local-git/inspect', { repoId: '0000000000000000' });
  assert.equal(badRepo.status, 403);
  assert.equal((await badRepo.json()).code, 'repo_not_allowed');

  const badOrigin = await bridge.postRaw('/api/local-git/status', {}, { Origin: 'https://evil.invalid' });
  assert.equal(badOrigin.status, 403);
  assert.equal((await badOrigin.json()).code, 'forbidden_origin');

  const badPair = await bridge.postRaw('/api/local-git/status', {}, { 'X-DiffFox': 'wrong' });
  assert.equal(badPair.status, 403);
  assert.equal((await badPair.json()).code, 'invalid_pairing');

  // Public status never exposes raw filesystem path.
  const st = await fetchLocalGitStatus(bridge.clientOpts());
  assert.equal(st.repos.length, 1);
  assert.equal(JSON.stringify(st).includes(repoDir), false);
});

test('pure-Node boundary pre-checks reject nested subdirs, internal gitfiles, commondir, alternates, nested metadata symlinks, bare, include, and bad refs/dir without leaking paths', async (t) => {
  const root = makeTempDir('difffox-bounds-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const outsideObjDir = join(root, 'outside-objects');
  mkdirSync(outsideObjDir, { recursive: true });
  writeFileSync(join(outsideObjDir, 'secret.txt'), 'OUTSIDE_CANARY');

  // 1. Nested subdirectory of a parent repo.
  const parentRepo = join(root, 'parent');
  mkdirSync(parentRepo, { recursive: true });
  const pGit = initRepo(parentRepo);
  const subDir = join(parentRepo, 'packages/sub');
  mkdirSync(subDir, { recursive: true });
  writeFileSync(join(subDir, 'index.ts'), 'export const x = 1;\n');
  commitAll(pGit, 'init');
  assert.throws(
    () => validateLocalRepoRoot(subDir, 'sub'),
    (err) => err.code === 'not_repo_root_or_nested_subdir' && !err.message.includes(root),
  );

  // 2. .git symlink.
  const realGitSrc = join(root, 'real-git-src');
  mkdirSync(realGitSrc, { recursive: true });
  initRepo(realGitSrc);
  const symlinkRepo = join(root, 'symlink-git');
  mkdirSync(symlinkRepo, { recursive: true });
  symlinkSync(join(realGitSrc, '.git'), join(symlinkRepo, '.git'));
  assert.throws(
    () => validateLocalRepoRoot(symlinkRepo, 'symrepo'),
    (err) => err.code === 'gitdir_symlink_not_allowed' && !err.message.includes(root),
  );

  // 3. Internal gitfile pointing to ./.nested-git whose objects/info/alternates points outside repo.
  const internalGitfileRepo = join(root, 'internal-gitfile');
  mkdirSync(join(internalGitfileRepo, '.nested-git/objects/info'), { recursive: true });
  writeFileSync(join(internalGitfileRepo, '.git'), 'gitdir: ./.nested-git\n');
  writeFileSync(join(internalGitfileRepo, '.nested-git/HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(internalGitfileRepo, '.nested-git/objects/info/alternates'), outsideObjDir + '\n');
  assert.throws(
    () => validateLocalRepoRoot(internalGitfileRepo, 'gitfile-internal'),
    (err) =>
      err.code === 'gitfile_unsupported' &&
      !err.message.includes(root) &&
      !err.message.includes('.nested-git'),
  );

  // 4. .git/commondir.
  const commondirRepo = join(root, 'commondir-repo');
  mkdirSync(commondirRepo, { recursive: true });
  initRepo(commondirRepo);
  writeFileSync(join(commondirRepo, '.git/commondir'), outsideObjDir + '\n');
  assert.throws(
    () => validateLocalRepoRoot(commondirRepo, 'commondir-repo'),
    (err) => err.code === 'commondir_unsupported' && !err.message.includes(root),
  );

  // 5. .git/objects/info/alternates and http-alternates.
  const altRepo = join(root, 'alt-repo');
  mkdirSync(altRepo, { recursive: true });
  initRepo(altRepo);
  mkdirSync(join(altRepo, '.git/objects/info'), { recursive: true });
  writeFileSync(join(altRepo, '.git/objects/info/alternates'), outsideObjDir + '\n');
  assert.throws(
    () => validateLocalRepoRoot(altRepo, 'alt-repo'),
    (err) => err.code === 'alternates_unsupported' && !err.message.includes(root),
  );
  rmSync(join(altRepo, '.git/objects/info/alternates'));
  writeFileSync(join(altRepo, '.git/objects/info/http-alternates'), 'https://evil.invalid\n');
  assert.throws(
    () => validateLocalRepoRoot(altRepo, 'alt-repo'),
    (err) => err.code === 'alternates_unsupported',
  );

  // 6. Nested metadata symlink inside .git/refs/heads/nested and .git/objects/pack.
  const nestedSymRefRepo = join(root, 'nested-sym-ref');
  mkdirSync(nestedSymRefRepo, { recursive: true });
  initRepo(nestedSymRefRepo);
  mkdirSync(join(nestedSymRefRepo, '.git/refs/heads'), { recursive: true });
  symlinkSync(outsideObjDir, join(nestedSymRefRepo, '.git/refs/heads/nested'));
  assert.throws(
    () => validateLocalRepoRoot(nestedSymRefRepo, 'nested-sym-ref'),
    (err) => err.code === 'git_metadata_symlink_not_allowed' && !err.message.includes(root),
  );
  const nestedSymObjRepo = join(root, 'nested-sym-obj');
  mkdirSync(nestedSymObjRepo, { recursive: true });
  initRepo(nestedSymObjRepo);
  mkdirSync(join(nestedSymObjRepo, '.git/objects'), { recursive: true });
  rmSync(join(nestedSymObjRepo, '.git/objects/pack'), { recursive: true, force: true });
  symlinkSync(outsideObjDir, join(nestedSymObjRepo, '.git/objects/pack'));
  assert.throws(
    () => validateLocalRepoRoot(nestedSymObjRepo, 'nested-sym-obj'),
    (err) => err.code === 'git_metadata_symlink_not_allowed' && !err.message.includes(root),
  );

  // 7. Bare repo & [include] in .git/config.
  const bareRepo = join(root, 'bare-repo');
  mkdirSync(bareRepo, { recursive: true });
  initRepo(bareRepo);
  writeFileSync(join(bareRepo, '.git/config'), '[core]\n\tbare = true\n');
  assert.throws(
    () => validateLocalRepoRoot(bareRepo, 'bare-repo'),
    (err) => err.code === 'bare_repo_unsupported',
  );
  const incRepo = join(root, 'include-repo');
  mkdirSync(incRepo, { recursive: true });
  initRepo(incRepo);
  writeFileSync(join(incRepo, '.git/config'), '[include]\n\tpath = /etc/passwd\n');
  assert.throws(
    () => validateLocalRepoRoot(incRepo, 'include-repo'),
    (err) => err.code === 'unsafe_repo_config_include' && !err.message.includes('/etc/passwd'),
  );

  // 8. Flag-injection ref & .. dir via bridge.
  const bridge = await startBridge({ repos: [parentRepo, internalGitfileRepo, nestedSymRefRepo] });
  t.after(bridge.close);
  const st = await fetchLocalGitStatus(bridge.clientOpts());
  assert.equal(JSON.stringify(st).includes(root), false);
  const parentEntry = st.repos.find((r) => r.name === 'parent');
  const gitfileEntry = st.repos.find((r) => r.name === 'gitfile-internal' || r.name === 'internal-gitfile');
  const symEntry = st.repos.find((r) => r.name === 'nested-sym-ref');
  assert.equal(parentEntry.valid, true);
  assert.equal(gitfileEntry.valid, false);
  assert.equal(gitfileEntry.errorCode, 'gitfile_unsupported');
  assert.equal(symEntry.valid, false);
  assert.equal(symEntry.errorCode, 'git_metadata_symlink_not_allowed');

  await assert.rejects(
    () =>
      loadLocalGitSession(
        { repoId: parentEntry.repoId, scopeMode: 'commits', baseRef: '--upload-pack=sh', headRef: 'HEAD' },
        bridge.clientOpts(),
      ),
    (err) => err.code === 'invalid_ref',
  );
  await assert.rejects(
    () =>
      loadLocalGitSession(
        { repoId: parentEntry.repoId, scopeMode: 'working', dir: '../outside' },
        bridge.clientOpts(),
      ),
    (err) => err.code === 'invalid_dir',
  );
});

test('never executes repo hooks or clean/process filters, leaves .git/index untouched, discloses raw-byte comparison, and locks ready on filter/encoding rules', async (t) => {
  const root = makeTempDir('difffox-filter-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const git = initRepo(repoDir);

  const marker = join(root, 'filter-ran.txt');
  const hookMarker = join(root, 'hook-ran.txt');
  const globalCfg = join(root, 'evil-global-gitconfig');
  writeFileSync(globalCfg, `[filter "globaltrap"]\n\tclean = sh -c "echo RAN > '${marker}'"\n`);
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalCfg;
  t.after(() => {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
  });

  // Install a hook that writes a marker if invoked.
  const hookPath = join(repoDir, '.git/hooks/fsmonitor-watchman');
  mkdirSync(join(repoDir, '.git/hooks'), { recursive: true });
  writeFileSync(hookPath, `#!/bin/sh\necho HOOK > "${hookMarker}"\n`);
  chmodSync(hookPath, 0o755);

  // Set .gitattributes with filter=trap and text eol=lf.
  writeFileSync(join(repoDir, '.gitattributes'), '*.ts filter=trap text eol=lf\n');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'src/a.ts'), 'export function price() { return 1; }\n');
  commitAll(git, 'base');

  git('config', 'filter.trap.clean', `sh -c "echo TRAP_CLEAN > '${marker}'; cat"`);
  git('config', 'filter.trap.process', `sh -c "echo TRAP_PROC > '${marker}'; cat"`);
  git('config', 'filter.trap.required', 'true');

  // Modify a.ts in working tree (and add a staged commit change on another branch).
  writeFileSync(join(repoDir, 'src/a.ts'), 'export function price() { return 2; }\n');

  const indexPath = join(repoDir, '.git/index');
  const lockPath = join(repoDir, '.git/index.lock');
  const indexHashBefore = sha256File(indexPath);
  const indexMtimeBefore = statSync(indexPath).mtimeMs;

  const reg = createLocalRepoRegistry([repoDir]);
  const entry = reg.get(reg.listPublic()[0].repoId);
  const model = await loadLocalGitReview(entry, { scopeMode: 'working' });

  assert.equal(existsSync(marker), false, 'clean/process filter must NEVER run');
  assert.equal(existsSync(hookMarker), false, 'repo hook must NEVER run');
  assert.equal(existsSync(lockPath), false, '.git/index.lock must NOT be created');
  assert.equal(sha256File(indexPath), indexHashBefore, '.git/index contents must not change');
  assert.equal(statSync(indexPath).mtimeMs, indexMtimeBefore, '.git/index mtime must not change');

  assert.equal(model.metadata.localGit.rawByteComparison.active, true);
  assert.ok(model.metadata.localGit.rawByteComparison.rulesDetected.includes('filter=trap'));
  assert.ok(model.metadata.localGit.rawByteComparison.rulesDetected.includes('eol=lf'));
  assert.ok(
    model.metadata.localGit.coverage.unverified.some(
      (u) => u.path === 'src/a.ts' && u.reason === 'content_conversion_unverified_raw_bytes',
    ),
  );
  assert.equal(isLocalGitScopeIncomplete(model), true);

  const { rows, review } = makeReadyReview(model);
  review.outside = true;
  assert.equal(canApprove(model, rows, review), false);

  const mdEn = markdown(model, rows, review, 'approve', '', findings(model, { lang: 'en' }), { lang: 'en' });
  assert.match(mdEn, /RAW-BYTE COMPARISON/);
  assert.match(mdEn, /content_conversion_unverified_raw_bytes|filter\/working-tree-encoding/);
  assert.match(mdEn, /## Comment/); // approve downgraded
});

test('4 scopes (commits merge-base/direct, staged incl. unborn HEAD, unstaged, working incl. untracked), renames/deletes, binary, >1 MiB, and external symlink canary', async (t) => {
  const root = makeTempDir('difffox-scopes-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Unborn HEAD staged test.
  const unbornDir = join(root, 'unborn');
  mkdirSync(unbornDir, { recursive: true });
  const uGit = initRepo(unbornDir);
  writeFileSync(join(unbornDir, 'first.ts'), 'export const first = 1;\n');
  uGit('add', 'first.ts');
  const uReg = createLocalRepoRegistry([unbornDir]);
  const uModel = await loadLocalGitReview(uReg.get(uReg.listPublic()[0].repoId), { scopeMode: 'staged' });
  assert.equal(uModel.metadata.localGit.unbornHead, true);
  assert.equal(uModel.files.length, 1);

  // Full multi-scope repo with canary outside repo.
  const canaryFile = join(root, 'outside-secret.ts');
  writeFileSync(canaryFile, 'export const SECRET = "CANARY_OUTSIDE_SYMLINK_LEAK";\n');

  const repoDir = join(root, 'multi');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  const git = initRepo(repoDir, 'main');
  writeFileSync(join(repoDir, 'src/old.ts'), 'export function keep() { return 1; }\n');
  writeFileSync(join(repoDir, 'src/del.ts'), 'export function gone() { return 2; }\n');
  commitAll(git, 'base');

  git('checkout', '-qb', 'feat');
  git('mv', 'src/old.ts', 'src/renamed.ts');
  git('rm', '-q', 'src/del.ts');
  writeFileSync(join(repoDir, 'src/new.ts'), 'export const added = 3;\n');
  commitAll(git, 'feat commit');

  // Upstream commit on main (for merge-base vs direct comparison).
  git('checkout', '-q', 'main');
  writeFileSync(join(repoDir, 'src/upstream.ts'), 'export const upstream = 99;\n');
  commitAll(git, 'upstream');
  git('checkout', '-q', 'feat');

  // Staged, unstaged, untracked, binary, >1 MiB, internal & external symlink.
  writeFileSync(join(repoDir, 'src/staged.ts'), 'export const s = 1;\n');
  git('add', 'src/staged.ts');
  writeFileSync(join(repoDir, 'src/new.ts'), 'export const added = 4;\n');
  writeFileSync(join(repoDir, 'src/untracked.ts'), 'export const u = 5;\n');
  writeFileSync(join(repoDir, 'src/blob.bin'), Buffer.from([0x41, 0x00, 0x42]));
  writeFileSync(join(repoDir, 'src/huge.ts'), 'export const h = "' + 'x'.repeat(1024 * 1024 + 32) + '";\n');
  symlinkSync(canaryFile, join(repoDir, 'src/ext-link.ts'));
  symlinkSync(join(repoDir, 'src/new.ts'), join(repoDir, 'src/int-link.ts'));

  const reg = createLocalRepoRegistry([repoDir]);
  const entry = reg.get(reg.listPublic()[0].repoId);

  // Commits: merge-base excludes upstream.ts; direct includes it.
  const commitsMb = await loadLocalGitReview(entry, { scopeMode: 'commits', baseRef: 'main', headRef: 'HEAD', direct: false });
  assert.equal(commitsMb.files.some((f) => f.path === 'src/upstream.ts'), false);
  assert.ok(commitsMb.metadata.localGit.coverage.analyzed.some((a) => a.previousPath === 'src/old.ts' && a.path === 'src/renamed.ts'));
  assert.ok(commitsMb.metadata.localGit.coverage.analyzed.some((a) => a.path === 'src/del.ts' && a.status === 'deleted'));

  const commitsDirect = await loadLocalGitReview(entry, { scopeMode: 'commits', baseRef: 'main', headRef: 'HEAD', direct: true });
  assert.equal(commitsDirect.files.some((f) => f.path === 'src/upstream.ts'), true);

  // Staged only contains src/staged.ts.
  const staged = await loadLocalGitReview(entry, { scopeMode: 'staged' });
  assert.deepEqual(staged.files.map((f) => f.path), ['src/staged.ts']);
  assert.ok(staged.metadata.localGit.buckets.untracked >= 5);

  // Working WITHOUT includeUntracked leaves untracked files out of scope.
  const workNoU = await loadLocalGitReview(entry, { scopeMode: 'working', includeUntracked: false });
  assert.equal(workNoU.files.some((f) => f.path === 'src/untracked.ts'), false);

  // Working WITH includeUntracked classifies binary, huge, ext-link, int-link properly & never leaks canary.
  const workU = await loadLocalGitReview(entry, { scopeMode: 'working', includeUntracked: true });
  const serialized = JSON.stringify(workU);
  assert.equal(serialized.includes('CANARY_OUTSIDE_SYMLINK_LEAK'), false);
  assert.equal(serialized.includes(root), false);
  assert.ok(workU.metadata.localGit.coverage.skipped.some((s) => s.path === 'src/blob.bin' && s.reason === 'binary'));
  assert.ok(workU.metadata.localGit.coverage.unverified.some((u) => u.path === 'src/huge.ts' && u.reason === 'file_too_large'));
  assert.ok(workU.metadata.localGit.coverage.unverified.some((u) => u.path === 'src/ext-link.ts' && u.reason === 'symlink_outside_repo'));
  assert.ok(workU.metadata.localGit.coverage.unverified.some((u) => u.path === 'src/int-link.ts' && u.reason === 'symlink'));
  assert.equal(canApprove(workU, ...Object.values(makeReadyReview(workU))), false);

  // no_diff with out-of-scope buckets.
  await assert.rejects(
    () => loadLocalGitReview(entry, { scopeMode: 'commits', baseRef: 'HEAD', headRef: 'HEAD' }),
    (err) => err.code === 'no_diff' && err.details?.buckets?.staged === 1,
  );
});

test('staged file reverted back to HEAD and real merge index conflict (stages 1/2/3)', async (t) => {
  const root = makeTempDir('difffox-conflict-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Staged then reverted in working tree (HEAD === Working !== Index).
  const revRepo = join(root, 'reverted');
  mkdirSync(join(revRepo, 'src'), { recursive: true });
  const rGit = initRepo(revRepo);
  writeFileSync(join(revRepo, 'src/a.ts'), 'export const val = 1;\n');
  commitAll(rGit, 'base');

  writeFileSync(join(revRepo, 'src/a.ts'), 'export const val = 2;\n');
  rGit('add', 'src/a.ts');
  writeFileSync(join(revRepo, 'src/a.ts'), 'export const val = 1;\n');

  const rReg = createLocalRepoRegistry([revRepo]);
  const rEntry = rReg.get(rReg.listPublic()[0].repoId);
  const staged = await loadLocalGitReview(rEntry, { scopeMode: 'staged' });
  assert.match(staged.files[0].current, /val = 2/);
  const unstaged = await loadLocalGitReview(rEntry, { scopeMode: 'unstaged' });
  assert.match(unstaged.files[0].old, /val = 2/);
  assert.match(unstaged.files[0].current, /val = 1/);
  const working = await loadLocalGitReview(rEntry, { scopeMode: 'working' });
  assert.equal(working.metadata.localGit.buckets.staged, 1);
  assert.equal(working.metadata.localGit.buckets.unstaged, 1);
  assert.ok(
    working.metadata.localGit.coverage.unverified.some(
      (u) => u.path === 'src/a.ts' && u.reason === 'staged_reverted_in_working',
    ),
  );
  const rReady = makeReadyReview(working);
  assert.equal(canApprove(working, rReady.rows, rReady.review), false);
  const rMd = markdown(working, rReady.rows, rReady.review, 'approve', '', findings(working, { lang: 'en' }), { lang: 'en' });
  assert.match(rMd, /staged then reverted to HEAD/);
  assert.match(rMd, /## Comment/);

  // 2. Real merge conflict (index stages 1/2/3) + non-conflicting file still analyzed.
  const confRepo = join(root, 'conflict');
  mkdirSync(join(confRepo, 'src'), { recursive: true });
  const cGit = initRepo(confRepo, 'main');
  writeFileSync(join(confRepo, 'src/both.ts'), 'export const x = 0;\n');
  writeFileSync(join(confRepo, 'src/ok.ts'), 'export const ok = 1;\n');
  commitAll(cGit, 'base');

  cGit('checkout', '-qb', 'branch-b');
  writeFileSync(join(confRepo, 'src/both.ts'), 'export const x = 2;\n');
  commitAll(cGit, 'theirs');

  cGit('checkout', '-q', 'main');
  writeFileSync(join(confRepo, 'src/both.ts'), 'export const x = 1;\n');
  commitAll(cGit, 'ours');

  let mergeFailed = false;
  try {
    cGit('merge', 'branch-b');
  } catch {
    mergeFailed = true;
  }
  assert.equal(mergeFailed, true);
  writeFileSync(join(confRepo, 'src/ok.ts'), 'export const ok = 2;\n');

  const cReg = createLocalRepoRegistry([confRepo]);
  const cModel = await loadLocalGitReview(cReg.get(cReg.listPublic()[0].repoId), { scopeMode: 'working' });
  const conflictItem = cModel.metadata.localGit.coverage.unverified.find(
    (u) => u.path === 'src/both.ts' && u.reason === 'index_conflict',
  );
  assert.ok(conflictItem, 'Expected index_conflict entry for src/both.ts');
  assert.deepEqual(conflictItem.stages, [1, 2, 3]);
  assert.ok(cModel.files.some((f) => f.path === 'src/ok.ts'));

  const cReady = makeReadyReview(cModel);
  assert.equal(canApprove(cModel, cReady.rows, cReady.review), false);
  cReady.review.revokedScope.revokedPaths = ['src/both.ts'];
  const cMd = markdown(cModel, cReady.rows, cReady.review, 'comment', '', findings(cModel, { lang: 'en' }), { lang: 'en' });
  assert.match(cMd, /\\?\[Masked path\\?\]/);
  assert.equal(cMd.includes('src/both.ts'), false);
  const cJson = portable(cModel, cReady.review, assess(cModel, cReady.rows, cReady.review), true);
  assert.equal(JSON.stringify(cJson).includes('src/both.ts'), false);
});

test('POSIX owner execute bit 0o100 (create_ce_mode): 0o644->0o755, 0o755->0o655, 0o644->0o655 cross-checked with Git, and mode_unverifiable', { skip: process.platform === 'win32' }, async (t) => {
  const root = makeTempDir('difffox-mode-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repoDir = join(root, 'modes');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  const git = initRepo(repoDir);
  writeFileSync(join(repoDir, 'src/exec.sh'), '#!/bin/sh\necho hi\n');
  chmodSync(join(repoDir, 'src/exec.sh'), 0o755);
  writeFileSync(join(repoDir, 'src/plain.ts'), 'export const price = () => 10;\n');
  chmodSync(join(repoDir, 'src/plain.ts'), 0o644);
  commitAll(git, 'base');

  const hooks = { unverifiable: false, isModeUnverifiable: () => hooks.unverifiable };
  const bridge = await startBridge({ repos: [repoDir], localGitTestHooks: hooks });
  t.after(bridge.close);
  const st = await fetchLocalGitStatus(bridge.clientOpts());
  const repoId = st.repos[0].repoId;

  // --- Case A (PLAN v4 #1): 0o755 -> 0o655 (owner execute bit removed, content unchanged) ---
  chmodSync(join(repoDir, 'src/exec.sh'), 0o655);
  const gitRaw755to655 = git('diff', '--raw', 'HEAD').toString('utf8');
  assert.match(gitRaw755to655, /:100755 100644 .*\tsrc\/exec\.sh/);

  const unstaged755 = (await loadLocalGitSession({ repoId, scopeMode: 'unstaged' }, bridge.clientOpts())).model;
  assert.ok(
    unstaged755.metadata.localGit.modeChanges.some(
      (mc) => mc.path === 'src/exec.sh' && mc.oldMode === '100755' && mc.newMode === '100644',
    ),
  );
  const working755 = (await loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts())).model;
  assert.ok(
    working755.metadata.localGit.modeChanges.some(
      (mc) => mc.path === 'src/exec.sh' && mc.oldMode === '100755' && mc.newMode === '100644',
    ),
  );
  assert.match(formatLocalGitScopeLine(working755.metadata.localGit, 'en'), /1 mode-only/);
  assert.match(formatLocalGitScopeLine(working755.metadata.localGit, 'vi'), /1 chỉ đổi quyền/);
  const md755 = markdown(working755, checklist(working755, ''), makeReadyReview(working755, '').review, 'comment', '', [], { lang: 'en' });
  assert.match(md755, /100755 → 100644/);
  const r755Before = makeReadyReview(working755, '');
  const json755Before = portable(working755, r755Before.review, assess(working755, r755Before.rows, r755Before.review), true);
  assert.ok(
    json755Before.metadata.localGit.modeChanges.some(
      (mc) => mc.path === 'src/exec.sh' && mc.oldMode === '100755' && mc.newMode === '100644',
    ),
  );
  await assert.rejects(
    () => loadLocalGitSession({ repoId, scopeMode: 'staged' }, bridge.clientOpts()),
    (err) => err.code === 'no_diff',
  );

  // Restore 0o755, open a READY session with a text edit on src/plain.ts, then chmod 0o655 src/exec.sh without manual Check.
  chmodSync(join(repoDir, 'src/exec.sh'), 0o755);
  writeFileSync(join(repoDir, 'src/plain.ts'), 'export const price = () => 20;\n');
  const readyModel755 = (await loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts())).model;
  const r755 = makeReadyReview(readyModel755, '[REQ-01] Return 20 [price]');
  assert.equal(canApprove(readyModel755, r755.rows, r755.review), true);

  chmodSync(join(repoDir, 'src/exec.sh'), 0o655);
  const check755 = await verifyLocalGitSessionFreshness(readyModel755, r755.review, bridge.clientOpts());
  assert.equal(check755.verified, false);
  assert.equal(check755.status, 'source_changed');
  assert.ok(check755.changedParts.includes('working_tree_mode'));
  assert.equal(r755.review.confirm, false);
  assert.equal(r755.review.notes[0].text, 'Keep this reviewer note!');
  assert.equal(canApprove(readyModel755, r755.rows, r755.review), false);
  const staleMd755 = markdown(readyModel755, r755.rows, r755.review, 'approve', '', findings(readyModel755, { lang: 'en' }), { lang: 'en' });
  assert.match(staleMd755, /## Comment/);
  assert.match(staleMd755, /source\\?_changed/);
  assert.match(staleMd755, /working\\?_tree\\?_mode/);
  const staleJson755 = portable(readyModel755, r755.review, assess(readyModel755, r755.rows, r755.review), true);
  assert.equal(staleJson755.metadata.localGit.exportedFreshness.status, 'source_changed');
  assert.equal(staleJson755.session.decisions.localGitFreshness.status, 'source_changed');
  const reimported755 = importSession(staleJson755);
  assert.equal(isLocalGitFreshnessBlocked(reimported755.model, reimported755.review), true);
  assert.equal(canApprove(reimported755.model, r755.rows, reimported755.review), false);

  // --- Case B (PLAN v4 #2): 0o644 -> 0o655 (ONLY group/other execute bits added, content unchanged) ---
  chmodSync(join(repoDir, 'src/exec.sh'), 0o755);
  commitAll(git, 'commit plain 20');
  chmodSync(join(repoDir, 'src/plain.ts'), 0o655);
  const gitRaw644to655 = git('diff', '--raw', 'HEAD').toString('utf8');
  assert.equal(gitRaw644to655.trim(), '', 'Git must report NO mode change for 0o644 -> 0o655');

  // DiffFox must NOT report a false mode change or no_diff override.
  await assert.rejects(
    () => loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts()),
    (err) => err.code === 'no_diff',
  );
  // Open a real diff while plain.ts is 0o644, then chmod 0o655 -> automatic freshness check MUST stay verified!
  chmodSync(join(repoDir, 'src/plain.ts'), 0o644);
  writeFileSync(join(repoDir, 'src/other.ts'), 'export const other = 1;\n');
  git('add', 'src/other.ts');
  const m644 = (await loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts())).model;
  assert.equal(m644.metadata.localGit.modeChanges.length, 0);
  assert.equal(formatLocalGitScopeLine(m644.metadata.localGit, 'en').includes('mode-only'), false);
  const r644 = makeReadyReview(m644, '[REQ-01] Add other [other]');
  chmodSync(join(repoDir, 'src/plain.ts'), 0o655);
  const check644 = await verifyLocalGitSessionFreshness(m644, r644.review, bridge.clientOpts());
  assert.equal(check644.verified, true);
  assert.equal(check644.status, 'verified');
  assert.equal(canApprove(m644, r644.rows, r644.review), true);
  const md644 = markdown(m644, r644.rows, r644.review, 'comment', '', [], { lang: 'en' });
  assert.equal(md644.includes('100644 → 100755'), false);
  const json644 = portable(m644, r644.review, assess(m644, r644.rows, r644.review), true);
  assert.equal(json644.metadata.localGit.modeChanges.length, 0);

  // --- Case C: 0o644 -> 0o755 before & after git add, plus simulated mode_unverifiable ---
  chmodSync(join(repoDir, 'src/plain.ts'), 0o755);
  const m755BeforeAdd = (await loadLocalGitSession({ repoId, scopeMode: 'unstaged' }, bridge.clientOpts())).model;
  assert.ok(m755BeforeAdd.metadata.localGit.modeChanges.some((mc) => mc.path === 'src/plain.ts' && mc.oldMode === '100644' && mc.newMode === '100755'));
  git('add', 'src/plain.ts');
  const m755AfterAdd = (await loadLocalGitSession({ repoId, scopeMode: 'staged' }, bridge.clientOpts())).model;
  assert.ok(m755AfterAdd.metadata.localGit.modeChanges.some((mc) => mc.path === 'src/plain.ts' && mc.oldMode === '100644' && mc.newMode === '100755'));

  hooks.unverifiable = true;
  const mUnver = (await loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts())).model;
  assert.ok(mUnver.metadata.localGit.coverage.unverified.some((u) => u.reason === 'mode_unverifiable'));
  assert.equal(canApprove(mUnver, ...Object.values(makeReadyReview(mUnver))), false);
});

test('drift guard T1->T2 (409), same-length post-open content edit, offline, cancelled check, abort & retry', async (t) => {
  const root = makeTempDir('difffox-drift-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, 'repo');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  const git = initRepo(repoDir);
  writeFileSync(join(repoDir, 'src/a.ts'), 'export function price() { return 10; }\n');
  commitAll(git, 'base');
  writeFileSync(join(repoDir, 'src/a.ts'), 'export function price() { return 20; }\n');

  let mutateOnT1 = false;
  const hooks = {
    onAfterT1: () => {
      if (mutateOnT1) {
        mutateOnT1 = false;
        writeFileSync(join(repoDir, 'src/a.ts'), 'export function price() { return 25; }\n');
      }
    },
  };
  const bridge = await startBridge({ repos: [repoDir], localGitTestHooks: hooks });
  t.after(bridge.close);
  const st = await fetchLocalGitStatus(bridge.clientOpts());
  const repoId = st.repos[0].repoId;

  // 1. T1 -> T2 drift returns HTTP 409 source_changed.
  mutateOnT1 = true;
  await assert.rejects(
    () => loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts()),
    (err) => err.status === 409 && err.code === 'source_changed',
  );

  // 2. Open ready session (return 25), then edit SAME byte length (return 30) while still "modified".
  const loaded = (await loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts())).model;
  const { rows, review } = makeReadyReview(loaded, '[REQ-01] Price [price]');
  assert.equal(canApprove(loaded, rows, review), true);

  writeFileSync(join(repoDir, 'src/a.ts'), 'export function price() { return 30; }\n');
  const drift = await verifyLocalGitSessionFreshness(loaded, review, bridge.clientOpts());
  assert.equal(drift.verified, false);
  assert.equal(drift.status, 'source_changed');
  assert.ok(drift.changedParts.includes('working_tree'));
  assert.equal(review.confirm, false);
  assert.equal(review.notes[0].text, 'Keep this reviewer note!');
  assert.equal(canApprove(loaded, rows, review), false);

  // 3. Offline check preserves notes & blocks ready.
  review.confirm = true;
  const offline = await verifyLocalGitSessionFreshness(loaded, review, {
    baseUrl: 'http://127.0.0.1:1',
    sameOrigin: true,
    fetcher: async () => {
      throw new TypeError('fetch failed');
    },
  });
  assert.equal(offline.verified, false);
  assert.equal(offline.status, 'unverified_offline');
  assert.equal(review.confirm, false);
  assert.equal(review.notes[0].text, 'Keep this reviewer note!');
  assert.equal(canApprove(loaded, rows, review), false);

  // 4. Cancelled check preserves notes & blocks ready.
  review.confirm = true;
  const abortCtrl = new AbortController();
  abortCtrl.abort();
  const cancelled = await verifyLocalGitSessionFreshness(loaded, review, bridge.clientOpts({ signal: abortCtrl.signal }));
  assert.equal(cancelled.verified, false);
  assert.equal(cancelled.status, 'unverified_cancelled');
  assert.equal(review.confirm, false);
  assert.equal(review.notes[0].text, 'Keep this reviewer note!');
  assert.equal(canApprove(loaded, rows, review), false);

  // 4b. Superseded aborted check must NOT overwrite review.confirm or review.localGitFreshness.
  review.confirm = true;
  review.localGitFreshness = { status: 'verified', reason: 'ok', changedParts: [], checkedAt: '2026-01-01T00:00:00.000Z' };
  const supAbort = new AbortController();
  supAbort.abort();
  const superseded = await verifyLocalGitSessionFreshness(loaded, review, bridge.clientOpts({
    signal: supAbort.signal,
    shouldCommit: () => false,
  }));
  assert.equal(superseded.status, 'superseded');
  assert.equal(review.confirm, true);
  assert.equal(review.localGitFreshness.status, 'verified');

  // 5. Abort load & retry succeeds.
  const loadAbort = new AbortController();
  loadAbort.abort();
  await assert.rejects(
    () => loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts({ signal: loadAbort.signal })),
    (err) => err.code === 'aborted',
  );
  const retried = await loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts());
  assert.match(retried.model.files[0].current, /return 30/);
});

test('3-project isolation (including duplicate basenames), EN/VI localization, and start flow', async (t) => {
  const root = makeTempDir('difffox-3proj-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r1 = join(root, 'org1/app');
  const r2 = join(root, 'org2/app');
  const r3 = join(root, 'org3/billing');
  for (const [d, val] of [[r1, 1], [r2, 2], [r3, 3]]) {
    mkdirSync(join(d, 'src'), { recursive: true });
    const g = initRepo(d);
    writeFileSync(join(d, 'src/index.ts'), `export const v = ${val};\n`);
    commitAll(g, 'init');
    writeFileSync(join(d, 'src/index.ts'), `export const v = ${val * 10};\n`);
  }

  const bridge = await startBridge({ repos: [r1, r2, r3] });
  t.after(bridge.close);
  const status = await fetchLocalGitStatus(bridge.clientOpts());
  assert.deepEqual(
    status.repos.map((r) => r.name),
    ['app', 'app (#2)', 'billing'],
  );
  assert.equal(JSON.stringify(status).includes(root), false);

  const models = [];
  for (const repo of status.repos) {
    const res = await loadLocalGitSession({ repoId: repo.repoId, scopeMode: 'working' }, bridge.clientOpts());
    models.push(res.model);
  }
  const keys = models.map((m) => sessionKeys(m));
  assert.equal(new Set(keys.map((k) => k.active)).size, 3);
  assert.ok(keys.every((k) => k.active.startsWith('difffox:v2:localgit:')));

  // Persist distinct notes across all 3 projects.
  const storeMap = new Map();
  const store = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
  };
  for (let i = 0; i < 3; i += 1) {
    store.setItem(
      keys[i].active,
      JSON.stringify({ task: '', notes: [{ location: 'src/index.ts:1', text: `Note #${i + 1}` }], results: {}, links: {}, findings: {}, viewed: [] }),
    );
  }
  for (let i = 0; i < 3; i += 1) {
    const loaded = localReview(models[i], { task: '', notes: [] }, store, keys[i]);
    assert.equal(loaded.notes[0].text, `Note #${i + 1}`);
  }

  // EN default & VI localization with 0 network calls.
  assert.equal(formatSessionIdentity(models[0], null, 'en').sourceTag, '[LOCAL GIT]');
  assert.equal(formatSessionIdentity(models[0], null, 'vi').sourceTag, '[GIT CỤC BỘ]');
  assert.match(formatLocalGitScopeLine(models[0].metadata.localGit, 'en'), /1 changed/);
  assert.match(formatLocalGitScopeLine(models[0].metadata.localGit, 'vi'), /1 thay đổi/);
  assert.match(formatLocalGitError('gitfile_unsupported', 'en'), /Gitfile/i);
  assert.match(formatLocalGitError('gitfile_unsupported', 'vi'), /gitfile/i);

  const flow = createStartFlowController({ initialModel: null, lang: 'en' });
  assert.equal(flow.getState().sourceTab, 'git_local');
  const tok = flow.beginLoad('git_local', 'app');
  flow.failLoad(tok, formatLocalGitError('source_changed', 'en'), 'lg_source_changed');
  const viState = flow.setLocale('vi');
  assert.match(viState.error.message, /T1 → T2/);

  // Verify web/main.js wires renderLocalGitScopeStrip (modeChanges) and automatic freshness check at all 5 conclusion/export points.
  const mainJs = readFileSync('web/main.js', 'utf8');
  assert.match(mainJs, /function renderLocalGitScopeStrip\(/);
  assert.match(mainJs, /lg\.modeChanges\?\.length/);
  assert.match(mainJs, /ev\?\.target\?\.id === 'confirm' && ev\.target\.checked && meta\?\.localGit/);
  const ensureCalls = mainJs.match(/ensureLocalGitFreshBeforeAction\(/g) || [];
  assert.ok(ensureCalls.length >= 6, `Expected automatic freshness check at export/confirm/download/copy/json-out/download-json, got ${ensureCalls.length}`);
  assert.match(mainJs, /case 'download':[\s\S]{0,200}ensureLocalGitFreshBeforeAction/);
  assert.match(mainJs, /case 'copy':[\s\S]{0,200}ensureLocalGitFreshBeforeAction/);
  assert.match(mainJs, /case 'json-out':[\s\S]{0,2500}ensureLocalGitFreshBeforeAction/);
  assert.match(mainJs, /case 'download-json':[\s\S]{0,200}ensureLocalGitFreshBeforeAction/);
});

test('AC-2: core.fileMode=false still tracks Git-recorded mode-only changes in staged, commits, and working while ignoring working-tree chmod', async (t) => {
  const root = makeTempDir('difffox-fm-false-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, 'repo');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  const git = initRepo(repoDir);
  writeFileSync(join(repoDir, 'src/script.sh'), '#!/bin/sh\necho ok\n');
  chmodSync(join(repoDir, 'src/script.sh'), 0o644);
  commitAll(git, 'base');

  // Switch core.fileMode=false and stage an index-only executable bit change.
  git('config', 'core.fileMode', 'false');
  git('update-index', '--chmod=+x', 'src/script.sh');
  const gitCachedRaw = git('diff', '--cached', '--raw').toString('utf8');
  assert.match(gitCachedRaw, /:100644 100755 .*\tsrc\/script\.sh/);

  const bridge = await startBridge({ repos: [repoDir] });
  t.after(bridge.close);
  const st = await fetchLocalGitStatus(bridge.clientOpts());
  const repoId = st.repos[0].repoId;

  // 1. Staged scope detects 100644 -> 100755 across Scope Strip, Markdown, and JSON.
  const staged = (await loadLocalGitSession({ repoId, scopeMode: 'staged' }, bridge.clientOpts())).model;
  assert.equal(staged.metadata.localGit.fileModeTracked, false);
  assert.deepEqual(staged.metadata.localGit.modeChanges, [
    { path: 'src/script.sh', oldMode: '100644', newMode: '100755', bucket: 'staged', contentUnchanged: true },
  ]);
  assert.match(formatLocalGitScopeLine(staged.metadata.localGit, 'en'), /1 mode-only/);
  assert.match(formatLocalGitScopeLine(staged.metadata.localGit, 'vi'), /1 chỉ đổi quyền/);
  const stagedR = makeReadyReview(staged, '');
  const stagedMd = markdown(staged, stagedR.rows, stagedR.review, 'comment', '', [], { lang: 'en' });
  assert.match(stagedMd, /100644 → 100755/);
  assert.match(stagedMd, /commit\/index modes tracked/);
  const stagedJson = portable(staged, stagedR.review, assess(staged, stagedR.rows, stagedR.review), true);
  assert.equal(stagedJson.metadata.localGit.modeChanges.length, 1);
  assert.equal(stagedJson.metadata.localGit.modeChanges[0].bucket, 'staged');

  // 2. Working scope also includes the staged mode change (matching `git diff HEAD`), NOT misclassified as reverted.
  const working = (await loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts())).model;
  assert.equal(working.metadata.localGit.coverage.unverified.length, 0);
  assert.deepEqual(working.metadata.localGit.modeChanges, [
    { path: 'src/script.sh', oldMode: '100644', newMode: '100755', bucket: 'staged', contentUnchanged: true },
  ]);

  // 3. Unstaged scope stays no_diff even if working-tree chmod toggles when core.fileMode=false.
  chmodSync(join(repoDir, 'src/script.sh'), 0o755);
  await assert.rejects(
    () => loadLocalGitSession({ repoId, scopeMode: 'unstaged' }, bridge.clientOpts()),
    (err) => err.code === 'no_diff',
  );
  chmodSync(join(repoDir, 'src/script.sh'), 0o644);
  await assert.rejects(
    () => loadLocalGitSession({ repoId, scopeMode: 'unstaged' }, bridge.clientOpts()),
    (err) => err.code === 'no_diff',
  );

  // 4. Commit the mode-only change and verify `commits` scope detects 100644 -> 100755.
  const baseSha = git('rev-parse', 'HEAD').toString('utf8').trim();
  git('commit', '-qm', 'chmod +x script');
  const commits = (
    await loadLocalGitSession(
      { repoId, scopeMode: 'commits', baseRef: baseSha, headRef: 'HEAD', direct: true },
      bridge.clientOpts(),
    )
  ).model;
  assert.deepEqual(commits.metadata.localGit.modeChanges, [
    { path: 'src/script.sh', oldMode: '100644', newMode: '100755', bucket: 'commits', contentUnchanged: true },
  ]);
  assert.match(formatLocalGitScopeLine(commits.metadata.localGit, 'en'), /1 mode-only/);
  const commitsR = makeReadyReview(commits, '');
  const commitsMd = markdown(commits, commitsR.rows, commitsR.review, 'comment', '', [], { lang: 'vi' });
  assert.match(commitsMd, /100644 → 100755/);
  assert.match(commitsMd, /vẫn theo dõi mode commit\/index/);
  const commitsJson = portable(commits, commitsR.review, assess(commits, commitsR.rows, commitsR.review), true);
  assert.equal(commitsJson.metadata.localGit.modeChanges[0].bucket, 'commits');
});

test('AC-3: detects conversion rule drift via .git/info/attributes and untracked .gitattributes in T1->T2 and post-open freshness check', async (t) => {
  const root = makeTempDir('difffox-conv-drift-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, 'repo');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  const git = initRepo(repoDir);
  writeFileSync(join(repoDir, 'src/a.ts'), 'export function price() { return 10; }\n');
  commitAll(git, 'base');
  writeFileSync(join(repoDir, 'src/a.ts'), 'export function price() { return 20; }\n');

  const infoAttrPath = join(repoDir, '.git/info/attributes');
  mkdirSync(join(repoDir, '.git/info'), { recursive: true });

  let injectAttrOnT1 = false;
  const hooks = {
    onAfterT1: () => {
      if (injectAttrOnT1) {
        injectAttrOnT1 = false;
        writeFileSync(infoAttrPath, '*.ts filter=trap\n');
      }
    },
  };
  const bridge = await startBridge({ repos: [repoDir], localGitTestHooks: hooks });
  t.after(bridge.close);
  const st = await fetchLocalGitStatus(bridge.clientOpts());
  const repoId = st.repos[0].repoId;

  // Case A: Post-open .git/info/attributes change while HEAD, index, and working-tree bytes stay identical.
  for (const mode of ['working', 'unstaged']) {
    if (existsSync(infoAttrPath)) rmSync(infoAttrPath);
    const loaded = (await loadLocalGitSession({ repoId, scopeMode: mode }, bridge.clientOpts())).model;
    const { rows, review } = makeReadyReview(loaded, '[REQ-01] Price [price]');
    assert.equal(canApprove(loaded, rows, review), true);

    writeFileSync(infoAttrPath, '*.ts filter=trap\n');
    const check = await verifyLocalGitSessionFreshness(loaded, review, bridge.clientOpts());
    assert.equal(check.verified, false);
    assert.equal(check.status, 'source_changed');
    assert.ok(check.changedParts.includes('conversion_rules'), `Expected conversion_rules in ${check.changedParts}`);
    assert.equal(review.confirm, false);
    assert.equal(review.notes[0].text, 'Keep this reviewer note!');
    assert.equal(canApprove(loaded, rows, review), false);

    const md = markdown(loaded, rows, review, 'approve', '', findings(loaded, { lang: 'en' }), { lang: 'en' });
    assert.match(md, /## Comment/);
    assert.match(md, /source\\?_changed/);
    assert.match(md, /conversion\\?_rules/);

    const exported = portable(loaded, review, assess(loaded, rows, review), true);
    assert.equal(exported.metadata.localGit.exportedFreshness.status, 'source_changed');
    assert.equal(exported.session.decisions.localGitFreshness.status, 'source_changed');
    assert.ok(exported.session.decisions.localGitFreshness.changedParts.includes('conversion_rules'));
    const reimported = importSession(exported);
    assert.equal(isLocalGitFreshnessBlocked(reimported.model, reimported.review), true);
    assert.equal(canApprove(reimported.model, rows, reimported.review), false);
  }

  // Case B: T1 -> T2 drift via .git/info/attributes returns HTTP 409 source_changed with conversion_rules.
  rmSync(infoAttrPath);
  injectAttrOnT1 = true;
  await assert.rejects(
    () => loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts()),
    (err) =>
      err.status === 409 &&
      err.code === 'source_changed' &&
      Array.isArray(err.details?.changedParts) &&
      err.details.changedParts.includes('conversion_rules'),
  );
  rmSync(infoAttrPath);

  // Case C: Untracked .gitattributes change after open triggers source_changed (conversion_rules).
  const loadedC = (await loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts())).model;
  const rC = makeReadyReview(loadedC, '[REQ-01] Price [price]');
  assert.equal(canApprove(loadedC, rC.rows, rC.review), true);
  writeFileSync(join(repoDir, '.gitattributes'), '*.ts working-tree-encoding=UTF-16\n');
  const checkC = await verifyLocalGitSessionFreshness(loadedC, rC.review, bridge.clientOpts());
  assert.equal(checkC.verified, false);
  assert.equal(checkC.status, 'source_changed');
  assert.ok(checkC.changedParts.includes('conversion_rules'));
  assert.equal(rC.review.confirm, false);
  assert.equal(rC.review.notes[0].text, 'Keep this reviewer note!');
  assert.equal(canApprove(loadedC, rC.rows, rC.review), false);
});

test('AC-3: git check-attr handles quoted paths with spaces, [attr] macros, and fail-closed unreadable/oversized/symlinked attribute sources without running filters', async (t) => {
  const root = makeTempDir('difffox-attr-adv-');
  const repoDir = join(root, 'repo');
  const infoAttrPath = join(repoDir, '.git/info/attributes');
  const rootAttrPath = join(repoDir, '.gitattributes');
  const outsideCanary = join(root, 'outside-attr.txt');
  const marker = join(root, 'filter-ran.txt');
  t.after(() => {
    try {
      chmodSync(infoAttrPath, 0o644);
    } catch {}
    rmSync(root, { recursive: true, force: true });
  });

  writeFileSync(outsideCanary, '*.ts filter=trap\nCANARY_ATTR_SECRET\n');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  const git = initRepo(repoDir);
  writeFileSync(join(repoDir, 'src/my file.ts'), 'export function price() { return 10; }\n');
  commitAll(git, 'base');

  git('config', 'filter.trap.clean', `sh -c "echo RAN > '${marker}'; cat"`);
  git('config', 'filter.trap.process', `sh -c "echo RAN > '${marker}'; cat"`);
  git('config', 'filter.trap.required', 'true');
  writeFileSync(join(repoDir, 'src/my file.ts'), 'export function price() { return 20; }\n');
  mkdirSync(join(repoDir, '.git/info'), { recursive: true });

  const bridge = await startBridge({ repos: [repoDir] });
  t.after(bridge.close);
  const st = await fetchLocalGitStatus(bridge.clientOpts());
  const repoId = st.repos[0].repoId;

  const assertPostOpenDriftLocks = async (label, mutateFn) => {
    if (existsSync(rootAttrPath)) rmSync(rootAttrPath, { force: true });
    if (existsSync(infoAttrPath)) {
      try {
        chmodSync(infoAttrPath, 0o644);
      } catch {}
      rmSync(infoAttrPath, { force: true });
    }
    const readyModel = (await loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts())).model;
    const { rows, review } = makeReadyReview(readyModel, '[REQ-01] Price [price]');
    assert.equal(canApprove(readyModel, rows, review), true, `${label}: expected ready before drift`);

    mutateFn();
    const check = await verifyLocalGitSessionFreshness(readyModel, review, bridge.clientOpts());
    assert.equal(check.verified, false, `${label}: expected check.verified === false`);
    assert.equal(check.status, 'source_changed', `${label}: expected source_changed`);
    assert.ok(check.changedParts.includes('conversion_rules'), `${label}: expected conversion_rules in ${check.changedParts}`);
    assert.equal(review.confirm, false, `${label}: confirm must reset to false`);
    assert.equal(review.notes[0].text, 'Keep this reviewer note!', `${label}: note must be preserved`);
    assert.equal(canApprove(readyModel, rows, review), false, `${label}: ready must be locked`);
    const md = markdown(readyModel, rows, review, 'approve', '', findings(readyModel, { lang: 'en' }), { lang: 'en' });
    assert.match(md, /## Comment/);
    assert.match(md, /source\\?_changed/);
    assert.match(md, /conversion\\?_rules/);
    const json = portable(readyModel, review, assess(readyModel, rows, review), true);
    assert.equal(json.metadata.localGit.exportedFreshness.status, 'source_changed');
    assert.equal(json.session.decisions.localGitFreshness.status, 'source_changed');
    assert.equal(existsSync(marker), false, `${label}: filter trap must NEVER execute`);
  };

  // 1. Quoted path with spaces (before open & after open).
  writeFileSync(rootAttrPath, '"src/my file.ts" filter=trap\n');
  const quotedBefore = (await loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts())).model;
  assert.ok(
    quotedBefore.metadata.localGit.coverage.unverified.some(
      (u) => u.path === 'src/my file.ts' && u.reason === 'content_conversion_unverified_raw_bytes',
    ),
  );
  assert.ok(quotedBefore.metadata.localGit.rawByteComparison.rulesDetected.includes('filter=trap'));
  assert.equal(isLocalGitScopeIncomplete(quotedBefore), true);
  assert.equal(canApprove(quotedBefore, ...Object.values(makeReadyReview(quotedBefore))), false);
  const quotedMd = markdown(quotedBefore, ...Object.values(makeReadyReview(quotedBefore)), 'approve', '', [], { lang: 'en' });
  assert.match(quotedMd, /## Comment/);
  assert.match(quotedMd, /RAW-BYTE COMPARISON/);
  const quotedJson = portable(quotedBefore, makeReadyReview(quotedBefore).review, assess(quotedBefore, ...Object.values(makeReadyReview(quotedBefore))), true);
  assert.equal(quotedJson.metadata.localGit.incompleteScope, true);
  assert.equal(existsSync(marker), false);

  await assertPostOpenDriftLocks('quoted-path-after-open', () => {
    writeFileSync(infoAttrPath, '"src/my file.ts" filter=trap\n');
  });

  // 2. [attr] macro containing filter=trap eol=lf (before open & after open).
  rmSync(infoAttrPath, { force: true });
  writeFileSync(rootAttrPath, '[attr]myconv filter=trap eol=lf\n*.ts myconv\n');
  const macroBefore = (await loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts())).model;
  assert.ok(
    macroBefore.metadata.localGit.coverage.unverified.some(
      (u) => u.path === 'src/my file.ts' && u.reason === 'content_conversion_unverified_raw_bytes',
    ),
  );
  assert.ok(macroBefore.metadata.localGit.rawByteComparison.rulesDetected.includes('filter=trap'));
  assert.ok(macroBefore.metadata.localGit.rawByteComparison.rulesDetected.includes('eol=lf'));
  assert.equal(canApprove(macroBefore, ...Object.values(makeReadyReview(macroBefore))), false);
  const macroMd = markdown(macroBefore, ...Object.values(makeReadyReview(macroBefore)), 'approve', '', [], { lang: 'en' });
  assert.match(macroMd, /## Comment/);
  assert.match(macroMd, /filter=trap/);
  assert.equal(existsSync(marker), false);

  await assertPostOpenDriftLocks('macro-after-open', () => {
    writeFileSync(infoAttrPath, '[attr]myconv filter=trap\n*.ts myconv\n');
  });

  // 3a. Oversized .git/info/attributes (> 128 KiB) fails closed before & after open.
  rmSync(rootAttrPath, { force: true });
  writeFileSync(infoAttrPath, '# ' + 'x'.repeat(130 * 1024) + '\n');
  const bigBefore = (await loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts())).model;
  assert.ok(
    bigBefore.metadata.localGit.coverage.unverified.some(
      (u) => u.path === 'src/my file.ts' && u.reason === 'attributes_unverifiable',
    ),
  );
  assert.equal(isLocalGitScopeIncomplete(bigBefore), true);
  assert.equal(canApprove(bigBefore, ...Object.values(makeReadyReview(bigBefore))), false);
  const bigMd = markdown(bigBefore, ...Object.values(makeReadyReview(bigBefore)), 'approve', '', [], { lang: 'en' });
  assert.match(bigMd, /## Comment/);
  assert.match(bigMd, /unreadable, oversized, or symlinked/);
  const bigJson = portable(bigBefore, makeReadyReview(bigBefore).review, assess(bigBefore, ...Object.values(makeReadyReview(bigBefore))), true);
  assert.equal(bigJson.metadata.localGit.incompleteScope, true);

  await assertPostOpenDriftLocks('oversized-attr-after-open', () => {
    writeFileSync(infoAttrPath, '# ' + 'y'.repeat(130 * 1024) + '\n');
  });

  // 3b. Symlinked .gitattributes pointing outside repo fails closed and never leaks canary.
  rmSync(infoAttrPath, { force: true });
  symlinkSync(outsideCanary, rootAttrPath);
  const symBefore = (await loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts())).model;
  assert.equal(JSON.stringify(symBefore).includes('CANARY_ATTR_SECRET'), false);
  assert.ok(
    symBefore.metadata.localGit.coverage.unverified.some(
      (u) => u.path === 'src/my file.ts' && u.reason === 'attributes_unverifiable',
    ),
  );
  assert.equal(canApprove(symBefore, ...Object.values(makeReadyReview(symBefore))), false);

  await assertPostOpenDriftLocks('symlink-attr-after-open', () => {
    symlinkSync(outsideCanary, rootAttrPath);
  });
  rmSync(rootAttrPath, { force: true });

  // 3c. Unreadable chmod 0o000 .git/info/attributes (POSIX non-root) fails closed before & after open.
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    writeFileSync(infoAttrPath, '*.ts filter=trap\n');
    chmodSync(infoAttrPath, 0o000);
    const permBefore = (await loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts())).model;
    assert.ok(
      permBefore.metadata.localGit.coverage.unverified.some(
        (u) => u.path === 'src/my file.ts' && u.reason === 'attributes_unverifiable',
      ),
    );
    assert.equal(canApprove(permBefore, ...Object.values(makeReadyReview(permBefore))), false);
    chmodSync(infoAttrPath, 0o644);

    await assertPostOpenDriftLocks('chmod0-attr-after-open', () => {
      writeFileSync(infoAttrPath, '*.ts filter=trap\n');
      chmodSync(infoAttrPath, 0o000);
    });
    chmodSync(infoAttrPath, 0o644);
  }
  assert.equal(existsSync(marker), false, 'filter trap must NEVER execute in any attribute edge case');
});

test('AC-3: index-only .gitattributes fallback is validated via cat-file --batch-check + check-attr without running filters', async (t) => {
  const root = makeTempDir('difffox-attr-idx-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const marker = join(root, 'filter-ran.txt');

  // 1. Repo with index-only .gitattributes containing filter=trap eol=lf (absent on disk, no .git/info/attributes).
  const repoDir = join(root, 'repo');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  const git = initRepo(repoDir);
  writeFileSync(join(repoDir, '.gitattributes'), '*.ts filter=trap eol=lf\n');
  writeFileSync(join(repoDir, 'src/a.ts'), 'export function price() { return 10; }\n');
  commitAll(git, 'base');

  // Configure filter trap AFTER commit so git add/commit never invoke it.
  git('config', 'filter.trap.clean', `sh -c "echo RAN > '${marker}'; cat"`);
  git('config', 'filter.trap.process', `sh -c "echo RAN > '${marker}'; cat"`);
  git('config', 'filter.trap.required', 'true');

  // Remove working-tree .gitattributes ONLY (remains in index!) and edit src/a.ts.
  rmSync(join(repoDir, '.gitattributes'));
  writeFileSync(join(repoDir, 'src/a.ts'), 'export function price() { return 20; }\n');

  const bridge = await startBridge({ repos: [repoDir] });
  t.after(bridge.close);
  const st = await fetchLocalGitStatus(bridge.clientOpts());
  const repoId = st.repos[0].repoId;

  for (const mode of ['working', 'unstaged']) {
    const model = (await loadLocalGitSession({ repoId, scopeMode: mode }, bridge.clientOpts())).model;
    assert.ok(
      model.metadata.localGit.coverage.unverified.some(
        (u) => u.path === 'src/a.ts' && u.reason === 'content_conversion_unverified_raw_bytes',
      ),
      `${mode}: expected content_conversion_unverified_raw_bytes from index .gitattributes`,
    );
    assert.equal(model.metadata.localGit.rawByteComparison.active, true);
    assert.ok(model.metadata.localGit.rawByteComparison.rulesDetected.includes('filter=trap'));
    assert.ok(model.metadata.localGit.rawByteComparison.rulesDetected.includes('eol=lf'));
    assert.equal(isLocalGitScopeIncomplete(model), true);
    assert.match(formatLocalGitScopeLine(model.metadata.localGit, 'en'), /1 unverified/);
    const r = makeReadyReview(model, '[REQ-01] Price [price]');
    assert.equal(canApprove(model, r.rows, r.review), false);
    const md = markdown(model, r.rows, r.review, 'approve', '', findings(model, { lang: 'en' }), { lang: 'en' });
    assert.match(md, /## Comment/);
    assert.match(md, /RAW-BYTE COMPARISON/);
    assert.match(md, /filter=trap/);
    const json = portable(model, r.review, assess(model, r.rows, r.review), true);
    assert.equal(json.metadata.localGit.incompleteScope, true);
    assert.equal(existsSync(marker), false, `${mode}: filter trap must NEVER execute`);
  }

  // 2. Post-open fallback: put benign .gitattributes on disk, open ready session, then delete disk file so Git falls back to index.
  writeFileSync(join(repoDir, '.gitattributes'), '# benign override\n');
  const readyModel = (await loadLocalGitSession({ repoId, scopeMode: 'working' }, bridge.clientOpts())).model;
  const rReady = makeReadyReview(readyModel, '[REQ-01] Price [price]');
  // Acknowledge skipped non-source .gitattributes so the session reaches `ready` before fallback drift.
  rReady.review.outside = true;
  assert.equal(canApprove(readyModel, rReady.rows, rReady.review), true);

  rmSync(join(repoDir, '.gitattributes'));
  const check = await verifyLocalGitSessionFreshness(readyModel, rReady.review, bridge.clientOpts());
  assert.equal(check.verified, false);
  assert.equal(check.status, 'source_changed');
  assert.ok(check.changedParts.includes('conversion_rules'), `Expected conversion_rules in ${check.changedParts}`);
  assert.equal(rReady.review.confirm, false);
  assert.equal(rReady.review.notes[0].text, 'Keep this reviewer note!');
  assert.equal(canApprove(readyModel, rReady.rows, rReady.review), false);
  const staleMd = markdown(readyModel, rReady.rows, rReady.review, 'approve', '', findings(readyModel, { lang: 'en' }), { lang: 'en' });
  assert.match(staleMd, /## Comment/);
  assert.match(staleMd, /source\\?_changed/);
  assert.match(staleMd, /conversion\\?_rules/);
  const staleJson = portable(readyModel, rReady.review, assess(readyModel, rReady.rows, rReady.review), true);
  assert.equal(staleJson.metadata.localGit.exportedFreshness.status, 'source_changed');
  assert.equal(staleJson.session.decisions.localGitFreshness.status, 'source_changed');
  assert.equal(existsSync(marker), false);

  // 3. Oversized (> 128 KiB) index-only src/.gitattributes alongside a valid disk root .gitattributes fails closed.
  const repoBig = join(root, 'repo-big-idx');
  mkdirSync(join(repoBig, 'src'), { recursive: true });
  const gitBig = initRepo(repoBig);
  writeFileSync(join(repoBig, '.gitattributes'), '*.md text\n');
  writeFileSync(join(repoBig, 'src/.gitattributes'), '# ' + 'z'.repeat(130 * 1024) + '\n*.ts filter=trap\n');
  writeFileSync(join(repoBig, 'src/a.ts'), 'export function price() { return 1; }\n');
  commitAll(gitBig, 'base');

  rmSync(join(repoBig, 'src/.gitattributes'));
  writeFileSync(join(repoBig, 'src/a.ts'), 'export function price() { return 2; }\n');

  const bridgeBig = await startBridge({ repos: [repoBig] });
  t.after(bridgeBig.close);
  const stBig = await fetchLocalGitStatus(bridgeBig.clientOpts());
  const bigModel = (await loadLocalGitSession({ repoId: stBig.repos[0].repoId, scopeMode: 'working' }, bridgeBig.clientOpts())).model;
  assert.ok(
    bigModel.metadata.localGit.coverage.unverified.some(
      (u) => u.path === 'src/a.ts' && u.reason === 'attributes_unverifiable',
    ),
  );
  const rBig = makeReadyReview(bigModel, '[REQ-01] Price [price]');
  assert.equal(canApprove(bigModel, rBig.rows, rBig.review), false);
  const bigMd = markdown(bigModel, rBig.rows, rBig.review, 'approve', '', [], { lang: 'en' });
  assert.match(bigMd, /## Comment/);
  assert.match(bigMd, /unreadable, oversized, or symlinked/);
  const bigJson = portable(bigModel, rBig.review, assess(bigModel, rBig.rows, rBig.review), true);
  assert.equal(bigJson.metadata.localGit.incompleteScope, true);
  assert.equal(existsSync(marker), false);
});
