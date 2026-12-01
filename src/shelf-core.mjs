// Shared keys, hashing and constants for the T1 import pipeline.
// Keys are content-addressed so the same bytes can never fork into two
// originals inside one course scope.

export const STORES = ['courses', 'blobs', 'versions', 'entries'];
const SEP = '';

export function blobKeyFor(courseId, hash) {
  return `${courseId}${SEP}${hash}`;
}

export function entryKeyFor(courseId, fileName) {
  return `${courseId}${SEP}${fileName}`;
}

export function versionKeyFor(courseId, fileName, hash) {
  return `${courseId}${SEP}${fileName}${SEP}${hash}`;
}

export function newCourseId() {
  return `c_${globalThis.crypto.randomUUID()}`;
}

export function nowStamp() {
  return new Date().toISOString();
}

export async function sha256Hex(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (view.byteLength === 0) {
    throw new Error('refusing to hash an empty input');
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', view);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function shortHash(hash) {
  return hash.slice(0, 12);
}

// Batch items are normalized once so the store layer never reinterprets
// ArrayBuffers vs views.
export function normalizeFile(file) {
  if (!file || typeof file.name !== 'string') {
    throw new Error('import item needs a name');
  }
  const name = file.name.trim();
  if (name === '' || name.length > 255 || name.includes(SEP)) {
    throw new Error(`invalid file name: ${JSON.stringify(file.name)}`);
  }
  const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes ?? []);
  if (bytes.byteLength === 0) {
    throw new Error(`refusing to import empty file: ${name}`);
  }
  // Hashing and storage must use the same bytes even if the caller reuses its buffer.
  return { name, bytes: new Uint8Array(bytes) };
}
