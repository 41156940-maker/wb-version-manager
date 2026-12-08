import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { inspectVersion, resolveRoot, scan, scanVersions } from "../src/scanner.mjs";
import { detectPatch, findOccurrences, patchAsar, restoreAsar } from "../src/patcher.mjs";
import { backupVersion, listBackups, pruneVersions, restoreBackup } from "../src/backup.mjs";
import { compareVersion, humanSize } from "../src/util.mjs";
import { createLock, lockPath, readLock, removeLock, sha256File, updateChannelEvidence, updateLockExpected, verifyLock } from "../src/lock.mjs";
import { clearStartupForceAutoUpdate, readSwitchState, setStartupForceAutoUpdate } from "../src/appconfig.mjs";
import { probeWritable, updateDownloadDirs } from "../src/netblock.mjs";

const TMP = path.join(os.tmpdir(), `wbvm-test-${process.pid}-${Date.now()}`);
const ROOT = path.join(TMP, "WorkBuddy");
process.env.WBVM_LOCK_FILE = path.join(TMP, "lock.json");
const UPD_DIR = path.join(TMP, "updlogs");
process.env.WBVM_UPDATE_LOG_DIR = UPD_DIR;
const APP_CFG = path.join(TMP, "app-config.json");
process.env.WBVM_APP_CONFIG = APP_CFG;
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  FAIL ${name}`);
    console.log(`       ${err.message}`);
  }
}

function makeVersion(dirName, version, { needle = 2, extra = "" } = {}) {
  const dir = path.join(ROOT, "versions", dirName);
  fs.mkdirSync(path.join(dir, "resources"), { recursive: true });
  fs.writeFileSync(path.join(dir, "WorkBuddy-app.exe"), "stub-exe");
  fs.writeFileSync(path.join(dir, "version"), "37.10.3-43");
  fs.mkdirSync(path.join(dir, "locales"), { recursive: true });
  fs.writeFileSync(path.join(dir, "locales", "en-US.pak"), extra || "x".repeat(1024));
  const manifest = {
    version: "1",
    appVersion: version,
    generatedAt: "2026-12-02T17:54:29.226Z",
    fileCount: 3,
    files: ["WorkBuddy-app.exe", "resources/app.asar"],
  };
  fs.writeFileSync(path.join(dir, "resources", "install-manifest.json"), JSON.stringify(manifest, null, 2));
  // asar 里放两处更新检查字符串 + 填充，模拟真实布局中的大文件偏移
  const pad = "A".repeat(4096);
  const body =
    `${pad}/v2/update?platform=` + "x".repeat(10) + pad + "/v2/update?platform=" + "y".repeat(10) + pad;
  fs.writeFileSync(path.join(dir, "resources", "app.asar"), body, "latin1");
  return dir;
}

console.log("wb-version-manager / tests\n");
fs.rmSync(TMP, { recursive: true, force: true });
makeVersion("5.1.0", "5.1.0");
makeVersion("5.2.0", "5.2.0");
const fakeAsar = path.join(ROOT, "versions", "5.1.0", "resources", "app.asar");
const originalSize = fs.statSync(fakeAsar).size;

test("compareVersion 语义化排序", () => {
  assert.equal(compareVersion("5.12.3", "5.2.0"), 1);
  assert.equal(compareVersion("5.2.0", "5.2.0"), 0);
  assert.equal(compareVersion("5.9.0", "5.10.0"), -1);
});

test("humanSize", () => {
  assert.equal(humanSize(0), "0 B");
  assert.equal(humanSize(1536), "1.5 KB");
});

test("resolveRoot 识别安装根", () => {
  assert.equal(resolveRoot(ROOT), path.resolve(ROOT));
});

test("scanVersions 扫描到两个版本并降序", () => {
  const list = scanVersions(ROOT);
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((v) => v.version), ["5.2.0", "5.1.0"]);
  assert.equal(list[0].hasAppExe, true);
  assert.equal(list[0].manifestOk, true);
  assert.ok(list[0].bytes > 0);
});

test("scan 报告汇总字段", () => {
  const r = scan(ROOT);
  assert.equal(r.count, 2);
  assert.equal(r.active, "5.2.0");
  assert.ok(r.totalBytes > 0);
});

test("inspectVersion 读到 Chromium 版本", () => {
  const v = inspectVersion(ROOT, "5.1.0");
  assert.equal(v.chromedir, "37.10.3-43");
  assert.equal(v.asar.exists, true);
});

test("findOccurrences 命中全部位置", () => {
  const hits = findOccurrences(fakeAsar);
  assert.equal(hits.length, 2);
  assert.ok(hits[0] < hits[1]);
});

test("detectPatch 初始为 original", () => {
  assert.equal(detectPatch(fakeAsar).state, "original");
});

test("patchAsar 等长替换且命中 2 处", () => {
  const r = patchAsar(fakeAsar);
  assert.equal(r.ok, true);
  assert.equal(r.changed, 2);
  assert.equal(fs.statSync(fakeAsar).size, originalSize);
  assert.equal(detectPatch(fakeAsar).state, "patched");
  assert.ok(fs.existsSync(r.backup));
});

test("patchAsar 幂等：已补丁返回 alreadyPatched", () => {
  const r = patchAsar(fakeAsar);
  assert.equal(r.alreadyPatched, true);
  assert.equal(r.changed, 0);
});

test("restoreAsar 还原回 original", () => {
  const r = restoreAsar(fakeAsar);
  assert.equal(r.ok, true);
  assert.equal(detectPatch(fakeAsar).state, "original");
  assert.equal(fs.statSync(fakeAsar).size, originalSize);
});

test("backupVersion + listBackups", () => {
  const v = inspectVersion(ROOT, "5.1.0");
  const dest = path.join(TMP, "backups");
  const r = backupVersion(v, { destDir: dest });
  assert.equal(r.ok, true);
  assert.ok(r.files >= 3);
  const list = listBackups(dest);
  assert.equal(list.length, 1);
  assert.equal(list[0].version, "5.1.0");
});

test("restoreBackup 目标已存在时拒绝", () => {
  const dest = path.join(TMP, "backups");
  const b = listBackups(dest)[0];
  assert.throws(() => restoreBackup(b.path, path.join(ROOT, "versions")), /目标已存在/);
});

test("lock: 打补丁后建立锁定并通过校验", () => {
  patchAsar(fakeAsar);
  const rec = createLock(ROOT, { version: "5.1.0" });
  assert.equal(rec.asar.patched, true);
  assert.equal(rec.expected.mustStayPatched, true);
  assert.equal(rec.asar.sha256, sha256File(fakeAsar));
  const v = verifyLock();
  assert.equal(v.ok, true);
  assert.ok(v.checks.every((c) => c.level !== "fail"));
  assert.equal(v.checks.length, 5);
});

test("lock: asar 被还原后校验失败并给出修复建议", () => {
  restoreAsar(fakeAsar);
  const v = verifyLock();
  assert.equal(v.ok, false);
  assert.ok(v.checks.some((c) => c.level === "fail" && c.name.includes("补丁")));
  assert.ok(v.fixes.some((f) => f.includes("补丁")));
});

test("lock: 出现更新版本时给出警告", () => {
  patchAsar(fakeAsar);
  createLock(ROOT, { version: "5.1.0" });
  const v = verifyLock();
  const newer = v.checks.find((c) => c.name === "新版本目录");
  assert.equal(newer.level, "warn");
  assert.ok(newer.detail.includes("5.2.0"));
});

test("unlock: 移除锁定记录", () => {
  const r = removeLock();
  assert.equal(r.removed, true);
  assert.equal(readLock(), null);
  assert.ok(lockPath().endsWith("lock.json"));
});

function writeUpdateLog(sessions) {
  fs.mkdirSync(UPD_DIR, { recursive: true });
  const lines = [];
  for (const s of sessions) {
    lines.push("=".repeat(80), `  Session started at ${s.start}`, "=".repeat(80));
    for (const st of s.statuses) {
      lines.push(`[${s.start}] [INFO ] [UpdateHttp] done origin=https://www.workbuddy.cn via=node(direct) status=${st} elapsedMs=90`);
    }
  }
  const p = path.join(UPD_DIR, "update-20990101.log");
  fs.writeFileSync(p, lines.join("\n"), "utf8");
  return p;
}

