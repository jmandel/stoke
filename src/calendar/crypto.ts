import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";
function key(secret: string, context: string) {
  if (!secret) throw Error("Calendar encryption requires SESSION_SECRET");
  return createHmac("sha256", secret)
    .update("stoke:calendar:v1:" + context)
    .digest();
}
export function seal(value: unknown, secret: string, context: string) {
  const iv = randomBytes(12),
    enc = createCipheriv("aes-256-gcm", key(secret, context), iv);
  return Buffer.concat([
    iv,
    enc.update(JSON.stringify(value), "utf8"),
    enc.final(),
    enc.getAuthTag(),
  ]).toString("base64url");
}
export function open(data: string, secret: string, context: string) {
  const bytes = Buffer.from(data, "base64url"),
    dec = createDecipheriv(
      "aes-256-gcm",
      key(secret, context),
      bytes.subarray(0, 12)
    );
  dec.setAuthTag(bytes.subarray(-16));
  return JSON.parse(
    Buffer.concat([dec.update(bytes.subarray(12, -16)), dec.final()]).toString()
  );
}
