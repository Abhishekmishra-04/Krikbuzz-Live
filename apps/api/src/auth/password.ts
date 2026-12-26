import crypto from "node:crypto";

const ARGON2_MEMORY_KIB = 19_456; // 19 MiB (OWASP baseline)
const ARGON2_PASSES = 2;
const ARGON2_PARALLELISM = 1;
const ARGON2_TAG_LENGTH = 32;
const SALT_BYTES = 16;

function argon2idDerive(
  password: string,
  nonce: Buffer,
  memory: number,
  passes: number,
  parallelism: number,
  tagLength: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.argon2(
      "argon2id",
      {
        message: password,
        nonce,
        memory,
        passes,
        parallelism,
        tagLength,
      },
      (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey);
      },
    );
  });
}

function toBase64NoPad(buf: Buffer): string {
  return buf.toString("base64").replace(/=+$/, "");
}

function fromBase64NoPad(str: string): Buffer {
  return Buffer.from(str, "base64");
}

/**
 * Hashes a password using Node 24's native Argon2id implementation
 * and outputs standard PHC string format ($argon2id$v=19$m=...,t=...,p=...$salt$hash).
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(SALT_BYTES);
  const hash = await argon2idDerive(
    password,
    salt,
    ARGON2_MEMORY_KIB,
    ARGON2_PASSES,
    ARGON2_PARALLELISM,
    ARGON2_TAG_LENGTH,
  );
  return `$argon2id$v=19$m=${ARGON2_MEMORY_KIB},t=${ARGON2_PASSES},p=${ARGON2_PARALLELISM}$${toBase64NoPad(salt)}$${toBase64NoPad(hash)}`;
}

/**
 * Verifies a password against a PHC Argon2id hash string using constant-time comparison.
 */
export async function verifyPassword(
  password: string,
  storedHash: string,
): Promise<boolean> {
  const parts = storedHash.split("$");
  // ["", "argon2id", "v=19", "m=...,t=...,p=...", "<salt>", "<hash>"]
  if (parts.length !== 6 || parts[1] !== "argon2id" || parts[2] !== "v=19") {
    return false;
  }
  const paramsStr = parts[3];
  const saltB64 = parts[4];
  const hashB64 = parts[5];
  if (!paramsStr || !saltB64 || !hashB64) return false;

  const params = new Map<string, number>();
  for (const kv of paramsStr.split(",")) {
    const [k, v] = kv.split("=");
    if (k && v) params.set(k, Number(v));
  }
  const memory = params.get("m");
  const passes = params.get("t");
  const parallelism = params.get("p");
  if (!memory || !passes || !parallelism) return false;

  const salt = fromBase64NoPad(saltB64);
  const expected = fromBase64NoPad(hashB64);
  if (salt.length === 0 || expected.length === 0) return false;

  const actual = await argon2idDerive(
    password,
    salt,
    memory,
    passes,
    parallelism,
    expected.length,
  );
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}
