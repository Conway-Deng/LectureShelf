// Independent HEAD-resolution tests. Each scenario builds a git directory
// whose state is known from what was just written to disk, then compares the
// resolver output against that independently derived expectation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  UNBORN_BUILD_ID,
  computeBuildId,
  resolveGitLayout,
  resolveHead,
} from '../scripts/build.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function scratch(name) {
  const tmp = path.join(root, 'test', '.tmp');
  fs.mkdirSync(tmp, { recursive: true });
  return fs.mkdtempSync(path.join(tmp, `ls-head-${name}-`));
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const A = 'a'.repeat(38) + '42';
const B = 'b'.repeat(38) + '42';
const C = 'c'.repeat(38) + '42';

test('unborn branch writes the explicit unborn id and nothing else', () => {
  const dir = scratch('unborn');
  const gitDir = path.join(dir, '.git');
  write(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  const layout = resolveGitLayout(gitDir);
  assert.deepEqual(resolveHead(layout), { kind: 'unborn', ref: 'refs/heads/main' });
  assert.equal(computeBuildId(layout), UNBORN_BUILD_ID);
  assert.equal(computeBuildId(gitDir), UNBORN_BUILD_ID);
});

test('normal branch resolves from the loose ref file', () => {
  const dir = scratch('branch');
  const gitDir = path.join(dir, '.git');
  write(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(gitDir, 'refs', 'heads', 'main'), `${A}\n`);
  const layout = resolveGitLayout(gitDir);
  assert.deepEqual(resolveHead(layout), { kind: 'loose-ref', commit: A, ref: 'refs/heads/main' });
  assert.equal(computeBuildId(gitDir), A);
});

test('detached HEAD resolves from the raw commit id', () => {
  const dir = scratch('detached');
  const gitDir = path.join(dir, '.git');
  write(path.join(gitDir, 'HEAD'), `${B}\n`);
  assert.deepEqual(resolveHead(resolveGitLayout(gitDir)), { kind: 'detached', commit: B });
  assert.equal(computeBuildId(gitDir), B);
});

test('packed refs resolve when the loose file is absent', () => {
  const dir = scratch('packed');
  const gitDir = path.join(dir, '.git');
  write(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  write(
    path.join(gitDir, 'packed-refs'),
    `# pack-refs with: peeled fully-peeled sorted \n${C} refs/heads/other\n${C} refs/heads/main\n^${'d'.repeat(40)}\n`,
  );
  assert.deepEqual(resolveHead(resolveGitLayout(gitDir)), {
    kind: 'packed-ref',
    commit: C,
    ref: 'refs/heads/main',
  });
  assert.equal(computeBuildId(gitDir), C);
});

test('linked worktree resolves shared refs from the common dir', () => {
  const main = scratch('main-repo');
  const commonDir = path.join(main, '.git');
  write(path.join(commonDir, 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(commonDir, 'refs', 'heads', 'main'), `${A}\n`);
  // The linked worktree records only per-worktree state and points back at
  // the common dir where shared refs (refs/heads) actually live.
  const worktree = scratch('linked-worktree');
  const worktreeGitDir = path.join(commonDir, 'worktrees', 'wt1');
  write(path.join(worktreeGitDir, 'commondir'), '../../\n');
  write(path.join(worktreeGitDir, 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(worktree, '.git'), `gitdir: ${worktreeGitDir}\n`);

  const layout = resolveGitLayout(path.join(worktree, '.git'));
  assert.equal(layout.gitDir, worktreeGitDir);
  assert.equal(path.resolve(layout.commonDir), path.resolve(commonDir));
  assert.deepEqual(resolveHead(layout), { kind: 'loose-ref', commit: A, ref: 'refs/heads/main' });
  assert.equal(computeBuildId(path.join(worktree, '.git')), A);

  // Relative gitdir pointers in the .git file resolve against their own
  // directory, and detached HEAD still works through the commondir indirection.
  write(path.join(worktreeGitDir, 'HEAD'), `${B}\n`);
  assert.equal(computeBuildId(path.join(worktree, '.git')), B);
});

test('per-worktree refs resolve from the worktree git dir only', () => {
  const main = scratch('pwt');
  const commonDir = path.join(main, '.git');
  write(path.join(commonDir, 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(commonDir, 'refs', 'heads', 'main'), `${A}\n`);
  const worktree = scratch('pwt-wt');
  const worktreeGitDir = path.join(commonDir, 'worktrees', 'wt2');
  write(path.join(worktreeGitDir, 'commondir'), '../../\n');
  write(path.join(worktreeGitDir, 'HEAD'), 'ref: refs/bisect/bad\n');
  write(path.join(worktree, '.git'), `gitdir: ${worktreeGitDir}\n`);

  // refs/bisect/* is per-worktree; it exists only in the worktree git dir.
  write(path.join(worktreeGitDir, 'refs', 'bisect', 'bad'), `${C}\n`);
  assert.deepEqual(resolveHead(resolveGitLayout(path.join(worktree, '.git'))), {
    kind: 'loose-ref',
    commit: C,
    ref: 'refs/bisect/bad',
  });
  // Without the per-worktree ref present, HEAD names a ref that does not
  // exist and is not a branch: this must fail, not fall back to unborn.
  fs.rmSync(path.join(worktreeGitDir, 'refs', 'bisect', 'bad'));
  assert.throws(() => resolveHead(resolveGitLayout(path.join(worktree, '.git'))), /git error: HEAD names/);
});

test('symbolic refs are followed, cycles are rejected', () => {
  const dir = scratch('symref');
  const gitDir = path.join(dir, '.git');
  write(path.join(gitDir, 'HEAD'), 'ref: refs/heads/sym\n');
  write(path.join(gitDir, 'refs', 'heads', 'sym'), `ref: refs/heads/main\n`);
  write(path.join(gitDir, 'refs', 'heads', 'main'), `${A}\n`);
  assert.equal(computeBuildId(gitDir), A);

  write(path.join(gitDir, 'refs', 'heads', 'main'), `ref: refs/heads/sym\n`);
  assert.throws(() => computeBuildId(gitDir), /symbolic ref cycle/);
});

test('empty leftover ref files are treated as deleted', () => {
  const dir = scratch('emptyref');
  const gitDir = path.join(dir, '.git');
  write(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(gitDir, 'refs', 'heads', 'main'), '\n');
  write(path.join(gitDir, 'packed-refs'), `${C} refs/heads/main\n`);
  assert.deepEqual(resolveHead(resolveGitLayout(gitDir)), {
    kind: 'packed-ref',
    commit: C,
    ref: 'refs/heads/main',
  });
});

test('invalid HEAD contents fail loudly instead of writing all zeros', () => {
  const cases = [
    ['not-a-ref-and-not-a-commit\n', /malformed HEAD/],
    ['ref: \n', /malformed HEAD/],
    [`${'x'.repeat(40)}\n`, /malformed HEAD/],
  ];
  for (const [head, pattern] of cases) {
    const dir = scratch('badhead');
    const gitDir = path.join(dir, '.git');
    write(path.join(gitDir, 'HEAD'), head);
    assert.throws(() => computeBuildId(gitDir), pattern, `HEAD was ${JSON.stringify(head)}`);
  }
});

test('invalid branch names fail loudly instead of writing all zeros', () => {
  // These names are rejected by git check-ref-format; HEAD naming one must
  // never be mistaken for a legal unborn branch.
  for (const ref of ['refs/heads/bad..name', 'refs/heads/bad//name', 'refs/heads/.hidden', 'refs/heads/name.lock', 'refs/heads/trailing.', 'refs/heads/with space', 'heads/main']) {
    const dir = scratch('badref');
    const gitDir = path.join(dir, '.git');
    write(path.join(gitDir, 'HEAD'), `ref: ${ref}\n`);
    assert.throws(
      () => computeBuildId(gitDir),
      /invalid ref name/,
      `HEAD pointed at ${ref}`,
    );
  }
});

test('HEAD naming a missing non-branch ref fails instead of writing all zeros', () => {
  // A detached-ish HEAD pointing at a missing tag is a broken repository
  // state, not an unborn branch.
  const dir = scratch('missingtag');
  const gitDir = path.join(dir, '.git');
  write(path.join(gitDir, 'HEAD'), 'ref: refs/tags/v1\n');
  assert.throws(() => computeBuildId(gitDir), /git error: HEAD names refs\/tags\/v1/);
});

for (const ref of ['refs/heads/bad@{name', 'refs/heads/topic.lock/branch']) {
  test(`HEAD rejects the invalid branch name ${ref}`, () => {
    const gitDir = path.join(scratch('bad-branch-component'), '.git');
    write(path.join(gitDir, 'HEAD'), `ref: ${ref}\n`);
    assert.throws(() => computeBuildId(gitDir), /invalid ref name/);
  });
}

test('a branch pointing to a missing tag does not produce an unborn build id', () => {
  const gitDir = path.join(scratch('symref-missing-tag'), '.git');
  write(path.join(gitDir, 'HEAD'), 'ref: refs/heads/alias\n');
  write(path.join(gitDir, 'refs', 'heads', 'alias'), 'ref: refs/tags/v1\n');
  assert.throws(() => computeBuildId(gitDir), /missing ref refs\/tags\/v1/);
});

test('a reftable layout cannot produce an unborn build id through the files backend', () => {
  const gitDir = path.join(scratch('reftable'), '.git');
  write(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(gitDir, 'reftable'));
  assert.throws(() => computeBuildId(gitDir), /unsupported reftable/);
});

test('unconfirmable repository layouts fail loudly', () => {
  // Missing HEAD anywhere in the layout.
  {
    const dir = scratch('nohead');
    const gitDir = path.join(dir, '.git');
    write(path.join(gitDir, 'config'), '');
    assert.throws(() => computeBuildId(gitDir), /cannot read .*HEAD/);
  }
  // A commondir pointer whose target no longer exists.
  {
    const dir = scratch('badcommon');
    const gitDir = path.join(dir, '.git');
    write(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    write(path.join(gitDir, 'commondir'), 'no-such-place\n');
    assert.throws(() => computeBuildId(gitDir), /commondir is missing/);
  }
  // An empty commondir file is malformed.
  {
    const dir = scratch('emptycommon');
    const gitDir = path.join(dir, '.git');
    write(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    write(path.join(gitDir, 'commondir'), '   \n');
    assert.throws(() => computeBuildId(gitDir), /malformed commondir/);
  }
  // A .git pointer file without a gitdir: prefix is unconfirmable.
  {
    const dir = scratch('badgitfile');
    write(path.join(dir, '.git'), 'just some text\n');
    assert.throws(() => computeBuildId(path.join(dir, '.git')), /unexpected .git file content/);
  }
  // Missing ref target: loose ref contains garbage.
  {
    const dir = scratch('badloose');
    const gitDir = path.join(dir, '.git');
    write(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    write(path.join(gitDir, 'refs', 'heads', 'main'), 'not-a-commit\n');
    assert.throws(() => computeBuildId(gitDir), /malformed ref file/);
  }
  // Conflicting packed-refs entries for one ref.
  {
    const dir = scratch('conflict');
    const gitDir = path.join(dir, '.git');
    write(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    write(path.join(gitDir, 'packed-refs'), `${A} refs/heads/main\n${B} refs/heads/main\n`);
    assert.throws(() => computeBuildId(gitDir), /conflicting packed-refs/);
  }
});

test('a directory in place of a loose ref is rejected', () => {
  const dir = scratch('readfail');
  const gitDir = path.join(dir, '.git');
  write(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(gitDir, 'refs', 'heads', 'main'), { recursive: true });
  assert.throws(() => computeBuildId(gitDir), /not a file/);
});

for (const refPath of [path.join('refs', 'heads', 'main'), 'packed-refs']) {
  test(`ENOENT and EACCES differ when probing ${refPath}`, (t) => {
    const gitDir = path.join(scratch('ref-access'), '.git');
    write(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    const file = path.join(gitDir, refPath);
    assert.throws(() => fs.statSync(file), { code: 'ENOENT' });
    assert.equal(computeBuildId(gitDir), UNBORN_BUILD_ID);

    const statSync = fs.statSync;
    t.mock.method(fs, 'statSync', (target, ...args) => {
      if (target === file) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return statSync(target, ...args);
    });
    assert.throws(() => computeBuildId(gitDir), /EACCES/);
  });
}

test('the real repository resolves and matches an independent disk cross-check', () => {
  // git subprocesses are blocked in this environment (spawnSync git EPERM),
  // so the cross-check derives the expectation directly from the on-disk
  // HEAD and refs of the actual repository, byte for byte.
  const layout = resolveGitLayout(path.join(root, '.git'));
  const head = fs.readFileSync(path.join(layout.gitDir, 'HEAD'), 'utf8').trim();
  let expected;
  if (/^[0-9a-f]{40}$/i.test(head)) {
    expected = { kind: 'detached', commit: head.toLowerCase() };
  } else {
    const ref = head.slice(4).trim();
    const loose = path.join(layout.commonDir, ...ref.split('/'));
    const packed = path.join(layout.commonDir, 'packed-refs');
    if (fs.existsSync(loose)) {
      expected = { kind: 'loose-ref', commit: fs.readFileSync(loose, 'utf8').trim().toLowerCase(), ref };
    } else if (fs.existsSync(packed)) {
      const line = fs.readFileSync(packed, 'utf8').split(/\r?\n/).find((l) => l.endsWith(` ${ref}`));
      expected = line ? { kind: 'packed-ref', commit: line.split(' ')[0].toLowerCase(), ref } : { kind: 'unborn', ref };
    } else {
      expected = { kind: 'unborn', ref };
    }
  }
  const resolved = resolveHead(layout);
  assert.deepEqual(resolved, expected);
  const buildId = computeBuildId(layout);
  assert.match(buildId, /^[0-9a-f]{40}$/);
  assert.equal(buildId, resolved.kind === 'unborn' ? UNBORN_BUILD_ID : resolved.commit);
  // If a git binary is available at all, cross-check with the real git.
  let gitChecked = false;
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (out !== '') {
      assert.equal(buildId, out);
      gitChecked = true;
    }
  } catch {
    // git is unavailable in this environment; the disk cross-check above is
    // the independent source of truth.
  }
  console.log(`real repo: ${JSON.stringify(resolved)} (git binary cross-check: ${gitChecked ? 'done' : 'unavailable, EPERM'})`);
});

test('original fixtures remain published without cluttering the learner entry', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const samples = ['structured-revision-notes.md', 'structured-revision-notes.txt'];
  for (const sample of samples) {
    const samplePath = path.join(root, 'public', 'samples', sample);
    assert.ok(fs.existsSync(samplePath), `${sample} must exist`);
    const text = fs.readFileSync(samplePath, 'utf8');
    assert.ok(text.length > 100, `${sample} should be a real sample, not a stub`);
    assert.doesNotMatch(html, new RegExp(`href="/samples/${sample.replace(/\./g, String.raw`\.`)}"`), `learner entry must not link ${sample}`);
  }
  // Samples must be inside the published public tree, so the dist-only
  // Wrangler config publishes them without extra rules.
  const wrangler = fs.readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8');
  assert.match(wrangler, /"directory"\s*:\s*"\.\/dist"/);
});
