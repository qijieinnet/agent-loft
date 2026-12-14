import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import zlib from "node:zlib";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-loft-backup-test-"));
process.env.AGENT_LOFT_HOME = home;
delete process.env.AGENT_LOFT_BACKUP_DIR;
after(() => fs.rmSync(home, { recursive: true, force: true }));

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const cfgMod = await import("../src/core/config.js");
const users = await import("../src/core/users.js");
const memory = await import("../src/core/memory.js");
const memoSources = await import("../src/core/memo-sources.js");
const backupConfig = await import("../src/core/backup-config.js");
const backupArchive = await import("../src/core/backup-archive.js");
const backupRestore = await import("../src/core/backup-restore.js");
const backupRemote = await import("../src/core/backup-remote.js");
const backup = await import("../src/core/backup.js");

cfgMod.loadConfig();

test("TAR 归档支持超长中文路径与 AES-256-GCM 加解密；错误口令、篡改与 gzip 尾部截断会被拦截", async () => {
  const dir = fs.mkdtempSync(path.join(home, "arc-"));
  const archive = path.join(dir, "sample.tar.gz.enc");
  const plainArchive = path.join(dir, "plain.tar.gz");
  const longPath = "memos/用户目录/" + "超长中文子目录名称_".repeat(8) + "我的笔记.md";
  const payload = Buffer.from("# 你好，全量备份\n内容完整校验！", "utf8");

  const { tarInput, done } = backupArchive.createBackupWritePipeline(archive, "secret-pass-123");
  const writer = new backupArchive.TarWriter(tarInput);
  await writer.addBuffer(longPath, payload);
  await writer.finish();
  await done;

  assert.equal(backupArchive.isEncryptedBackupFile(archive), true);

  // 正确口令解包成功
  const outDir = path.join(dir, "out");
  const extracted = await backupArchive.extractBackupArchive(archive, outDir, { password: "secret-pass-123" });
  assert.equal(extracted.encrypted, true);
  assert.deepEqual(extracted.files, [longPath]);
  assert.equal(fs.readFileSync(path.join(outDir, ...longPath.split("/")), "utf8"), payload.toString("utf8"));

  // 无口令报错
  await assert.rejects(backupArchive.extractBackupArchive(archive, path.join(dir, "no-pass")));
  // 错误口令报错
  await assert.rejects(backupArchive.extractBackupArchive(archive, path.join(dir, "bad-pass"), { password: "wrong-password" }));

  // 篡改密文触发 GCM authTag 校验失败
  const tampered = Buffer.from(fs.readFileSync(archive));
  tampered[40] = (tampered[40]! ^ 0xff) & 0xff;
  const badFile = path.join(dir, "tampered.tar.gz.enc");
  fs.writeFileSync(badFile, tampered);
  await assert.rejects(backupArchive.extractBackupArchive(badFile, path.join(dir, "bad-out"), { password: "secret-pass-123" }));

  // 明文 gzip 截断尾部 4 字节必须报错（不能提前退出跳过尾部校验）
  const pPipe = backupArchive.createBackupWritePipeline(plainArchive);
  const pWriter = new backupArchive.TarWriter(pPipe.tarInput);
  await pWriter.addBuffer("memos/a.md", payload);
  await pWriter.finish();
  await pPipe.done;

  const rawGz = fs.readFileSync(plainArchive);
  const truncatedGz = path.join(dir, "truncated.tar.gz");
  fs.writeFileSync(truncatedGz, rawGz.subarray(0, rawGz.length - 4));
  await assert.rejects(backupArchive.extractBackupArchive(truncatedGz, path.join(dir, "trunc-out")));
});

