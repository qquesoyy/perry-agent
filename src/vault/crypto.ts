import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";

export const KEY_PREFIX = "perry_v1_";

const KEY_REGEX = /^perry_v1_[A-Za-z0-9_-]{43}$/;
const KEY_BYTES = 32;
const ENVELOPE_VERSION = 1;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const HEADER_BYTES = 1 + IV_BYTES + AUTH_TAG_BYTES;
const KEYCHECK_AAD = "perry-vault|keycheck|1";
const KEYCHECK_PLAINTEXT = Buffer.from("perry-vault-keycheck-v1", "utf8");
const WRAP_VERSION = 1;
const WRAP_SALT_BYTES = 32;
const MAX_WRAP_HEADER_BYTES = 16 * 1024;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
const MIN_SCRYPT_N = 16384;
const MAX_SCRYPT_N = 262144;
const MAX_SCRYPT_R = 16;
const MAX_SCRYPT_P = 4;
const MAX_SCRYPT_WORK = 1048576 * 4;

export interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

export const DEFAULT_SCRYPT_PARAMS: ScryptParams = {
  N: 131072,
  r: 8,
  p: 1,
};

interface KeyWrapHeader {
  v: 1;
  kdf: "scrypt";
  N: number;
  r: number;
  p: number;
  salt: string;
}

function assertKeyLength(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error(`Invalid master key length: expected ${KEY_BYTES} bytes`);
  }
}

function assertScryptParams(params: ScryptParams): void {
  const { N, r, p } = params;
  if (
    !Number.isSafeInteger(N) ||
    N < MIN_SCRYPT_N ||
    N > MAX_SCRYPT_N ||
    (N & (N - 1)) !== 0
  ) {
    throw new Error("Invalid scrypt parameter N");
  }
  if (!Number.isSafeInteger(r) || r < 1 || r > MAX_SCRYPT_R) {
    throw new Error("Invalid scrypt parameter r");
  }
  if (!Number.isSafeInteger(p) || p < 1 || p > MAX_SCRYPT_P) {
    throw new Error("Invalid scrypt parameter p");
  }
  const estimatedMem = 128 * r * (N + p + 2);
  if (estimatedMem > SCRYPT_MAXMEM) {
    throw new Error("scrypt parameters exceed maximum allowed memory");
  }
  if (N * r * p > MAX_SCRYPT_WORK) {
    throw new Error("scrypt parameters exceed maximum allowed cost");
  }
}

function parseWrapHeader(raw: string): KeyWrapHeader & { saltBytes: Buffer } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid key wrap header JSON");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Invalid key wrap header object");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== WRAP_VERSION || obj.kdf !== "scrypt") {
    throw new Error("Unsupported key wrap version or KDF");
  }
  const params: ScryptParams = {
    N: obj.N as number,
    r: obj.r as number,
    p: obj.p as number,
  };
  assertScryptParams(params);
  if (typeof obj.salt !== "string" || obj.salt.length === 0 || !/^[A-Za-z0-9_-]+$/.test(obj.salt)) {
    throw new Error("Invalid key wrap salt");
  }
  const saltBytes = Buffer.from(obj.salt, "base64url");
  if (saltBytes.length < 16 || saltBytes.toString("base64url") !== obj.salt) {
    throw new Error("Invalid key wrap salt encoding");
  }
  return {
    v: WRAP_VERSION,
    kdf: "scrypt",
    N: params.N,
    r: params.r,
    p: params.p,
    salt: obj.salt,
    saltBytes,
  };
}

export function generateMasterKey(): string {
  return `${KEY_PREFIX}${randomBytes(KEY_BYTES).toString("base64url")}`;
}

export function parseMasterKey(encoded: string): Buffer {
  if (typeof encoded !== "string" || !KEY_REGEX.test(encoded)) {
    throw new Error(
      `Invalid master key format: expected ${KEY_PREFIX}<43 base64url chars>`
    );
  }
  const raw = encoded.slice(KEY_PREFIX.length);
  const key = Buffer.from(raw, "base64url");
  if (key.length !== KEY_BYTES || key.toString("base64url") !== raw) {
    throw new Error("Invalid master key encoding");
  }
  return key;
}