test("appconfig: 写入关闭开关并留备份，二次写入幂等", () => {
  fs.writeFileSync(APP_CFG, JSON.stringify({ locale: "zh-CN", sandboxSafetyEnabled: true }, null, 2), "utf8");
  const r1 = setStartupForceAutoUpdate(false);
  assert.equal(r1.changed, true);
  assert.ok(r1.backup && fs.existsSync(r1.backup));
  const st = readSwitchState();
  assert.equal(st.enabled, false);
  assert.equal(st.present, true);
  const cfg = JSON.parse(fs.readFileSync(APP_CFG, "utf8"));
  assert.equal(cfg.locale, "zh-CN");
  assert.equal(cfg.startupForceAutoUpdate, false);
  const r2 = setStartupForceAutoUpdate(false);
  assert.equal(r2.changed, false);
});

test("appconfig: dry-run 不落盘", () => {
  const before = fs.readFileSync(APP_CFG, "utf8");
  const r = setStartupForceAutoUpdate(true, { dryRun: true });
  assert.equal(r.after, true);
  assert.equal(fs.readFileSync(APP_CFG, "utf8"), before);
});

test("appconfig: 撤销后两个键都被移除", () => {
  const r = clearStartupForceAutoUpdate();
  assert.equal(r.changed, true);
  const cfg = JSON.parse(fs.readFileSync(APP_CFG, "utf8"));
  assert.equal("startupForceAutoUpdate" in cfg, false);
  assert.equal("startupForceAutoUpdateSystemDefault" in cfg, false);
  assert.equal(readSwitchState().present, false);
});