test("全量备份整合 DB + 本地备忘录（含图片与回收站开关）+ 核心配置，并支持加密切换与选择性恢复", async () => {
  const u = users.createUser({ name: `u_${Date.now()}`, password: "password-123", role: "admin" });
  memory.addMemoryItem(u.id, "这是一条需要备份的长期记忆", "user");

  const localVault = memoSources.parseMemoSource({ name: "我的本地知识库", kind: "local" });
  memoSources.addMemoSource(u.id, localVault);
  const vaultDir = memoSources.localMemoDir(u.id, localVault.id);
  fs.mkdirSync(path.join(vaultDir, "工作", "assets"), { recursive: true });
  fs.mkdirSync(path.join(vaultDir, ".agent-loft-trash", "11111111-1111-1111-1111-111111111111"), { recursive: true });
  fs.writeFileSync(path.join(vaultDir, "工作", "架构方案.md"), "# 架构\n本地备忘录正文", "utf8");
  fs.writeFileSync(path.join(vaultDir, "工作", "assets", "pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  fs.writeFileSync(
    path.join(vaultDir, ".agent-loft-trash", "11111111-1111-1111-1111-111111111111", "已删笔记.md"),
    "回收站内容",
    "utf8",
  );
  // 临时文件应被忽略
  fs.writeFileSync(path.join(vaultDir, "draft.tmp"), "ignore me", "utf8");

  // 1. 默认配置（明文，包含备忘录、回收站、配置）
  const plainInfo = await backup.backupNow(Date.now(), { syncRemotes: false });
  assert.ok(plainInfo.name.endsWith(".tar.gz"));
  assert.equal(plainInfo.format, "full");
  assert.equal(plainInfo.encrypted, false);
  const plainFile = path.join(backup.backupDir(), plainInfo.name);
  const preview = await backupRestore.restoreBackupArchive(plainFile, { dryRun: true });
  assert.equal(preview.format, "full");
  assert.ok(preview.restored.includes("db/agent-loft.db"));
  assert.ok(preview.restored.includes("config/config.json"));
  assert.ok(preview.restored.includes("config/data/users.json"));
  assert.ok(preview.restored.some((p) => p.endsWith("工作/架构方案.md")));
  assert.ok(preview.restored.some((p) => p.endsWith("工作/assets/pic.png")));
  assert.ok(preview.restored.some((p) => p.includes(".agent-loft-trash")));
  assert.ok(preview.restored.some((p) => p.startsWith("memo-sources/")));
  assert.ok(!preview.restored.some((p) => p.endsWith("draft.tmp")));

  // 2. 开启加密 + 关闭回收站备份，同一天再次备份应替换掉明文文件
  const nextCfg = structuredClone(cfgMod.config());
  nextCfg.backup = backupConfig.mergeBackupConfigPatch(nextCfg.backup, {
    includeMemoTrash: false,
    encryptionPassword: "my-strong-password",
  });
  cfgMod.saveConfig(nextCfg);

  const encInfo = await backup.backupNow(Date.now(), { syncRemotes: false });
  assert.ok(encInfo.name.endsWith(".tar.gz.enc"));
  assert.equal(encInfo.encrypted, true);
  assert.equal(fs.existsSync(plainFile), false, "当天旧明文文件应被新加密归档替换");

  // 3. 恢复到全新目录（先仅恢复 memos，再全量恢复）
  const restoreTarget = fs.mkdtempSync(path.join(home, "restored-home-"));
  const encPath = path.join(backup.backupDir(), encInfo.name);
  const onlyMemos = await backupRestore.restoreBackupArchive(encPath, {
    password: "my-strong-password",
    only: ["memos"],
    targetHome: restoreTarget,
  });
  assert.ok(!onlyMemos.restored.includes("db/agent-loft.db"));
  assert.ok(!onlyMemos.restored.some((p) => p.includes(".agent-loft-trash")));
  const restoredNote = path.join(restoreTarget, "data", "memos", encodeURIComponent(u.id), localVault.id, "工作", "架构方案.md");
  assert.equal(fs.readFileSync(restoredNote, "utf8"), "# 架构\n本地备忘录正文");

  const fullRestore = await backupRestore.restoreBackupArchive(encPath, {
    password: "my-strong-password",
    targetHome: restoreTarget,
  });
  assert.ok(fullRestore.restored.includes("db/agent-loft.db"));
  const restoredDb = new DatabaseSync(path.join(restoreTarget, "data", "agent-loft.db"), { readOnly: true });
  const row = restoredDb.prepare("SELECT text FROM memory_items WHERE user_id = ?").get(u.id) as { text: string };
  restoredDb.close();
  assert.equal(row.text, "这是一条需要备份的长期记忆");

  // 4. 旧版 .db.gz 兼容恢复，以及拒绝伪装的非 SQLite .db.gz
  const legacyDbGz = path.join(restoreTarget, "legacy.db.gz");
  fs.writeFileSync(legacyDbGz, zlib.gzipSync(fs.readFileSync(path.join(restoreTarget, "data", "agent-loft.db"))));
  const legacyTarget = fs.mkdtempSync(path.join(home, "legacy-home-"));
  const legacyRes = await backupRestore.restoreBackupArchive(legacyDbGz, { targetHome: legacyTarget });
  assert.equal(legacyRes.format, "db");
  assert.ok(fs.existsSync(path.join(legacyTarget, "data", "agent-loft.db")));

  const fakeDbGz = path.join(restoreTarget, "fake.db.gz");
  fs.writeFileSync(fakeDbGz, zlib.gzipSync(Buffer.from("not a sqlite file", "utf8")));
  await assert.rejects(backupRestore.restoreBackupArchive(fakeDbGz, { dryRun: true, targetHome: legacyTarget }), /SQLite/);

  // 还原配置
  const cleanCfg = structuredClone(cfgMod.config());
  cleanCfg.backup = backupConfig.mergeBackupConfigPatch(cleanCfg.backup, {
    clearEncryptionPassword: true,
    includeMemoTrash: true,
  });
  cfgMod.saveConfig(cleanCfg);
});

test("恢复严格校验：缺少 manifest、夹带额外文件、运行中实例及中途失败回滚", async () => {
  const dir = fs.mkdtempSync(path.join(home, "strict-restore-"));

  // 1. 缺少 manifest.json 的归档拒绝
  const noManifest = path.join(dir, "no-manifest.tar.gz");
  const p1 = backupArchive.createBackupWritePipeline(noManifest);
  const w1 = new backupArchive.TarWriter(p1.tarInput);
  await w1.addBuffer("memos/u1/v1/a.md", Buffer.from("hello"));
  await w1.finish();
  await p1.done;
  await assert.rejects(backupRestore.restoreBackupArchive(noManifest, { dryRun: true }), /manifest\.json/);

  // 2. 含未登记额外文件的归档拒绝
  const extraFile = path.join(dir, "extra.tar.gz");
  const p2 = backupArchive.createBackupWritePipeline(extraFile);
  const w2 = new backupArchive.TarWriter(p2.tarInput);
  const sha = await w2.addBuffer("memos/u1/v1/a.md", Buffer.from("hello"));
  await w2.addBuffer("memos/u1/v1/unlisted.md", Buffer.from("sneaky"));
  await w2.addBuffer(
    "manifest.json",
    Buffer.from(
      JSON.stringify({
        format: 2,
        createdAt: Date.now(),
        fileCount: 1,
        files: [{ path: "memos/u1/v1/a.md", section: "memos", size: 5, sha256: sha }],
      }),
    ),
  );
  await w2.finish();
  await p2.done;
  await assert.rejects(backupRestore.restoreBackupArchive(extraFile, { dryRun: true }), /额外文件/);

  // 3. 生成一份合法全量归档用于测试运行态检查与失败回滚
  const info = await backup.backupNow(Date.now(), { syncRemotes: false });
  const goodArchive = path.join(backup.backupDir(), info.name);
  const liveHome = fs.mkdtempSync(path.join(home, "live-home-"));
  fs.mkdirSync(path.join(liveHome, "data", "automation"), { recursive: true });
  fs.writeFileSync(path.join(liveHome, "data", "automation", "token"), "running");

  await assert.rejects(
    backupRestore.restoreBackupArchive(goodArchive, { targetHome: liveHome }),
    /仍在运行/,
  );

  // 4. 失败回滚：在目标位置放入旧 config.json，并把目标 data/users.json 设为目录制造覆盖失败，验证旧文件完整保留
  fs.rmSync(path.join(liveHome, "data", "automation"), { recursive: true, force: true });
  fs.writeFileSync(path.join(liveHome, "config.json"), '{"old":true}', "utf8");
  fs.writeFileSync(path.join(liveHome, "data", "agent-loft.db"), "OLD_DB_CONTENT", "utf8");
  fs.mkdirSync(path.join(liveHome, "data", "users.json"), { recursive: true });

  await assert.rejects(
    backupRestore.restoreBackupArchive(goodArchive, { targetHome: liveHome }),
    /不是普通文件/,
  );
  assert.equal(fs.readFileSync(path.join(liveHome, "config.json"), "utf8"), '{"old":true}', "回滚后旧 config.json 必须完整保留");
  assert.equal(fs.readFileSync(path.join(liveHome, "data", "agent-loft.db"), "utf8"), "OLD_DB_CONTENT", "回滚后旧 DB 必须完整保留");
});

test("配置脱敏与密钥边界：编辑名称沿用旧密钥，但修改服务地址/存储桶/账号必须重填密钥", () => {
  const initial = backupConfig.mergeBackupConfigPatch(backupConfig.defaultBackupConfig(), {
    encryptionPassword: "enc-password-1",
    targets: [
      {
        id: "t_dav",
        name: "NAS",
        kind: "webdav",
        endpoint: "https://nas.local/dav/",
        username: "alice",
        secret: "dav-secret-999",
        prefix: "/backups/loft/",
      },
      {
        id: "t_s3",
        name: "R2",
        kind: "s3",
        endpoint: "https://r2.example.com/",
        bucket: "bucket-a",
        region: "auto",
        username: "ak-1",
        secret: "sk-1",
      },
    ],
  });
  const pub = backupConfig.publicBackupConfig(initial);
  assert.equal(pub.hasEncryptionPassword, true);
  assert.equal("encryptionPassword" in pub, false);
  assert.equal(pub.targets[0]!.hasSecret, true);
  assert.equal("secret" in pub.targets[0]!, false);
  assert.equal(pub.targets[0]!.prefix, "backups/loft");

  // 仅修改名称和 prefix，不传 secret，应沿用旧 secret
  const updated = backupConfig.mergeBackupConfigPatch(initial, {
    targets: [
      {
        id: "t_dav",
        name: "群晖 NAS",
        kind: "webdav",
        endpoint: "https://nas.local/dav/",
        username: "alice",
        prefix: "backups/loft-v2",
      },
    ],
  });
  assert.equal(updated.targets[0]!.name, "群晖 NAS");
  assert.equal(updated.targets[0]!.secret, "dav-secret-999");

  // 修改 WebDAV 服务地址却不传 secret，必须拒绝沿用旧密码
  assert.throws(
    () =>
      backupConfig.parseBackupTarget(
        { id: "t_dav", name: "NAS", kind: "webdav", endpoint: "https://evil.example/dav/", username: "alice" },
        initial.targets[0]!,
      ),
    /重新填写密码/,
  );

  // 修改 S3 存储桶却不传 secret，必须拒绝沿用旧密钥
  assert.throws(
    () =>
      backupConfig.parseBackupTarget(
        { id: "t_s3", name: "R2", kind: "s3", endpoint: "https://r2.example.com/", bucket: "bucket-b", region: "auto", username: "ak-1" },
        initial.targets[1]!,
      ),
    /重新填写 Secret Access Key/,
  );
});

/** 轻量内存 WebDAV 测试服务端 */
async function startMockWebdav(expectedAuth: string) {
  const dirs = new Set<string>(["/dav/"]);
  const files = new Map<string, Buffer>();
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401);
      res.end("Unauthorized");
      return;
    }
    const urlPath = decodeURIComponent(new URL(req.url!, "http://127.0.0.1").pathname);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);

    if (req.method === "MKCOL") {
      const dir = urlPath.endsWith("/") ? urlPath : urlPath + "/";
      if (dirs.has(dir)) {
        res.writeHead(405);
        res.end();
        return;
      }
      dirs.add(dir);
      res.writeHead(201);
      res.end();
      return;
    }
    if (req.method === "PUT") {
      files.set(urlPath, body);
      res.writeHead(201);
      res.end();
      return;
    }
    if (req.method === "DELETE") {
      if (files.delete(urlPath)) res.writeHead(204);
      else res.writeHead(404);
      res.end();
      return;
    }
    if (req.method === "PROPFIND") {
      const dir = urlPath.endsWith("/") ? urlPath : urlPath + "/";
      if (!dirs.has(dir)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const items: string[] = [
        `<d:response><d:href>${dir}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>`,
      ];
      for (const [p, buf] of files.entries()) {
        if (!p.startsWith(dir)) continue;
        const rest = p.slice(dir.length);
        if (!rest || rest.includes("/")) continue;
        items.push(
          `<d:response><d:href>${p}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${buf.length}</d:getcontentlength></d:prop></d:propstat></d:response>`,
        );
      }
      res.writeHead(207, { "content-type": "application/xml" });
      res.end(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${items.join("")}</d:multistatus>`);
      return;
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { server, port, files, dirs };
}

/** 轻量内存 S3 测试服务端（严格校验 ListObjectsV2 根路径、SigV4 签名，支持模拟 HTTP 200 XML Error） */
async function startMockS3(opts: { failCompleteWith200Error?: boolean } = {}) {
  const objects = new Map<string, Buffer>();
  const uploads = new Map<string, { key: string; parts: Map<number, { etag: string; data: Buffer }> }>();
  let multipartCount = 0;
  let abortedCount = 0;

  const server = http.createServer(async (req, res) => {
    assert.ok(String(req.headers.authorization ?? "").startsWith("AWS4-HMAC-SHA256 "), "必须带 SigV4 签名头");
    const u = new URL(req.url!, "http://127.0.0.1");
    const pathname = decodeURIComponent(u.pathname);
    const segments = pathname.replace(/^\/+/, "").split("/").filter(Boolean);
    const bucket = segments[0] ?? "";
    const key = segments.slice(1).join("/");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);

    if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
      // 严格校验 H3：ListObjectsV2 的 pathname 必须是 /<bucket>/，不能拼进 prefix
      assert.equal(pathname, `/${bucket}/`, `ListObjectsV2 路径错误：${pathname}`);
      const prefix = u.searchParams.get("prefix") ?? "";
      const items: string[] = [];
      for (const [k, buf] of objects.entries()) {
        if (!k.startsWith(prefix)) continue;
        items.push(`<Contents><Key>${k}</Key><Size>${buf.length}</Size><LastModified>2026-12-14T00:00:00.000Z</LastModified></Contents>`);
      }
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(`<ListBucketResult><Name>${bucket}</Name>${items.join("")}</ListBucketResult>`);
      return;
    }
    if (req.method === "POST" && u.searchParams.has("uploads")) {
      const id = `up-${crypto.randomBytes(4).toString("hex")}`;
      uploads.set(id, { key, parts: new Map() });
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      return;
    }
    if (req.method === "PUT" && u.searchParams.has("uploadId") && u.searchParams.has("partNumber")) {
      const up = uploads.get(u.searchParams.get("uploadId")!);
      if (!up) { res.writeHead(404); res.end(); return; }
      const partNum = Number(u.searchParams.get("partNumber"));
      const etag = `"${crypto.createHash("md5").update(body).digest("hex")}"`;
      up.parts.set(partNum, { etag, data: body });
      res.writeHead(200, { etag });
      res.end();
      return;
    }
    if (req.method === "POST" && u.searchParams.has("uploadId")) {
      if (opts.failCompleteWith200Error) {
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(`<Error><Code>InternalError</Code><Message>merge failed</Message></Error>`);
        return;
      }
      const id = u.searchParams.get("uploadId")!;
      const up = uploads.get(id);
      if (!up) { res.writeHead(404); res.end(); return; }
      const ordered = [...up.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v.data);
      objects.set(up.key, Buffer.concat(ordered));
      uploads.delete(id);
      multipartCount += 1;
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(`<CompleteMultipartUploadResult><Key>${up.key}</Key></CompleteMultipartUploadResult>`);
      return;
    }
    if (req.method === "DELETE" && u.searchParams.has("uploadId")) {
      uploads.delete(u.searchParams.get("uploadId")!);
      abortedCount += 1;
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "PUT") {
      objects.set(key, body);
      res.writeHead(200, { etag: `"${crypto.createHash("md5").update(body).digest("hex")}"` });
      res.end();
      return;
    }
    if (req.method === "DELETE") {
      objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(400);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { server, port, objects, getMultipartCount: () => multipartCount, getAbortedCount: () => abortedCount };
}

test("WebDAV & S3 远端同步：安全策略拦截明文、开启加密禁止上传旧明文、分片上传、改前缀重传与轮转清理", async () => {
  const davAuth = "Basic " + Buffer.from("user1:pass1").toString("base64");
  const dav = await startMockWebdav(davAuth);
  const s3 = await startMockS3();
  try {
    dav.dirs.add("/dav/loft/");
    dav.files.set("/dav/loft/agent-loft-backup-2020-01-01.tar.gz", Buffer.from("old"));
    dav.files.set("/dav/loft/my-important-notes.txt", Buffer.from("keep me"));

    s3.objects.set("backups/agent-loft-backup-2020-01-01.tar.gz", Buffer.from("old"));
    s3.objects.set("backups/unrelated-file.zip", Buffer.from("keep me too"));

    // 先生成一份明文本地备份
    let cfg = structuredClone(cfgMod.config());
    cfg.backup = backupConfig.mergeBackupConfigPatch(cfg.backup, {
      clearEncryptionPassword: true,
      allowUnencryptedRemote: false,
      targets: [
        {
          id: "dav1",
          name: "测试 WebDAV",
          kind: "webdav",
          endpoint: `http://127.0.0.1:${dav.port}/dav/`,
          prefix: "loft",
          username: "user1",
          secret: "pass1",
          enabled: true,
          syncPrune: true,
        },
        {
          id: "s3_1",
          name: "测试 S3",
          kind: "s3",
          endpoint: `http://127.0.0.1:${s3.port}/`,
          bucket: "my-bucket",
          region: "us-east-1",
          prefix: "backups",
          pathStyle: "path",
          username: "AKIA_TEST",
          secret: "SECRET_TEST",
          enabled: true,
          syncPrune: true,
        },
      ],
    });
    cfgMod.saveConfig(cfg);
    await backup.backupNow(Date.now(), { syncRemotes: false });

    // H2：默认未加密且未勾选允许未加密同步时，禁止上传明文包
    const blockedPlain = await backup.syncBackupsNow({ uploadOptions: { retries: 0 } });
    assert.equal(blockedPlain.length, 2);
    assert.ok(blockedPlain.every((r) => !r.ok && r.error?.includes("未设置归档加密口令")));

    // H1：此时开启加密口令，本地仍是旧明文包，同步必须禁止上传旧明文包
    cfg = structuredClone(cfgMod.config());
    cfg.backup = backupConfig.mergeBackupConfigPatch(cfg.backup, { encryptionPassword: "sync-enc-password" });
    cfgMod.saveConfig(cfg);
    const blockedMismatch = await backup.syncBackupsNow({ uploadOptions: { retries: 0 } });
    assert.ok(blockedMismatch.every((r) => !r.ok && r.error?.includes("旧明文包")));

    // 连通性测试（会触发 S3 严格 ListObjectsV2 根路径校验 + 写删探针）
    const davProbe = await backupRemote.testBackupTarget(cfgMod.config().backup.targets[0]!);
    assert.equal(davProbe.ok, true);
    assert.equal(davProbe.remoteCount, 1);

    const s3Probe = await backupRemote.testBackupTarget(cfgMod.config().backup.targets[1]!);
    assert.equal(s3Probe.ok, true);
    assert.equal(s3Probe.remoteCount, 1);

    // 重新执行加密备份并同步（调小分片阈值以实测 S3 Multipart Upload）
    const info = await backup.backupNow(Date.now(), {
      syncRemotes: true,
      awaitSync: true,
      uploadOptions: { multipartThreshold: 1024, partSize: 1024, retries: 0 },
    });
    assert.equal(info.encrypted, true);
    const localBytes = fs.readFileSync(path.join(backup.backupDir(), info.name));

    // WebDAV 与 S3 均收到完整加密归档，旧归档已清，用户文件健在
    assert.ok(dav.files.get(`/dav/loft/${info.name}`)?.equals(localBytes));
    assert.equal(dav.files.has("/dav/loft/agent-loft-backup-2020-01-01.tar.gz"), false);
    assert.equal(dav.files.has("/dav/loft/my-important-notes.txt"), true);

    assert.ok(s3.getMultipartCount() >= 1, "应走 Multipart Upload");
    assert.ok(s3.objects.get(`backups/${info.name}`)?.equals(localBytes));
    assert.equal(s3.objects.has("backups/agent-loft-backup-2020-01-01.tar.gz"), false);
    assert.equal(s3.objects.has("backups/unrelated-file.zip"), true);

    // 再次非强制同步应幂等跳过
    const second = await backup.syncBackupsNow({ uploadOptions: { retries: 0 } });
    assert.ok(second.every((r) => r.ok && r.skipped));

    // M2：修改 S3 前缀后，即使本地文件名和哈希未变，也必须重新上传到新前缀
    cfg = structuredClone(cfgMod.config());
    cfg.backup = backupConfig.mergeBackupConfigPatch(cfg.backup, {
      targets: cfg.backup.targets.map((t) => (t.id === "s3_1" ? { ...t, prefix: "backups-v2" } : t)),
    });
    cfgMod.saveConfig(cfg);
    const afterPrefixChange = await backup.syncBackupsNow({ targetId: "s3_1", uploadOptions: { retries: 0 } });
    assert.equal(afterPrefixChange[0]?.ok, true);
    assert.equal(afterPrefixChange[0]?.skipped, undefined);
    assert.ok(s3.objects.get(`backups-v2/${info.name}`)?.equals(localBytes));
  } finally {
    dav.server.closeAllConnections?.();
    s3.server.closeAllConnections?.();
    dav.server.close();
    s3.server.close();
  }
});

