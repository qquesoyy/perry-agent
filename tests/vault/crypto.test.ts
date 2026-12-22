import test from "node:test";
import assert from "node:assert/strict";
import {
  KEY_PREFIX,
  generateMasterKey,
  parseMasterKey,
  encryptEnvelope,
  decryptEnvelope,
  createKeyCheck,
  verifyKeyCheck,
  wrapKeyWithPassphrase,
  unwrapKeyWithPassphrase,
} from "../../src/vault/crypto.js";

test("generateMasterKey produces valid perry_v1_ 256-bit base64url key", () => {
  const k = generateMasterKey();
  assert.match(k, /^perry_v1_[A-Za-z0-9_-]{43}$/);
  assert.equal(parseMasterKey(k).length, 32);
  assert.throws(() => parseMasterKey("weak-password"));
});

test("AES-256-GCM envelope round-trip, AAD binding, and tamper rejection", () => {
  const key = parseMasterKey(generateMasterKey());
  const aad = "uuid-1|task|1700000000-abcd1234.enc|1";
  const ct = encryptEnvelope(key, Buffer.from("secret health note"), aad);
  assert.equal(ct.toString("utf8").includes("secret"), false);
  assert.equal(decryptEnvelope(key, ct, aad).toString("utf8"), "secret health note");
  assert.throws(() => decryptEnvelope(key, ct, "uuid-2|task|1700000000-abcd1234.enc|1"));
  const tampered = Buffer.from(ct);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decryptEnvelope(key, tampered, aad));
});

test("keycheck detects wrong key immediately & passphrase wrap round-trips", () => {
  const k1 = parseMasterKey(generateMasterKey());
  const k2 = parseMasterKey(generateMasterKey());
  const check = createKeyCheck(k1);
  assert.equal(verifyKeyCheck(k1, check), true);
  assert.equal(verifyKeyCheck(k2, check), false);
  const wrapped = wrapKeyWithPassphrase(k1, "correct-horse-battery", { N: 16384, r: 8, p: 1 });
  assert.deepEqual(unwrapKeyWithPassphrase(wrapped, "correct-horse-battery"), k1);
  assert.throws(() => unwrapKeyWithPassphrase(wrapped, "wrong-pass"));
});

test("parseMasterKey enforces prefix, length, charset, and canonical base64url", () => {
  assert.equal(KEY_PREFIX, "perry_v1_");
  assert.throws(() => parseMasterKey("perry_v2_" + "A".repeat(43)));
  assert.throws(() => parseMasterKey(KEY_PREFIX + "A".repeat(42)));
  assert.throws(() => parseMasterKey(KEY_PREFIX + "A".repeat(44)));
  assert.throws(() => parseMasterKey(KEY_PREFIX + "A".repeat(42) + "="));
  // 43rd base64url char 'B' (index 1) has non-zero unused low bits (32 bytes = 256 bits, 43*6 = 258 bits)
  assert.throws(() => parseMasterKey(KEY_PREFIX + "A".repeat(42) + "B"));
  // Valid canonical all-zero key (trailing unused bits are 0)
  assert.deepEqual(parseMasterKey(KEY_PREFIX + "A".repeat(43)), Buffer.alloc(32, 0));
});

test("envelope uses fresh IV per encryption and rejects bad version, truncation, or wrong key", () => {
  const k1 = parseMasterKey(generateMasterKey());
  const k2 = parseMasterKey(generateMasterKey());
  const aad = "uuid-1|memory|1700000000-deadbeef.enc|1";
  const pt = Buffer.from("same plaintext");
  const ct1 = encryptEnvelope(k1, pt, aad);
  const ct2 = encryptEnvelope(k1, pt, aad);
  assert.equal(ct1[0], 1);
  assert.notDeepEqual(ct1.subarray(1, 13), ct2.subarray(1, 13));
  assert.throws(() => decryptEnvelope(k2, ct1, aad));
  const badVer = Buffer.from(ct1);
  badVer[0] = 2;
  assert.throws(() => decryptEnvelope(k1, badVer, aad));
  assert.throws(() => decryptEnvelope(k1, ct1.subarray(0, 28), aad));
});

