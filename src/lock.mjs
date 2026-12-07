import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { detectPatch } from "./patcher.mjs";
import { activeVersion, scanVersions } from "./scanner.mjs";
import { compareVersion, exists, readJson } from "./util.mjs";

/**
 * 锁定记录位置：%LOCALAPPDATA%\wb-version-manager\lock.json
 * 记录"期望状态"：哪个版本、它的 app.asar 指纹、补丁是否必须存在。
 * 之后任何一次 lock --verify 都能判断现实是否偏离期望。
 */
export function lockPath() {
  if (process.env.WBVM_LOCK_FILE) return path.resolve(process.env.WBVM_LOCK_FILE);
  const base = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "wb-version-manager")
    : path.join(os.homedir(), ".wb-version-manager");
  return path.join(base, "lock.json");
}

export function readLock() {
  return readJson(lockPath());
}

export function writeLock(obj) {
  const p = lockPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
  return p;
}

/** 流式计算文件 sha256（183 MB 的 asar 约 0.4 s） */
export function sha256File(file) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  const buf = Buffer.alloc(4 * 1024 * 1024);
  try {
    let pos = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
      pos += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * 建立锁定：选定版本 → 计算 asar 指纹 → 记录补丁期望。
 * 不负责写 asar（写盘需要管理员，由 patch 命令完成），只登记与校验。
 */
export function createLock(root, { version, requirePatched = true } = {}) {
  const versions = scanVersions(root);
  if (!versions.length) throw new Error("安装目录下没有可用版本");
  const target = version
    ? versions.find((v) => v.dirName === version || v.version === version)
    : activeVersion(versions);
  if (!target) throw new Error(`找不到版本：${version}`);

  const asarPath = path.join(target.path, "resources", "app.asar");
  const state = detectPatch(asarPath);
  const record = {
    lockedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    root,
    version: target.version,
    dirName: target.dirName,
    path: target.path,
    asar: {
      size: target.asar.bytes,
      sha256: exists(asarPath) ? sha256File(asarPath) : null,
      state: state.state,
      patched: state.state === "patched",
    },
    expected: {
      mustStayPatched: requirePatched,
      forbidNewerVersions: true,
    },
  };
  writeLock(record);
  return record;
}

/**
 * 校验锁定状态。返回 { ok, checks[], fixes[] }。
 * checks: 每项 { name, level: 'ok'|'warn'|'fail', detail }
 */
export function verifyLock() {
  const lock = readLock();
  if (!lock) {
    return { ok: false, lock: null, checks: [{ name: "锁定记录", level: "fail", detail: `不存在（${lockPath()}）` }], fixes: [] };
  }

  const checks = [];
  const fixes = [];
  const root = lock.root;
  const asarPath = path.join(lock.path, "resources", "app.asar");

  // 1. 锁定版本目录是否还在
  if (!exists(lock.path)) {
    checks.push({ name: "锁定版本目录", level: "fail", detail: `已不存在：${lock.path}` });
    fixes.push("目录被删除，锁定失效。可执行 wbvm restore <备份> 或重装该版本后重新 lock。");
    return { ok: false, lock, checks, fixes };
  }
  checks.push({ name: "锁定版本目录", level: "ok", detail: lock.path });

  // 2. asar 补丁状态
  const state = detectPatch(asarPath);
  if (lock.expected.mustStayPatched) {
    if (state.state === "patched") {
      checks.push({ name: "自动更新补丁", level: "ok", detail: "仍为 patched（更新检查路径已改）" });
    } else if (state.state === "original") {
      checks.push({ name: "自动更新补丁", level: "fail", detail: "已被还原成 original —— 客户端会重新检查更新" });
      fixes.push("重新打补丁：以管理员运行 apply_asar_patch.cmd，或 wbvm patch --all；再完全退出客户端重启。");
    } else {
      checks.push({ name: "自动更新补丁", level: "warn", detail: `状态未知（${state.state}）` });
    }
  } else {
    checks.push({ name: "自动更新补丁", level: "ok", detail: "锁定未要求补丁（仅记录状态：" + state.state + "）" });
  }

  // 3. asar 指纹是否与锁定时一致（能发现"被换成了别的版本文件"）
  if (lock.asar?.sha256 && exists(asarPath)) {
    const now = sha256File(asarPath);
    if (now === lock.asar.sha256) {
      checks.push({ name: "asar 指纹", level: "ok", detail: now.slice(0, 16) + "…" });
    } else if (state.state === "patched" && lock.asar.state !== "patched") {
      checks.push({ name: "asar 指纹", level: "ok", detail: "与锁定时不同，但补丁已打（属预期变更）" });
    } else {
      checks.push({ name: "asar 指纹", level: "warn", detail: `与锁定时不一致：${now.slice(0, 16)}…` });
      fixes.push("指纹变化说明 asar 被替换/还原过。补齐丁即可，无需重装。");
    }
  }

  // 4. 是否出现了比锁定版本更新的目录（官方升级落地）
  let newer = [];
  try {
    newer = scanVersions(root).filter((v) => compareVersion(v.version, lock.version) > 0);
  } catch {
    newer = [];
  }
  if (newer.length && lock.expected.forbidNewerVersions) {
    checks.push({
      name: "新版本目录",
      level: "warn",
      detail: `发现更新版本：${newer.map((v) => v.version).join(", ")}（launcher 默认会启动最新）`,
    });
    fixes.push(`如需继续锁在 ${lock.version}：wbvm launch ${lock.version} 启动指定版本；或删除新版本目录（wbvm prune --keep 0 --protect ${lock.version}）。`);
  } else {
    checks.push({ name: "新版本目录", level: "ok", detail: "没有比锁定版本更新的目录" });
  }

  const ok = checks.every((c) => c.level !== "fail");
  return { ok, lock, checks, fixes };
}

export function removeLock() {
  const p = lockPath();
  if (!exists(p)) return { removed: false, path: p };
  fs.rmSync(p, { force: true });
  return { removed: true, path: p };
}