test("H4：S3 分片合并返回 HTTP 200 + Error XML 时判定失败、Abort 分片且绝不删除历史备份", async () => {
  const s3 = await startMockS3({ failCompleteWith200Error: true });
  try {
    s3.objects.set("keep/agent-loft-backup-2020-01-01.tar.gz", Buffer.from("history-must-stay"));

    const cfg = structuredClone(cfgMod.config());
    cfg.backup = backupConfig.mergeBackupConfigPatch(cfg.backup, {
      encryptionPassword: "enc-pass-for-h4",
      targets: [
        {
          id: "s3_err",
          name: "合并报错 S3",
          kind: "s3",
          endpoint: `http://127.0.0.1:${s3.port}/`,
          bucket: "bucket-h4",
          region: "us-east-1",
          prefix: "keep",
          pathStyle: "path",
          username: "AK",
          secret: "SK",
          enabled: true,
          syncPrune: true,
        },
      ],
    });
    cfgMod.saveConfig(cfg);

    await backup.backupNow(Date.now(), { syncRemotes: false });
    const res = await backup.syncBackupsNow({
      targetId: "s3_err",
      force: true,
      uploadOptions: { multipartThreshold: 1024, partSize: 1024, retries: 0 },
    });
    assert.equal(res[0]?.ok, false);
    assert.ok(res[0]?.error?.includes("InternalError"));
    assert.equal(s3.getAbortedCount(), 1, "合并失败必须 AbortMultipartUpload");
    assert.equal(s3.objects.has("keep/agent-loft-backup-2020-01-01.tar.gz"), true, "合并失败绝不能清理历史备份");
  } finally {
    s3.server.closeAllConnections?.();
    s3.server.close();
  }
});

