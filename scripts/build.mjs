#!/usr/bin/env node
// Deterministic static build for Lecture Shelf.
//
// The build id comes from the real Git HEAD of the working tree. The
// all-zero unborn id is written only when HEAD provably points at a branch
// (refs/heads/*) that does not exist yet. Any other condition - a malformed
// ref, a HEAD naming a missing non-branch ref, or a repository layout that
// cannot be confirmed - fails the build loudly instead of silently
// downgrading to the unborn id.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Explicit deterministic build id used only while the repository is on a
// confirmed unborn branch, before the first commit exists.
export const UNBORN_BUILD_ID = '0'.repeat(40);

const COMMIT_RE = /^[0-9a-f]{40}$/i;
const MAX_REF_DEPTH = 10;
const PER_WORKTREE_REF_PREFIXES = ['refs/bisect/', 'refs/worktree/', 'refs/rewritten/'];

function fail(message) {
  throw new Error(`git error: ${message}`);
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    fail(`cannot read ${file}: ${error?.code ?? error?.message}`);
  }
}

function statIfPresent(file) {
  try {
    return fs.statSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    fail(`cannot inspect ${file}: ${error.code ?? error.message}`);
  }
}

// Subset of git check-ref-format rules, enough to reject nonsense that must
// never be mistaken for "an unborn branch".
function validateRefName(ref) {
  const invalid =
    !ref.startsWith('refs/') ||
    ref.includes('..') ||
    ref.includes('@{') ||
    ref.includes('//') ||
    ref.endsWith('/') ||
    ref.endsWith('.') ||
    ref.split('/').some(
      (part) =>
        part === '' ||
        part.startsWith('.') ||
        part.endsWith('.lock') ||
        /[\x00-\x20~^:?*[\]\\]/.test(part),
    );
  if (invalid) {
    fail(`invalid ref name "${ref}"; unable to determine repository state`);
  }
}

function isPerWorktreeRef(ref) {
  return PER_WORKTREE_REF_PREFIXES.some((prefix) => ref.startsWith(prefix));
}

// Linked worktrees keep shared refs in the common dir recorded here.
// A standalone repo (including a submodule git dir) has no commondir file
// and owns everything itself.
function readCommonDir(gitDir) {
  const commonFile = path.join(gitDir, 'commondir');
  const stat = statIfPresent(commonFile);
  if (stat !== null) {
    if (!stat.isFile()) {
      fail(`malformed commondir entry ${commonFile}: not a file`);
    }
    const content = readText(commonFile).trim();
    if (content === '') {
      fail(`malformed commondir file ${commonFile}: empty`);
    }
    return path.isAbsolute(content) ? content : path.resolve(gitDir, content);
  }
  return gitDir;
}

// Resolves the .git entry (a directory, or the "gitdir:" pointer file used
// by linked worktrees and submodules) into the per-worktree git dir plus
// the common dir that owns the shared refs.
export function resolveGitLayout(gitEntry = path.join(root, '.git')) {
  let gitDir = gitEntry;
  if (statIfPresent(gitEntry)?.isFile()) {
    const content = readText(gitEntry).trim();
    if (!content.startsWith('gitdir:')) {
      fail(`unexpected .git file content "${content}" in ${gitEntry}`);
    }
    const target = content.slice(7).trim();
    if (target === '') {
      fail(`malformed .git file ${gitEntry}: empty gitdir pointer`);
    }
    gitDir = path.isAbsolute(target) ? target : path.resolve(path.dirname(gitEntry), target);
  }
  if (!statIfPresent(gitDir)?.isDirectory()) {
    fail(`cannot read ${gitDir}: git directory is missing`);
  }
  const commonDir = readCommonDir(gitDir);
  if (!statIfPresent(commonDir)?.isDirectory()) {
    fail(`cannot read ${commonDir}: commondir is missing`);
  }
  for (const dir of new Set([gitDir, commonDir])) {
    const head = path.join(dir, 'HEAD');
    if (!statIfPresent(head)?.isFile()) {
      fail(`cannot read ${head}: unable to confirm the repository layout`);
    }
  }
  return { entry: gitEntry, gitDir, commonDir };
}

// Loose refs live per-worktree only in the special namespaces; everything
// else (refs/heads, refs/tags, refs/remotes, ...) lives in the common dir.
function readLooseRefFile(layout, ref) {
  const dir = isPerWorktreeRef(ref) ? layout.gitDir : layout.commonDir;
  const file = path.join(dir, ...ref.split('/'));
  const stat = statIfPresent(file);
  if (stat === null) {
    return null;
  }
  if (!stat.isFile()) {
    fail(`malformed ref path ${file}: not a file`);
  }
  const value = readText(file).trim();
  if (value === '') {
    // Git treats an empty leftover file as a deleted ref.
    return null;
  }
  if (value.startsWith('ref:')) {
    const target = value.slice(4).trim();
    if (target === '') {
      fail(`malformed ref file ${file}: empty symbolic target`);
    }
    return { symbolic: true, ref: target };
  }
  if (!COMMIT_RE.test(value)) {
    fail(`malformed ref file ${file}: "${value}"`);
  }
  return { symbolic: false, commit: value.toLowerCase() };
}

