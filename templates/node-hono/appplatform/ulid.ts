// ULID generation (the job id format): 26 Crockford base32 characters, a 48-bit millisecond timestamp then 80 random bits.
import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const MAX_MS = 2 ** 48 - 1;

/** A new ULID. `ms` is the Unix time in milliseconds (default now); the random part comes from `crypto.randomBytes`. */
export function next(ms: number = Date.now()): string {
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_MS) {
    throw new RangeError("ulid timestamp is out of the 48-bit range");
  }
  let value = (BigInt(ms) << 80n) | BigInt("0x" + randomBytes(10).toString("hex"));
  const out: string[] = [];
  for (let i = 0; i < 26; i++) {
    out.push(ALPHABET[Number(value & 31n)] as string);
    value >>= 5n;
  }
  return out.reverse().join("");
}
