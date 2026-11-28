#!/usr/bin/env node
// Generate a fresh, dedicated Solana wallet for the gateway and upload its
// secret key to the Worker as a secret. The secret key is never printed; by
// default a local backup file is written so funds can be recovered manually.
//
//   node scripts/generate-wallet.mjs              # generate, upload as WALLET_SECRET_KEY, save a 0600 backup file
//   node scripts/generate-wallet.mjs --no-backup  # same, but keep no local copy (funds are then only swappable, never withdrawable)
//   node scripts/generate-wallet.mjs --dry-run    # generate, show the address only, discard the key
//
// The backup file is solana-keygen compatible (JSON byte array), so it can be
// imported into Phantom / Solflare / `solana` CLI to withdraw funds manually.
// Move it into a password manager and delete it from disk.

import { spawnSync } from "node:child_process";
import { webcrypto as crypto } from "node:crypto";
import { writeFileSync } from "node:fs";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  return "1".repeat(zeros) + digits.reverse().map((d) => ALPHABET[d]).join("");
}

const args = new Set(process.argv.slice(2));
const { privateKey, publicKey } = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", privateKey);
const seed = Buffer.from(jwk.d, "base64url");
const pub = new Uint8Array(await crypto.subtle.exportKey("raw", publicKey));
const secret = new Uint8Array(64);
secret.set(seed, 0);
secret.set(pub, 32);
const address = base58(pub);
const secretB58 = base58(secret);

console.log(`Wallet address: ${address}`);

if (args.has("--dry-run")) {
  console.log("(dry run: secret discarded)");
} else {
  if (!args.has("--no-backup")) {
    const file = `wallet-${address.slice(0, 8)}.keypair.json`;
    writeFileSync(file, JSON.stringify(Array.from(secret)), { mode: 0o600, flag: "wx" });
    console.log(`Backup written to ./${file} (mode 600, gitignored).`);
    console.log("  -> Move it into a password manager, then delete the file.");
  }
  console.log("Uploading secret key with `wrangler secret put WALLET_SECRET_KEY` ...");
  const r = spawnSync("pnpm", ["exec", "wrangler", "secret", "put", "WALLET_SECRET_KEY"], {
    input: secretB58,
    stdio: ["pipe", "inherit", "inherit"],
  });
  if (r.status !== 0) {
    console.error("wrangler secret put failed. Set it manually from the backup file.");
    process.exit(r.status ?? 1);
  }
  console.log("Done. Fund this address with a small amount of SOL only.");
}
secret.fill(0);
