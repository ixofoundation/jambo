import crypto from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Dev only (Phase 4, docs/pwa.md). Sends a push to one browser subscription the way Sygnal's WebPush pushkin
 * does (RFC 8291 aes128gcm, RFC 8292 VAPID), so sw/sw.js can be tried on a phone without Sygnal or a homeserver.
 * Needs nothing installed. Taken from Portal Lite's scripts/push-send.mjs (ixoworld/ixo-portal-lite).
 *
 *   node scripts/push-send.mjs keys <dir>        writes <dir>/vapid.json, prints the public key for NEXT_PUBLIC_PUSH_VAPID_KEY
 *   node scripts/push-send.mjs send <dir>/vapid.json <subscription.json> [payload.json] [mailto:someone@example.org]
 *
 * The subscription JSON is
 *   JSON.stringify(await (await navigator.serviceWorker.getRegistration("/")).pushManager.getSubscription())
 * from the page's console, once push is turned on in Settings. Keep vapid.json outside the repo: it holds the
 * private key. The default payload is a support DM; for the worker to word it as one, its sender must be in the
 * support snapshot (a real support admin), or pass your own payload.json.
 */

const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
const fromB64url = (text) => Buffer.from(text, "base64url");

const rawPublic = (publicKey) => {
  const { x, y } = publicKey.export({ format: "jwk" });
  return Buffer.concat([Buffer.from([4]), fromB64url(x), fromB64url(y)]);
};

export function makeKeys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { publicKey: b64url(rawPublic(publicKey)), privateKey: privateKey.export({ format: "jwk" }) };
}

export function vapidHeader(privateJwk, audience, subject) {
  const key = crypto.createPrivateKey({ key: privateJwk, format: "jwk" });
  const header = b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64url(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const signature = crypto.sign("sha256", Buffer.from(`${header}.${claims}`), { key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${header}.${claims}.${b64url(signature)}, k=${b64url(rawPublic(crypto.createPublicKey(key)))}`;
}

export function encrypt(subscription, plaintext) {
  const uaPublic = fromB64url(subscription.keys.p256dh);
  const authSecret = fromB64url(subscription.keys.auth);
  const ecdh = crypto.createECDH("prime256v1");
  const asPublic = ecdh.generateKeys();
  const shared = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, authSecret, keyInfo, 32));
  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const record = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, record]);
}

export async function send(subscription, payload, privateJwk, subject, ttl = 60) {
  const response = await fetch(subscription.endpoint, {
    method: "POST",
    headers: {
      TTL: String(ttl),
      Urgency: "high",
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      Authorization: vapidHeader(privateJwk, new URL(subscription.endpoint).origin, subject)
    },
    body: encrypt(subscription, JSON.stringify(payload))
  });
  return { status: response.status, text: await response.text() };
}

const SAMPLE = {
  room_id: "!sample:example.org",
  event_id: "$sample",
  sender: "@support:example.org",
  sender_display_name: "Thandi from support",
  type: "m.room.message",
  content: { msgtype: "m.text", body: "Hi! We looked at your claim. Can you send a clearer photo?" },
  unread: 1
};

const [command, ...rest] = process.argv.slice(2);
if (command === "keys") {
  const dir = rest[0];
  if (!dir) throw new Error("keys <dir>");
  mkdirSync(dir, { recursive: true });
  const keys = makeKeys();
  const file = path.join(dir, "vapid.json");
  writeFileSync(file, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600 });
  console.log(`${file}\nNEXT_PUBLIC_PUSH_VAPID_KEY=${keys.publicKey}`);
} else if (command === "send") {
  const [keysFile, subscriptionFile, payloadFile, subject = "mailto:ops@example.org"] = rest;
  if (!keysFile || !subscriptionFile) throw new Error("send <vapid.json> <subscription.json> [payload.json] [mailto:…]");
  const { privateKey } = JSON.parse(readFileSync(keysFile, "utf8"));
  const subscription = JSON.parse(readFileSync(subscriptionFile, "utf8"));
  const payload = payloadFile ? JSON.parse(readFileSync(payloadFile, "utf8")) : SAMPLE;
  const result = await send(subscription, payload, privateKey, subject);
  console.log(`${result.status} ${result.text}`.trim());
} else if (command) {
  throw new Error(`Unknown command ${command}`);
}