test("远端同步失败不破坏本地备份，错误信息脱敏且触发 backupEvents 告警", async () => {
  const events: Array<{ ok: boolean; stage?: string; error?: string }> = [];
  const listener = (ev: { ok: boolean; stage?: string; error?: string }) => events.push(ev);
  backup.backupEvents.on("finished", listener);

  const badServer = http.createServer((_req, res) => {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("SENSITIVE_INTERNAL_SECRET_DUMP_12345");
  });
  await new Promise<void>((r) => badServer.listen(0, "127.0.0.1", r));
  const port = (badServer.address() as { port: number }).port;

  try {
    const nextCfg = structuredClone(cfgMod.config());
    nextCfg.backup = backupConfig.mergeBackupConfigPatch(nextCfg.backup, {
      encryptionPassword: "enc-pass-for-err",
      targets: [
        {
          id: "bad_dav",
          name: "故障 WebDAV",
          kind: "webdav",
          endpoint: `http://127.0.0.1:${port}/dav/`,
          username: "u",
          secret: "p",
          enabled: true,
        },
      ],
    });
    cfgMod.saveConfig(nextCfg);

    const info = await backup.backupNow(Date.now(), {
      syncRemotes: true,
      awaitSync: true,
      uploadOptions: { retries: 0, retryDelayMs: 10 },
    });
    assert.ok(fs.existsSync(path.join(backup.backupDir(), info.name)));
    const status = backup.backupStatus();
    assert.equal(status.error, undefined, "本地备份不应报失败");
    assert.ok(status.sync.bad_dav?.lastError?.includes("500"));
    assert.equal(status.sync.bad_dav?.lastError?.includes("SENSITIVE_INTERNAL_SECRET_DUMP"), false, "原始正文不应泄露到状态与告警");
    assert.ok(events.some((e) => e.stage === "local" && e.ok === true));
    assert.ok(events.some((e) => e.stage === "remote" && e.ok === false && e.error?.includes("故障 WebDAV")));
  } finally {
    backup.backupEvents.off("finished", listener);
    badServer.closeAllConnections?.();
    badServer.close();
  }
});