export function encryptEnvelope(key: Buffer, plaintext: Buffer, aad: string): Buffer {
  assertKeyLength(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([ENVELOPE_VERSION]), iv, authTag, ciphertext]);
}

export function decryptEnvelope(key: Buffer, ciphertext: Buffer, aad: string): Buffer {
  assertKeyLength(key);
  if (!Buffer.isBuffer(ciphertext) || ciphertext.length < HEADER_BYTES) {
    throw new Error("Invalid encrypted envelope: truncated data");
  }
  if (ciphertext[0] !== ENVELOPE_VERSION) {
    throw new Error(`Unsupported envelope version: ${ciphertext[0]}`);
  }
  const iv = ciphertext.subarray(1, 1 + IV_BYTES);
  const authTag = ciphertext.subarray(1 + IV_BYTES, HEADER_BYTES);
  const body = ciphertext.subarray(HEADER_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

export function createKeyCheck(key: Buffer): Buffer {
  return encryptEnvelope(key, KEYCHECK_PLAINTEXT, KEYCHECK_AAD);
}

export function verifyKeyCheck(key: Buffer, blob: Buffer): boolean {
  try {
    const plaintext = decryptEnvelope(key, blob, KEYCHECK_AAD);
    return (
      plaintext.length === KEYCHECK_PLAINTEXT.length &&
      timingSafeEqual(plaintext, KEYCHECK_PLAINTEXT)
    );
  } catch {
    return false;
  }
}

export function wrapKeyWithPassphrase(
  dek: Buffer,
  passphrase: string,
  scryptParams: ScryptParams = DEFAULT_SCRYPT_PARAMS
): Buffer {
  assertKeyLength(dek);
  if (typeof passphrase !== "string" || passphrase.length === 0) {
    throw new Error("Passphrase must be a non-empty string");
  }
  assertScryptParams(scryptParams);
  const salt = randomBytes(WRAP_SALT_BYTES);
  const header: KeyWrapHeader = {
    v: WRAP_VERSION,
    kdf: "scrypt",
    N: scryptParams.N,
    r: scryptParams.r,
    p: scryptParams.p,
    salt: salt.toString("base64url"),
  };
  const headerJson = JSON.stringify(header);
  const headerBuf = Buffer.from(headerJson, "utf8");
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(headerBuf.length, 0);

  const kek = scryptSync(passphrase, salt, KEY_BYTES, {
    N: scryptParams.N,
    r: scryptParams.r,
    p: scryptParams.p,
    maxmem: SCRYPT_MAXMEM,
  });
  try {
    const envelope = encryptEnvelope(kek, dek, headerJson);
    return Buffer.concat([lenBuf, headerBuf, envelope]);
  } finally {
    kek.fill(0);
  }
}

export function unwrapKeyWithPassphrase(wrapped: Buffer, passphrase: string): Buffer {
  if (!Buffer.isBuffer(wrapped) || wrapped.length <= 4) {
    throw new Error("Invalid wrapped key: truncated header");
  }
  if (typeof passphrase !== "string" || passphrase.length === 0) {
    throw new Error("Passphrase must be a non-empty string");
  }
  const headerLen = wrapped.readUInt32BE(0);
  if (
    headerLen === 0 ||
    headerLen > MAX_WRAP_HEADER_BYTES ||
    4 + headerLen >= wrapped.length
  ) {
    throw new Error("Invalid wrapped key: bad header length");
  }
  const headerJson = wrapped.subarray(4, 4 + headerLen).toString("utf8");
  const header = parseWrapHeader(headerJson);
  const envelope = wrapped.subarray(4 + headerLen);
  if (envelope.length < HEADER_BYTES) {
    throw new Error("Invalid wrapped key: truncated encrypted envelope");
  }
  if (envelope[0] !== ENVELOPE_VERSION) {
    throw new Error(`Unsupported wrapped key envelope version: ${envelope[0]}`);
  }

  const kek = scryptSync(passphrase, header.saltBytes, KEY_BYTES, {
    N: header.N,
    r: header.r,
    p: header.p,
    maxmem: SCRYPT_MAXMEM,
  });
  try {
    const dek = decryptEnvelope(kek, envelope, headerJson);
    if (dek.length !== KEY_BYTES) {
      throw new Error("Unwrapped key has invalid length");
    }
    return dek;
  } finally {
    kek.fill(0);
  }
}
