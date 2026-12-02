// Minimal localhost static server for dist/ smoke checks.
// No external dependencies; usage: node scripts/serve-dist.mjs [port]
//
// The server only serves regular files inside the resolved dist root.
// Every rejected request - unknown file, bad encoding, traversal or a
// symlink/junction that leaves the root - gets the same fixed 404 body,
// so responses never reveal system errors or worktree paths.
import { createServer } from 'node:http';
import { readFile, realpath, stat as statFile } from 'node:fs/promises';
import { extname, isAbsolute as pathIsAbsolute, join, relative as pathRelative, resolve as pathResolve, sep as pathSep } from 'node:path';
import { fileURLToPath } from 'node:url';

const NOT_FOUND = 'Not Found\n';
const SERVER_ERROR = 'Server Error\n';
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
};

// Lexical checks run before any filesystem access. Path semantics here are
// POSIX URL paths, independent of the host platform.
export function decodeUrlPath(rawUrl) {
  const url = new URL(rawUrl, 'http://localhost/');
  if (
    url.protocol !== 'http:' ||
    url.username !== '' ||
    url.password !== '' ||
    // Only origin-form requests (or absolute-form addressed to this
    // server) are accepted; any other host is rejected up front.
    url.hostname !== 'localhost'
  ) {
    return { ok: false };
  }
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return { ok: false };
  }
  if (
    !pathname.startsWith('/') ||
    pathname.includes('\0') ||
    pathname.includes('\\')
  ) {
    return { ok: false };
  }
  const segments = pathname.slice(1).split('/');
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      return { ok: false };
    }
  }
  const segmentsList = pathname.endsWith('/')
    ? [...segments.slice(0, -1), 'index.html']
    : segments;
  return { ok: true, segments: segmentsList };
}

// Resolves the request against the real dist root and returns null when the
// target is missing or resolves outside the root (including via links).
export async function resolveDistFile(root, segments) {
  const rootReal = await realpath(root);
  const candidate = join(rootReal, ...segments);
  let candidateReal;
  try {
    candidateReal = await realpath(candidate);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return null;
    }
    throw error;
  }
  const relative = relativeWithin(rootReal, candidateReal);
  if (relative === null || (await isRegularFile(candidateReal)) === false) {
    return null;
  }
  return { rootReal, file: candidateReal, relative };
}

export function relativeWithin(from, to) {
  const relative = pathRelative(from, to);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${pathSep}`) ||
    pathIsAbsolute(relative)
  ) {
    return null;
  }
  return relative;
}

async function isRegularFile(file) {
  try {
    return (await statFile(file)).isFile();
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return false;
    }
    throw error;
  }
}

export function createDistServer({ root = join(process.cwd(), 'dist') } = {}) {
  const server = createServer(async (req, res) => {
    try {
      const decoded = decodeUrlPath(req.url ?? '/');
      if (!decoded.ok) {
        sendNotFound(res);
        return;
      }
      const resolved = await resolveDistFile(root, decoded.segments);
      if (resolved === null) {
        sendNotFound(res);
        return;
      }
      const body = await readFile(resolved.file);
      res.writeHead(200, {
        'content-type': CONTENT_TYPES[extname(resolved.file).toLowerCase()] ?? 'application/octet-stream',
      });
      res.end(body);
    } catch {
      sendServerError(res);
    }
  });
  server.root = root;
  return server;
}

function sendNotFound(res) {
  if (!res.headersSent) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(NOT_FOUND);
  } else {
    res.end();
  }
}

function sendServerError(res) {
  if (!res.headersSent) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(SERVER_ERROR);
  } else {
    res.end();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathResolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const port = Number(process.argv[2] ?? 4173);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`invalid port: ${process.argv[2]}`);
    process.exitCode = 1;
  } else {
    const server = createDistServer();
    server.listen(port, '127.0.0.1', () => {
      console.log(`serving dist at http://127.0.0.1:${port}`);
    });
  }
}