test("CLI agent-loft restore 支持加密归档预检与恢复，并拒绝缺少 --only 参数值", async () => {
  const cliPath = path.resolve("bin/cli.js");
  const nextCfg = structuredClone(cfgMod.config());
  nextCfg.backup = backupConfig.mergeBackupConfigPatch(nextCfg.backup, {
    encryptionPassword: "cli-restore-pass",
    targets: [],
  });
  cfgMod.saveConfig(nextCfg);

  const info = await backup.backupNow(Date.now(), { syncRemotes: false });
  const archive = path.join(backup.backupDir(), info.name);
  const targetHome = fs.mkdtempSync(path.join(home, "cli-restore-home-"));

  // M8：--only 缺少参数值必须报错拒绝
  assert.throws(() => {
    execFileSync(process.execPath, [cliPath, "restore", archive, "--only", "--yes"], {
      env: { ...process.env, AGENT_LOFT_HOME: targetHome },
      encoding: "utf8",
      stdio: "pipe",
    });
  });

  const dryOut = execFileSync(process.execPath, [cliPath, "restore", archive, "--password", "cli-restore-pass", "--dry-run"], {
    env: { ...process.env, AGENT_LOFT_HOME: targetHome },
    encoding: "utf8",
  });
  assert.ok(dryOut.includes("归档校验通过"));
  assert.ok(dryOut.includes("db/agent-loft.db"));
  assert.equal(fs.existsSync(path.join(targetHome, "data", "agent-loft.db")), false, "dry-run 不应写入磁盘");

  const runOut = execFileSync(process.execPath, [cliPath, "restore", archive, "--password", "cli-restore-pass", "--yes"], {
    env: { ...process.env, AGENT_LOFT_HOME: targetHome },
    encoding: "utf8",
  });
  assert.ok(runOut.includes("恢复完成"));
  assert.ok(fs.existsSync(path.join(targetHome, "data", "agent-loft.db")));
  assert.ok(fs.existsSync(path.join(targetHome, "config.json")));

  const cleanCfg = structuredClone(cfgMod.config());
  cleanCfg.backup = backupConfig.mergeBackupConfigPatch(cleanCfg.backup, { clearEncryptionPassword: true });
  cfgMod.saveConfig(cleanCfg);
});
