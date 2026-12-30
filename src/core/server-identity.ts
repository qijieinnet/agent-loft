import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dataDir, writeJsonAtomic } from "../home.js";
import { transaction } from "./db.js";

const file = path.join(dataDir, "server-identity.json");
const fingerprintOf = (spki: Buffer) => "sha256:" + crypto.createHash("sha256").update(spki).digest("hex");

function createIdentity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { format: "der", type: "spki" },
    privateKeyEncoding: { format: "der", type: "pkcs8" },
  });
  return {
    serverId: "srv_" + crypto.randomBytes(16).toString("hex"),
    algorithm: "ed25519",
    publicKey: publicKey.toString("base64"),
    privateKey: privateKey.toString("base64"),
    fingerprint: fingerprintOf(publicKey),
    createdAt: Date.now(),
  };
}

type Identity = Readonly<{ serverId: string; fingerprint: string; protocolVersion: 1 }>;
let cached: Identity | undefined;

/** 同一 dataDir 下多个进程首次启动由 SQLite 写锁串行化。损坏时禁止静默换身份。 */
export function serverIdentity(): Identity {
  return cached ??= transaction(() => {
    if (!fs.existsSync(file)) writeJsonAtomic(file, createIdentity(), 0o600);
    if (process.platform !== "win32" && (fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as ReturnType<typeof createIdentity>;
    const key = crypto.createPrivateKey({ key: Buffer.from(data.privateKey, "base64"), format: "der", type: "pkcs8" });
    const pub = crypto.createPublicKey(key).export({ format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519" || data.algorithm !== "ed25519" ||
        typeof data.serverId !== "string" || !/^srv_[a-f0-9]{32}$/.test(data.serverId) ||
        pub.toString("base64") !== data.publicKey || fingerprintOf(pub) !== data.fingerprint) {
      throw new Error("server-identity.json 身份信息不一致");
    }
    return Object.freeze({ serverId: data.serverId, fingerprint: data.fingerprint, protocolVersion: 1 as const });
  });
}
