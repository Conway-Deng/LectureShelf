// Bounded, local ZIP access for OOXML. Only requested parts are inflated.
const MAX_ENTRIES = 2048;
const MAX_PART_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const ZIP_ERROR = 'Invalid or corrupt Office archive.';
const ZIP_LIMIT = 'Office archive exceeds the extraction limits.';
const ENCRYPTED = 'Encrypted Office documents are unsupported.';
const ENCODING = 'Unsupported Office document encoding.';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

function crcUpdate(crc, bytes) {
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return crc;
}

function validate(condition, message = ZIP_ERROR) {
  if (!condition) throw new Error(message);
}

function decodeUtf8(bytes) {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new Error(ENCODING);
  }
}

export function openOoxml(bytes, { signal } = {}) {
  signal?.throwIfAborted();
  validate(bytes.length <= MAX_ARCHIVE_BYTES, ZIP_LIMIT);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset) => view.getUint16(offset, true);
  const u32 = (offset) => view.getUint32(offset, true);
  // Password-protected OOXML is normally wrapped in a compound file.
  validate(bytes.length < 8 || u32(0) !== 0xe011cfd0 || u32(4) !== 0xe11ab1a1, ENCRYPTED);

  let end = bytes.length - 22;
  const earliest = Math.max(0, end - 0xffff);
  while (end >= earliest && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.length)) end--;
  validate(end >= earliest);
  const count = u16(end + 10);
  const start = u32(end + 16);
  validate(count > 0 && count <= MAX_ENTRIES, count ? ZIP_LIMIT : ZIP_ERROR);
  validate(u16(end + 4) === 0 && u16(end + 6) === 0 && u16(end + 8) === count && start + u32(end + 12) === end);

  function validateExtra(offset, length) {
    const limit = offset + length;
    while (offset < limit) {
      validate(offset + 4 <= limit && u16(offset) !== 1); // ZIP64 is outside the archive bounds.
      offset += 4 + u16(offset + 2);
    }
    validate(offset === limit);
  }

  const entries = new Map();
  const paths = new Set();
  const ranges = [];
  let pos = start;
  for (let index = 0; index < count; index++) {
    signal?.throwIfAborted();
    validate(pos + 46 <= end && u32(pos) === 0x02014b50);
    const flags = u16(pos + 8);
    const method = u16(pos + 10);
    const crc = u32(pos + 16);
    const packed = u32(pos + 20);
    const size = u32(pos + 24);
    const nameLength = u16(pos + 28);
    const extraLength = u16(pos + 30);
    const local = u32(pos + 42);
    const next = pos + 46 + nameLength + extraLength + u16(pos + 32);
    validate(next <= end && u16(pos + 34) === 0 && nameLength > 0 && nameLength <= 1024);
    validate(!(flags & 0x2041), ENCRYPTED);
    validate((method === 0 || method === 8) && !(flags & ~(method === 8 ? 0x080e : 0x0808)),
      'Unsupported Office archive compression or flags.');
    validate(method !== 0 || packed === size);
    validate(size !== 0xffffffff && packed !== 0xffffffff);
    const rawName = bytes.subarray(pos + 46, pos + 46 + nameLength);
    validate(flags & 0x800 || rawName.every((byte) => byte < 128), ENCODING);
    const name = decodeUtf8(rawName);
    const isDirectory = name.endsWith('/');
    const path = isDirectory ? name.slice(0, -1) : name;
    validate(!/[\\:\u0000-\u001f\u007f\ufeff]/u.test(path)
      && !/%(?:00|2e|2f|5c)/i.test(path)
      && path.split('/').every((part) => part && part !== '.' && part !== '..'));
    const identity = path.toLowerCase();
    validate(!paths.has(identity));
    paths.add(identity);
    validate(!isDirectory || size === 0);
    validateExtra(pos + 46 + nameLength, extraLength);

    validate(local + 30 <= start && u32(local) === 0x04034b50);
    validate(u16(local + 4) === u16(pos + 6) && u16(local + 6) === flags
      && u16(local + 8) === method && u16(local + 26) === nameLength);
    const localExtra = u16(local + 28);
    const data = local + 30 + nameLength + localExtra;
    let limit = data + packed;
    validate(limit <= start && rawName.every((byte, i) => byte === bytes[local + 30 + i]));
    validateExtra(local + 30 + nameLength, localExtra);
    const descriptor = Boolean(flags & 8);
    for (const [offset, expected] of [[14, crc], [18, packed], [22, size]]) {
      const actual = u32(local + offset);
      validate(actual === expected || descriptor && actual === 0);
    }
    if (descriptor) {
      const matches = (offset) => offset + 12 <= start
        && u32(offset) === crc && u32(offset + 4) === packed && u32(offset + 8) === size;
      if (limit + 16 <= start && u32(limit) === 0x08074b50 && matches(limit + 4)) limit += 16;
      else {
        validate(matches(limit));
        limit += 12;
      }
    }
    ranges.push([local, limit]);
    if (!isDirectory) entries.set(name, { data, packed, size, crc, method });
    pos = next;
  }
  validate(pos === end);
  let boundary = 0;
  for (const [from, to] of ranges.sort((a, b) => a[0] - b[0])) {
    validate(from === boundary);
    boundary = to;
  }
  validate(boundary === start);

  let selectedBytes = 0;
  async function readDecodedPart(name) {
    signal?.throwIfAborted();
    const entry = entries.get(name);
    if (!entry) return null;
    const { data, packed, size, crc, method } = entry;
    validate(size <= MAX_PART_BYTES && selectedBytes + size <= MAX_TOTAL_BYTES, ZIP_LIMIT);
    selectedBytes += size;
    const raw = bytes.subarray(data, data + packed);
    const decoded = method === 0 ? raw : await inflatePart(raw, size, signal);
    signal?.throwIfAborted();
    validate(((crcUpdate(0xffffffff, decoded) ^ 0xffffffff) >>> 0) === crc);
    return decoded;
  }
  return {
    async readBinaryPart(name) {
      const decoded = await readDecodedPart(name);
      return decoded ? new Uint8Array(decoded) : null;
    },
    async readTextPart(name) {
      const decoded = await readDecodedPart(name);
      if (!decoded) return null;
      if (decoded[0] === 0xef && decoded[1] === 0xbb && decoded[2] === 0xbf) return decodeUtf8(decoded.subarray(3));
      validate(!decoded.subarray(0, 4).includes(0)
        && !(decoded[0] === 0xff && decoded[1] === 0xfe)
        && !(decoded[0] === 0xfe && decoded[1] === 0xff), ENCODING);
      return decodeUtf8(decoded);
    },
  };
}

