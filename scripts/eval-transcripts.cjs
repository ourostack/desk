"use strict";

// Keeps a hosted eval run's transcripts private on a public repository (ourostack/desk#4207). The hosted runner holds only a public key:
// it encrypts each round's --keep folder and uploads that one file, and whoever scores opens it with the private key on their own machine.
//
// A file is: the format line, the length of the wrapped key (2 bytes), a fresh AES-256 key wrapped with RSA-OAEP (SHA-256), a 12-byte
// nonce, the folder's .tar.gz under AES-256-GCM, and its 16-byte tag. GCM's tag also covers the format line.

const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const usage = `usage:
  node scripts/eval-transcripts.cjs key <new private key file>             make a key pair; prints the public key to dispatch with
  node scripts/eval-transcripts.cjs open <private key file> <folder> <file.sealed>...
                                                                           decrypt each file into <folder>
  node scripts/eval-transcripts.cjs check                                  (hosted run) check the public key in TRANSCRIPTS_KEY
  node scripts/eval-transcripts.cjs seal <folder of keep-r* folders> <to>  (hosted run) encrypt each one to TRANSCRIPTS_KEY`;
const format = Buffer.from("desk-eval-transcripts-1\n");
const oaep = { padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" };
const smallestKey = 3072;
const biggestFolder = 2 ** 30;

// No message repeats what was pasted: it could be the private half, and the log is public.
function readPublicKey(text = "") {
  const der = Buffer.from(text.trim(), "base64");
  let isPrivate = /PRIVATE KEY/u.test(text);
  try { isPrivate = crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" }) !== null; } catch { /* as it should be */ }
  if (isPrivate) throw new Error("that is a PRIVATE key, and a run's inputs are public. Don't use it again: make a new pair with `node scripts/eval-transcripts.cjs key <file>` and pass the public key it prints");
  let key = null;
  try { key = crypto.createPublicKey({ key: der, format: "der", type: "spki" }); } catch { /* reported below */ }
  if (key?.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails.modulusLength < smallestKey) {
    throw new Error("transcripts_key isn't a public key from `node scripts/eval-transcripts.cjs key <file>`. Pass the whole line it printed");
  }
  return key;
}

function encrypt(publicKey, plain) {
  const secret = crypto.randomBytes(32);
  const nonce = crypto.randomBytes(12);
  const wrapped = crypto.publicEncrypt({ key: publicKey, ...oaep }, secret);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(wrapped.length);
  const cipher = crypto.createCipheriv("aes-256-gcm", secret, nonce).setAAD(format);
  return Buffer.concat([format, length, wrapped, nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

function decrypt(privateKey, sealed) {
  if (!sealed.subarray(0, format.length).equals(format)) throw new Error("not a sealed transcript file");
  try {
    const start = format.length + 2;
    const end = start + sealed.readUInt16BE(format.length);
    const secret = crypto.privateDecrypt({ key: privateKey, ...oaep }, sealed.subarray(start, end));
    const decipher = crypto.createDecipheriv("aes-256-gcm", secret, sealed.subarray(end, end + 12), { authTagLength: 16 });
    decipher.setAAD(format).setAuthTag(sealed.subarray(-16));
    return Buffer.concat([decipher.update(sealed.subarray(end + 12, -16)), decipher.final()]);
  } catch {
    throw new Error("doesn't open with this private key, or the file was cut short or changed");
  }
}

function makeKey(file) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: smallestKey, publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  fs.writeFileSync(file, privateKey, { mode: 0o600, flag: "wx" });
  console.error(`Private key saved in ${file}. Keep it off GitHub: nothing else opens the transcripts. Start the run with -f transcripts_key=<the line below>`);
  console.log(publicKey.toString("base64"));
}

// Everything goes through memory, so nothing readable is ever written where the upload looks. A folder that can't be sealed whole is named,
// the others still go, and the step ends red.
function seal(from, to, key) {
  const publicKey = readPublicKey(key);
  fs.mkdirSync(to, { recursive: true });
  const folders = fs.readdirSync(from).filter((name) => name.startsWith("keep-r")).sort();
  const failed = [];
  for (const name of folders) {
    // tar's own messages could name what is inside, so they stay out of the public log.
    const tar = spawnSync("tar", ["-czf", "-", "-C", from, name], { maxBuffer: biggestFolder, stdio: ["ignore", "pipe", "ignore"] });
    try {
      if (!tar.stdout) throw tar.error;
      fs.writeFileSync(path.join(to, `${name}.sealed`), encrypt(publicKey, tar.stdout));
      if (tar.status !== 0) failed.push(name);
    } catch (error) {
      failed.push(`${name} (${error.code})`);
    }
  }
  console.log(folders.length === 0 ? "No round started, so there are no transcripts to keep." : `Encrypted ${folders.length - failed.length} of ${folders.length} round folders.`);
  if (failed.length > 0) throw new Error(`not encrypted whole: ${failed.join(", ")}. What could be read of them is still uploaded`);
}

function open(keyFile, to, files) {
  const privateKey = crypto.createPrivateKey(fs.readFileSync(keyFile));
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  const failed = [];
  for (const file of files) {
    const folder = path.join(to, path.basename(file, ".sealed"));
    try {
      if (fs.existsSync(folder)) throw new Error(`${folder} is already there. Open into a new folder`);
      const plain = decrypt(privateKey, fs.readFileSync(file));
      const tar = spawnSync("tar", ["-xzf", "-", "-C", to], { input: plain, encoding: "utf8" });
      if (tar.status !== 0) throw new Error(`decrypted, but tar could not unpack it whole, so ${folder} may lack files: ${tar.stderr?.trim() || tar.error.message}`);
      console.log(folder);
    } catch (error) {
      failed.push(`${file}: ${error.message}`);
    }
  }
  if (failed.length > 0) throw new Error(failed.join("\n"));
}

function main([command, ...args], env) {
  if (command === "key" && args.length === 1) return makeKey(args[0]);
  if (command === "open" && args.length >= 3) return open(args[0], args[1], args.slice(2));
  if (command === "check" && args.length === 0) return void readPublicKey(env.TRANSCRIPTS_KEY);
  if (command === "seal" && args.length === 2) return seal(args[0], args[1], env.TRANSCRIPTS_KEY);
  throw new Error(usage);
}

try {
  main(process.argv.slice(2), process.env);
} catch (error) {
  console.error(error.message === usage ? usage : `eval-transcripts: ${error.message}`);
  process.exitCode = 1;
}