function readPackedRef(layout, ref) {
  const packedPath = path.join(layout.commonDir, 'packed-refs');
  const stat = statIfPresent(packedPath);
  if (stat === null) {
    return null;
  }
  if (!stat.isFile()) {
    fail(`malformed packed-refs ${packedPath}: not a file`);
  }
  let found = null;
  for (const rawLine of readText(packedPath).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#') || line.startsWith('^')) {
      continue; // header, peeled annotation or blank line
    }
    const match = line.match(/^([0-9a-f]{40}) (\S+)$/i);
    if (match === null) {
      fail(`malformed packed-refs line "${rawLine}"`);
    }
    const [, commit, name] = match;
    if (name !== ref) {
      continue;
    }
    const normalized = commit.toLowerCase();
    if (found !== null && found !== normalized) {
      fail(`conflicting packed-refs entries for ${ref}`);
    }
    found = normalized;
  }
  return found;
}

// Resolves symbolic refs to a commit or reports the name of the missing target.
function resolveRefChain(layout, ref) {
  const visited = new Set();
  let current = ref;
  for (let depth = 0; depth <= MAX_REF_DEPTH; depth += 1) {
    validateRefName(current);
    if (visited.has(current)) {
      fail(`symbolic ref cycle at "${current}"`);
    }
    visited.add(current);
    const loose = readLooseRefFile(layout, current);
    if (loose === null) {
      const packedCommit = isPerWorktreeRef(current) ? null : readPackedRef(layout, current);
      return packedCommit === null
        ? { missingRef: current }
        : { commit: packedCommit, source: 'packed' };
    }
    if (!loose.symbolic) {
      return { commit: loose.commit, source: 'loose' };
    }
    current = loose.ref;
  }
  fail(`ref chain starting at "${ref}" is deeper than ${MAX_REF_DEPTH} levels`);
}

// Reads HEAD without spawning git: the environment may forbid git
// subprocesses, and a subprocess failure must never be silently downgraded
// to the unborn id. Accepts a .git entry path or a resolved layout.
export function resolveHead(gitArg = path.join(root, '.git')) {
  const layout = typeof gitArg === 'string' ? resolveGitLayout(gitArg) : gitArg;
  const reftableDir = path.join(layout.commonDir, 'reftable');
  if (statIfPresent(reftableDir) !== null) {
    fail(`unsupported reftable ref storage at ${reftableDir}`);
  }
  const headPath = path.join(layout.gitDir, 'HEAD');
  const head = readText(headPath).trim();
  if (COMMIT_RE.test(head)) {
    return { kind: 'detached', commit: head.toLowerCase() };
  }
  if (!head.startsWith('ref:')) {
    fail(`malformed HEAD "${head}" in ${layout.gitDir}`);
  }
  const headRef = head.slice(4).trim();
  if (headRef === '') {
    fail(`malformed HEAD "${head}" in ${layout.gitDir}: empty ref`);
  }
  validateRefName(headRef);
  const resolved = resolveRefChain(layout, headRef);
  if (resolved.missingRef !== undefined) {
    if (headRef.startsWith('refs/heads/') && resolved.missingRef.startsWith('refs/heads/')) {
      // Confirmed: a legal branch that has no commits yet.
      return { kind: 'unborn', ref: headRef };
    }
    fail(`HEAD names ${headRef}; missing ref ${resolved.missingRef}; unable to determine repository state`);
  }
  return {
    kind: resolved.source === 'packed' ? 'packed-ref' : 'loose-ref',
    commit: resolved.commit,
    ref: headRef,
  };
}

export function computeBuildId(gitArg = path.join(root, '.git')) {
  const head = resolveHead(gitArg);
  return head.kind === 'unborn' ? UNBORN_BUILD_ID : head.commit;
}

function listFiles(dir) {
  const entries = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      entries.push(...listFiles(full));
    } else if (entry.isFile()) {
      entries.push(full);
    }
  }
  return entries.sort();
}

function copyTree(src, dest, base) {
  for (const file of listFiles(src)) {
    const relative = path.relative(base, file);
    const target = path.join(dest, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file, target);
  }
}

// Fixed timestamp keeps two clean builds byte-identical.
const FIXED_TIME = new Date('2026-01-01T00:00:00Z');

function stampTree(dir) {
  for (const file of listFiles(dir)) {
    fs.utimesSync(file, FIXED_TIME, FIXED_TIME);
  }
}

export function build(outDir = path.join(root, 'dist'), gitArg = path.join(root, '.git')) {
  const buildId = computeBuildId(gitArg);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  copyTree(path.join(root, 'public'), path.join(outDir), path.join(root, 'public'));
  copyTree(path.join(root, 'src'), path.join(outDir, 'assets'), path.join(root, 'src'));
  const version = JSON.stringify({ buildId }, null, 2) + '\n';
  fs.writeFileSync(path.join(outDir, 'version.json'), version);
  stampTree(outDir);
  return { buildId, outDir };
}

export function treeHash(dir) {
  const hash = createHash('sha256');
  for (const file of listFiles(dir)) {
    hash.update(path.relative(dir, file).replaceAll(path.sep, '/'));
    hash.update(fs.readFileSync(file));
  }
  return hash.digest('hex');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { buildId, outDir } = build();
    console.log(`build id: ${buildId}`);
    console.log(`output: ${path.relative(root, outDir)}`);
  } catch (error) {
    console.error(String(error?.message ?? error));
    process.exitCode = 1;
  }
}
