import { createHash, randomBytes } from "node:crypto";

export const PASSWORD_RESET_TOKEN_TTL_MS = 30 * 60 * 1000;

export function createPasswordResetToken() {
  const token = randomBytes(32).toString("hex");
  return {
    token,
    tokenHash: createHash("sha256").update(token).digest("hex")
  };
}

export function hashPasswordResetToken(token) {
  if (typeof token !== "string" || !/^[a-f\d]{64}$/i.test(token)) return null;
  return createHash("sha256").update(token.toLowerCase()).digest("hex");
}
