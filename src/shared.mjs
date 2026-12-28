import { diffLines } from 'diff';
export function fileDiff(before = '', after = '') {
  let added = 0,
    removed = 0;
  // Bound diff work on generated files. Fall back to full replacement.
  const chunks = diffLines(before, after, { maxEditLength: 1800 }) || [
    { removed: true, value: before },
    { added: true, value: after },
  ];
  for (const c of chunks) {
    const count = c.value ? c.value.split('\n').length - Number(c.value.endsWith('\n')) : 0;
    if (c.added) added += count;
    if (c.removed) removed += count;
  }
  return { added, removed, chunks };
}

export function taskLines(task) {
  return task
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?/, ''))
    .filter((s) => s && !s.startsWith('# '));
}

export const ignored = (path) =>
  /(^|\/)(\.git|node_modules|dist|out|build|coverage|\.next|\.nuxt|vendor|\.cache)(\/|$)/.test(path);

export function normalizeRelativePath(p) {
  if (typeof p !== 'string' || !p) return '';
  return p.replace(/^(?:\.\/)+/, '').replace(/\/+/g, '/');
}

const SECRET_ENV_KEY_RE = /(KEY|TOKEN|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL|COOKIE)/i;

// Browser-safe secret and local path redactor for exports, logs, and error messages.
export function redactSecrets(text, opts = {}) {
  if (typeof text !== 'string') return text;
  let out = text;
  const literals = [];
  if (Array.isArray(opts.secrets)) {
    for (const s of opts.secrets) {
      if (typeof s === 'string' && s.trim().length >= 4) literals.push(s.trim());
    }
  }
  if (opts.env && typeof opts.env === 'object') {
    const secretEnvOnly = Boolean(opts.secretEnvOnly);
    for (const [k, val] of Object.entries(opts.env)) {
      if (typeof val !== 'string') continue;
      if (secretEnvOnly && !SECRET_ENV_KEY_RE.test(k)) continue;
      const trimmed = val.trim();
      if (trimmed.length >= 4) literals.push(trimmed);
    }
  }
  if (literals.length > 0) {
    for (const secret of [...new Set(literals)].sort((a, b) => b.length - a.length)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out
    .replace(/sk-[A-Za-z0-9._-]{4,}/g, '[REDACTED]')
    .replace(/AIza[A-Za-z0-9_-]{4,}/g, '[REDACTED]')
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]')
    .replace(/gh[pousr]_[A-Za-z0-9_]{10,}/g, '[REDACTED]')
    .replace(/Bearer\s+[^\s,;'"`]+/gi, 'Bearer [REDACTED]')
    .replace(/\btoken\s+[A-Za-z0-9_.-]{16,}/gi, 'token [REDACTED]')
    .replace(/X-DiffFox-Private-Pair\s*[:=]\s*[^\s,;'"`]+/gi, 'X-DiffFox-Private-Pair: [REDACTED]')
    .replace(/X-DiffFox\s*[:=]\s*[^\s,;'"`]+/gi, 'X-DiffFox: [REDACTED]')
    .replace(/(?<![a-fA-F0-9])[a-f0-9]{36}(?![a-fA-F0-9])/g, '[REDACTED]')
    .replace(/CANARY_MOCK_KEY_[A-Za-z0-9_-]*/g, '[REDACTED]')
    .replace(/CANARY_PAIRING_TOKEN_[A-Za-z0-9_-]*/g, '[REDACTED]');
  if (opts.redactLocalPaths === true) {
    out = out.replace(/(?:file:\/\/)?(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^\s'",;)}\]]+/g, '[LOCAL_PATH]');
  }
  return out;
}

export function redactDeep(value, opts = {}) {
  if (typeof value === 'string') return redactSecrets(value, opts);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, opts));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        const cleanKey = redactSecrets(k, opts);
        out[cleanKey] = redactDeep(v, opts);
      }
    }
    return out;
  }
  return value;
}

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text) {
  return utf8Encoder.encode(String(text)).byteLength;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

// Pure synchronous FIPS 180-4 SHA-256 returning the first 16 lowercase hex chars (browser + Node).
export function sha256Hex16(text) {
  const bytes = utf8Encoder.encode(String(text));
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;

  const view = new DataView(buf.buffer);
  const bitLenHi = Math.floor(bytes.length / 0x20000000);
  const bitLenLo = (bytes.length << 3) >>> 0;
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }

    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }

  return (h0 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}