test("lock --verify: 期望配置关闭但键已消失 → fail", () => {
  createLock(ROOT, { version: "5.1.0", requirePatched: false, configGuard: true });
  const v = verifyLock();
  const ch = v.checks.find((c) => c.name === "启动强制更新开关");
  assert.equal(ch.level, "fail");
  assert.equal(v.ok, false);
});

test("lock --verify: 配置写回 false 后恢复正常", () => {
  setStartupForceAutoUpdate(false);
  const v = verifyLock();
  const ch = v.checks.find((c) => c.name === "启动强制更新开关");
  assert.equal(ch.level, "ok");
  assert.equal(v.ok, true);
});

test("updateLockExpected 只改期望字段", () => {
  const rec = updateLockExpected({ configStartupForceOff: false });
  assert.equal(rec.expected.configStartupForceOff, false);
  assert.equal(rec.expected.forbidNewerVersions, true);
  assert.equal(rec.version, "5.1.0");
});

test("updateChannelEvidence: 重启会话只有 404 → 通道已堵", () => {
  const start = new Date(Date.now() + 30_000).toISOString();
  writeUpdateLog([{ start, statuses: [404, 404] }]);
  const ev = updateChannelEvidence(new Date().toISOString());
  assert.equal(ev.pending, false);
  assert.equal(ev.alive, false);
  assert.equal(ev.status404, 2);
  assert.equal(ev.lastStatus, 404);
});

test("updateChannelEvidence: 重启会话仍有 204 → 通道仍通", () => {
  const start = new Date(Date.now() + 30_000).toISOString();
  writeUpdateLog([{ start, statuses: [404, 204] }]);
  const ev = updateChannelEvidence(new Date().toISOString());
  assert.equal(ev.alive, true);
  assert.equal(ev.status204, 1);
});

test("updateChannelEvidence: 旧会话的 204 不计入最新会话", () => {
  const oldStart = "2026-01-01T00:00:00.000Z";
  const newStart = new Date(Date.now() + 30_000).toISOString();
  writeUpdateLog([
    { start: oldStart, statuses: [204] },
    { start: newStart, statuses: [404] },
  ]);
  const ev = updateChannelEvidence(new Date().toISOString());
  assert.equal(ev.sessionStart, newStart);
  assert.equal(ev.status204, 0);
  assert.equal(ev.alive, false);
});

test("updateChannelEvidence: 会话启动早于锁定时间 → pending", () => {
  writeUpdateLog([{ start: "2026-01-01T00:00:00.000Z", statuses: [204] }]);
  const ev = updateChannelEvidence(new Date().toISOString());
  assert.equal(ev.pending, true);
});

test("lock --verify: 重启后仍出现 204 判定失败", () => {
  const start = new Date(Date.now() + 30_000).toISOString();
  writeUpdateLog([{ start, statuses: [204] }]);
  createLock(ROOT, { version: "5.1.0" });
  const v = verifyLock();
  const ch = v.checks.find((c) => c.name === "更新通道实测");
  assert.equal(ch.level, "fail");
  assert.equal(v.ok, false);
});

test("pruneVersions dry-run 不改动磁盘", () => {
  const before = fs.readdirSync(path.join(ROOT, "versions")).length;
  const r = pruneVersions(scanVersions(ROOT), { keep: 1, dryRun: true });
  assert.equal(r.removed.length, 1);
  assert.equal(r.retained.length, 1);
  assert.equal(fs.readdirSync(path.join(ROOT, "versions")).length, before);
});

test("pruneVersions 保留最新版本后删除旧版本", () => {
  const r = pruneVersions(scanVersions(ROOT), { keep: 1 });
  assert.equal(r.removed.length, 1);
  const left = fs.readdirSync(path.join(ROOT, "versions"));
  assert.deepEqual(left, ["5.2.0"]);
});

// ---------- netblock：下载目录枚举与写探测 ----------
test("updateDownloadDirs 只认 workbuddy-update-* 目录", () => {
  const root = path.join(TMP, "client-tmp");
  fs.mkdirSync(path.join(root, "workbuddy-update-x64-workbuddy"), { recursive: true });
  fs.mkdirSync(path.join(root, "workbuddy-update-arm64-workbuddy"), { recursive: true });
  fs.mkdirSync(path.join(root, "unrelated-dir"), { recursive: true });
  fs.writeFileSync(path.join(root, "workbuddy-update-x64-file"), "not a dir");
  const dirs = updateDownloadDirs(root).map((d) => path.basename(d)).sort();
  assert.deepEqual(dirs, ["workbuddy-update-arm64-workbuddy", "workbuddy-update-x64-workbuddy"]);
});

test("updateDownloadDirs 根目录不存在时返回空数组（不抛异常）", () => {
  assert.deepEqual(updateDownloadDirs(path.join(TMP, "no-such-root")), []);
});

test("probeWritable 对可写目录返回 true 且不留残留文件", () => {
  const dir = path.join(TMP, "writable-probe");
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(probeWritable(dir), true);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("probeWritable 对不存在的目录返回 false", () => {
  assert.equal(probeWritable(path.join(TMP, "does-not-exist")), false);
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
