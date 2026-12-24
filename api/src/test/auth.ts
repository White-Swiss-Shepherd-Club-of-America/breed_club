/**
 * Locally signed Clerk-shaped session tokens. Clerk verifies RS256 offline when
 * `CLERK_JWT_KEY` holds the PEM public key, so no network or account is needed.
 */
import { createSign, generateKeyPairSync } from "node:crypto";

export function createTestAuth(): { publicKey: string; token(userId: string): string } {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  return {
    publicKey,
    token(userId) {
      const now = Math.floor(Date.now() / 1000);
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const header = encode({ alg: "RS256", typ: "JWT", kid: "local" });
      const payload = encode({ sub: userId, iat: now - 5, nbf: now - 5, exp: now + 300 });
      const signer = createSign("RSA-SHA256");
      signer.update(`${header}.${payload}`);
      return `${header}.${payload}.${signer.sign(privateKey).toString("base64url")}`;
    },
  };
}