test("verifyKeyCheck returns false without throwing on corrupted blobs or invalid key", () => {
  const k = parseMasterKey(generateMasterKey());
  const check = createKeyCheck(k);
  const corrupted = Buffer.from(check);
  corrupted[10] ^= 0x01;
  assert.equal(verifyKeyCheck(k, corrupted), false);
  assert.equal(verifyKeyCheck(k, Buffer.alloc(0)), false);
  assert.equal(verifyKeyCheck(k, check.subarray(0, 10)), false);
  assert.equal(verifyKeyCheck(Buffer.alloc(16), check), false);
});

test("passphrase wrap works with default scrypt params and authenticates header", () => {
  const dek = parseMasterKey(generateMasterKey());
  const wrapped = wrapKeyWithPassphrase(dek, "default-scrypt-passphrase");
  assert.deepEqual(unwrapKeyWithPassphrase(wrapped, "default-scrypt-passphrase"), dek);
  assert.throws(() => wrapKeyWithPassphrase(dek, ""));
  assert.throws(() => unwrapKeyWithPassphrase(wrapped, ""));

  const headerLen = wrapped.readUInt32BE(0);
  const header = JSON.parse(wrapped.subarray(4, 4 + headerLen).toString("utf8")) as Record<string, unknown>;
  assert.equal(header.v, 1);
  assert.equal(header.kdf, "scrypt");
  assert.equal(header.N, 131072);
  assert.equal(header.r, 8);
  assert.equal(header.p, 1);

  const headerJson = wrapped.subarray(4, 4 + headerLen).toString("utf8");
  const modifiedHeaderBuf = Buffer.from(headerJson.replace("}", " }"), "utf8");
  assert.deepEqual(JSON.parse(modifiedHeaderBuf.toString("utf8")), header);
  const modifiedLenBuf = Buffer.allocUnsafe(4);
  modifiedLenBuf.writeUInt32BE(modifiedHeaderBuf.length, 0);
  const tampered = Buffer.concat([modifiedLenBuf, modifiedHeaderBuf, wrapped.subarray(4 + headerLen)]);
  assert.throws(() => unwrapKeyWithPassphrase(tampered, "default-scrypt-passphrase"));
});

test("wrap/unwrap reject oversized headers, bad envelope version/length, weak N, and excessive scrypt cost", () => {
  const dek = parseMasterKey(generateMasterKey());

  // Oversized headerLen (> 16 KiB) rejected before scrypt
  const oversized = Buffer.alloc(64);
  oversized.writeUInt32BE(32 * 1024, 0);
  assert.throws(() => unwrapKeyWithPassphrase(oversized, "pass"), /header/i);

  // Weak N < 16384 rejected
  assert.throws(() => wrapKeyWithPassphrase(dek, "pass", { N: 1024, r: 8, p: 1 }));
  // Excessive memory/work cost rejected
  assert.throws(() => wrapKeyWithPassphrase(dek, "pass", { N: 262144, r: 16, p: 1 }));
  assert.throws(() => wrapKeyWithPassphrase(dek, "pass", { N: 262144, r: 8, p: 4 }));

  // Valid header with truncated envelope or bad envelope version rejected before scrypt
  const validHdr = Buffer.from(
    JSON.stringify({
      v: 1,
      kdf: "scrypt",
      N: 16384,
      r: 8,
      p: 1,
      salt: Buffer.alloc(32, 1).toString("base64url"),
    }),
    "utf8"
  );
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(validHdr.length, 0);
  const truncatedEnv = Buffer.concat([lenBuf, validHdr, Buffer.from([1, 2, 3])]);
  assert.throws(() => unwrapKeyWithPassphrase(truncatedEnv, "pass"), /truncated/i);

  const badEnvVer = Buffer.concat([lenBuf, validHdr, Buffer.from([2]), Buffer.alloc(40)]);
  assert.throws(() => unwrapKeyWithPassphrase(badEnvVer, "pass"), /version/i);
});
