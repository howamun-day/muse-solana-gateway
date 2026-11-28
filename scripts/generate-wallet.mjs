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
import { writeFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

const args = new Set(process.argv.slice(2));
const keypair = Keypair.generate();
const address = keypair.publicKey.toBase58();

console.log(`Wallet address: ${address}`);

if (args.has("--dry-run")) {
  console.log("(dry run: secret discarded)");
} else {
  if (!args.has("--no-backup")) {
    const file = `wallet-${address.slice(0, 8)}.keypair.json`;
    writeFileSync(file, JSON.stringify(Array.from(keypair.secretKey)), { mode: 0o600, flag: "wx" });
    console.log(`Backup written to ./${file} (mode 600, gitignored).`);
    console.log("  -> Move it into a password manager, then delete the file.");
  }
  console.log("Uploading secret key with `wrangler secret put WALLET_SECRET_KEY` ...");
  const r = spawnSync("pnpm", ["exec", "wrangler", "secret", "put", "WALLET_SECRET_KEY"], {
    input: bs58.encode(keypair.secretKey),
    stdio: ["pipe", "inherit", "inherit"],
  });
  if (r.status !== 0) {
    console.error("wrangler secret put failed. Set it manually from the backup file.");
    process.exit(r.status ?? 1);
  }
  console.log("Done. Fund this address with a small amount of SOL only.");
}
keypair.secretKey.fill(0);