async function inflatePart(raw, size, signal) {
  let inflater;
  try {
    inflater = new DecompressionStream('deflate-raw');
  } catch {
    throw new Error('Deflated Office documents are unsupported in this environment.');
  }
  let offset = 0;
  const input = new ReadableStream({
    pull(controller) {
      signal?.throwIfAborted();
      if (offset === raw.length) controller.close();
      else {
        const end = Math.min(raw.length, offset + 1024);
        controller.enqueue(raw.subarray(offset, end));
        offset = end;
      }
    },
  });
  const reader = input.pipeThrough(inflater).getReader();
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  const result = new Uint8Array(size);
  let written = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      validate(written + value.length <= size);
      result.set(value, written);
      written += value.length;
    }
    validate(written === size);
    return result;
  } catch {
    signal?.throwIfAborted();
    throw new Error(ZIP_ERROR);
  } finally {
    signal?.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
  }
}

const XML_ERROR = 'Invalid or unsafe Office XML.';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
const xmlChar = /^[\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]*$/u;
const entities = { amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' };

function xmlValue(source) {
  validate(!/&(?!amp;|lt;|gt;|apos;|quot;|#(?:\d{1,7}|x[\da-fA-F]{1,6});)/u.test(source), XML_ERROR);
  return source.replace(/&([^;]+);/g, (_, name) => {
    if (name[0] !== '#') return entities[name];
    const number = name[1] === 'x' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    validate(number <= 0x10ffff, XML_ERROR);
    const character = String.fromCodePoint(number);
    validate(xmlChar.test(character), XML_ERROR);
    return character;
  });
}

// A text-only XML walker. DTDs, custom entities and processing instructions
// are rejected before any application content can be committed.
export async function walkOoxmlXml(source, { signal, start, text, end } = {}) {
  signal?.throwIfAborted();
  validate(xmlChar.test(source), XML_ERROR);
  const xml = source.replace(/\r\n?/g, '\n');
  const whitespace = /[\t\n ]*/y;
  const qualified = /[\p{L}_][\p{L}\p{N}\p{M}_.\u00b7-]*(?::[\p{L}_][\p{L}\p{N}\p{M}_.\u00b7-]*)?/uy;
  const quoted = /"([^"<]*)"|'([^'<]*)'/y;
  let pos = 0;
  function read(pattern) {
    pattern.lastIndex = pos;
    const match = pattern.exec(xml);
    if (match) pos = pattern.lastIndex;
    return match;
  }
  const declaration = read(/<\?xml[\t\n ]+version[\t\n ]*=[\t\n ]*(['"])1\.0\1(?:[\t\n ]+encoding[\t\n ]*=[\t\n ]*(['"])([A-Za-z][A-Za-z0-9._-]*)\2)?(?:[\t\n ]+standalone[\t\n ]*=[\t\n ]*(['"])(?:yes|no)\4)?[\t\n ]*\?>/y);
  validate(!declaration?.[3] || /^utf-8$/i.test(declaration[3]), ENCODING);
  const stack = [];
  const base = Object.assign(Object.create(null), { xml: XML_NS });
  let root = false;
  let tokens = 0;

  function expanded(name, bindings, element) {
    const colon = name.indexOf(':');
    if (colon === -1) return [element ? bindings[''] ?? '' : '', name];
    const namespace = bindings[name.slice(0, colon)];
    validate(namespace && namespace !== XMLNS_NS, XML_ERROR);
    return [namespace, name.slice(colon + 1)];
  }

  while (pos < xml.length) {
    if (++tokens % 1024 === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      signal?.throwIfAborted();
    }
    const parent = stack.at(-1);
    if (xml[pos] !== '<') {
      const next = xml.indexOf('<', pos);
      const raw = xml.slice(pos, next === -1 ? xml.length : next);
      pos += raw.length;
      validate(parent ? !raw.includes(']]>') : /^[\t\n ]*$/u.test(raw), XML_ERROR);
      if (parent) text?.(xmlValue(raw), parent);
      continue;
    }
    if (xml.startsWith('<!--', pos)) {
      const close = xml.indexOf('--', pos + 4);
      validate(close !== -1 && xml[close + 2] === '>', XML_ERROR);
      pos = close + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', pos)) {
      const close = xml.indexOf(']]>', pos + 9);
      validate(parent && close !== -1, XML_ERROR);
      text?.(xml.slice(pos + 9, close), parent);
      pos = close + 3;
      continue;
    }
    if (xml.startsWith('</', pos)) {
      pos += 2;
      const name = read(qualified)?.[0];
      read(whitespace);
      validate(parent && name === parent.name && xml[pos++] === '>', XML_ERROR);
      stack.pop();
      end?.(parent);
      continue;
    }
    validate((parent || !root) && stack.length < 128, XML_ERROR);
    pos++;
    const name = read(qualified)?.[0];
    validate(name, XML_ERROR);
    const ownBindings = Object.create(parent?.bindings ?? base);
    const attributes = new Map();
    for (;;) {
      const space = read(whitespace)[0];
      if (xml[pos] === '>' || xml.startsWith('/>', pos)) break;
      const key = read(qualified)?.[0];
      validate(space && key && attributes.size < 128 && !attributes.has(key), XML_ERROR);
      read(whitespace);
      validate(xml[pos++] === '=', XML_ERROR);
      read(whitespace);
      const value = read(quoted);
      validate(value, XML_ERROR);
      const decoded = xmlValue((value[1] ?? value[2]).replace(/[\t\n]/g, ' '));
      attributes.set(key, decoded);
      if (key === 'xmlns' || key.startsWith('xmlns:')) {
        const prefix = key === 'xmlns' ? '' : key.slice(6);
        validate(prefix !== 'xmlns' && (prefix === 'xml') === (decoded === XML_NS)
          && decoded !== XMLNS_NS && (!prefix || decoded), XML_ERROR);
        ownBindings[prefix] = decoded;
      }
    }
    const empty = xml[pos] === '/';
    pos += empty ? 2 : 1;
    const [namespace, local] = expanded(name, ownBindings, true);
    const values = new Map();
    for (const [key, value] of attributes) {
      if (key === 'xmlns' || key.startsWith('xmlns:')) continue;
      const [ns, attribute] = expanded(key, ownBindings, false);
      const id = `${ns}\0${attribute}`;
      validate(!values.has(id), XML_ERROR);
      values.set(id, value);
    }
    const frame = { name, namespace, local, bindings: ownBindings, attribute: (ns, key) => values.get(`${ns}\0${key}`) };
    frame.state = start?.(frame, parent);
    root = true;
    if (empty) end?.(frame);
    else stack.push(frame);
  }
  validate(root && stack.length === 0, XML_ERROR);
}
