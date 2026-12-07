import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { detectPatch } from "./patcher.mjs";
import { activeVersion, scanVersions } from "./scanner.mjs";
import { clearStartupForceAutoUpdate, readSwitchState, setStartupForceAutoUpdate } from "./appconfig.mjs";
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
export function createLock(root, { version, requirePatched = true, configGuard = false } = {}) {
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
      configStartupForceOff: configGuard,
    },
  };
  writeLock(record);
  return record;
}

/** 更新日志目录：%USERPROFILE%\.workbuddy\logs\update */
export function updateLogDir() {
  if (process.env.WBVM_UPDATE_LOG_DIR) return path.resolve(process.env.WBVM_UPDATE_LOG_DIR);
  const home = process.env.USERPROFILE || os.homedir();
  return path.join(home, ".workbuddy", "logs", "update");
}

function newestLogFile(dir) {
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => /^update-.*\.log$/i.test(f))
      .map((f) => {
        const p = path.join(dir, f);
        try {
          return { path: p, mtimeMs: fs.statSync(p).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    return files.length ? files[0].path : null;
  } catch {
    return null;
  }
}

/**
 * 端到端证据：客户端自己写下的更新日志。
 * 日志里每个客户端启动会打一行 `Session started at <ISO>`，据此取最后一个会话，
 * 只统计该会话内 UpdateHttp 的结果——这才是"这一版 asar 真的被加载后"的行为。
 *
 * 返回 { file, sessionStart, status204, status404, lastStatus, pending, alive }
 *  - pending=true 表示当前进程是锁定前启动的，日志还不能作为证据
 *  - alive=true   表示该会话里仍出现 status=204（更新通道仍通）
 */
export function updateChannelEvidence(sinceIso, dir = updateLogDir()) {
  const file = newestLogFile(dir);
  const empty = { file, sessionStart: null, status204: 0, status404: 0, lastStatus: null, pending: true, alive: false };
  if (!file) return empty;
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return empty;
  }
  const marks = [...text.matchAll(/Session started at (\S+)/g)];
  if (!marks.length) return { ...empty, file };
  const last = marks[marks.length - 1];
  const body = marks.length ? text.slice(last.index) : text;
  const sessionStart = last[1];
  const statuses = [...body.matchAll(/status=(\d{3})/g)].map((m) => Number(m[1]));
  const status204 = statuses.filter((s) => s === 204).length;
  const status404 = statuses.filter((s) => s === 404).length;
  const force = [...body.matchAll(/Startup force auto-update: enabled=(true|false) source=([\w-]+)/g)];
  const forceLast = force.length
    ? { enabled: force[force.length - 1][1] === "true", source: force[force.length - 1][2] }
    : null;
  const sinceMs = sinceIso ? Date.parse(sinceIso) : 0;
  const startMs = Date.parse(sessionStart);
  const pending = Number.isFinite(sinceMs) && Number.isFinite(startMs) ? startMs < sinceMs : false;
  return {
    file,
    sessionStart,
    status204,
    status404,
    lastStatus: statuses.length ? statuses[statuses.length - 1] : null,
    forceAutoUpdate: forceLast,
    pending,
    alive: status204 > 0,
  };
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

  // 5. 启动强制更新开关（纯配置层，不写程序文件）
  if (lock.expected.configStartupForceOff) {
    const sw = readSwitchState();
    if (!exists(sw.file)) {
      checks.push({ name: "启动强制更新开关", level: "fail", detail: `配置文件不存在：${sw.file}` });
    } else if (sw.present && sw.enabled === false) {
      checks.push({ name: "启动强制更新开关", level: "ok", detail: `startupForceAutoUpdate=false（${sw.file}）` });
    } else if (sw.present && sw.enabled === true) {
      checks.push({ name: "启动强制更新开关", level: "fail", detail: "startupForceAutoUpdate=true —— 启动阶段会再次强制升级" });
      fixes.push("重新写关：wbvm lock --config（客户端每次重写配置都要复查一次）。");
    } else {
      checks.push({ name: "启动强制更新开关", level: "fail", detail: `键已被移除（客户端重写配置时裁掉），当前值 ${JSON.stringify(sw.raw)}` });
      fixes.push("重新写关：wbvm lock --config。若每次重启都消失，说明该版本会重写 app-config，需要改成登录时守护（wbvm config-guard）。");
    }
  }

  // 6. 端到端证据（按锁的方式判定）
  //    patch 模式：更新请求应被服务端拒绝（404），不应再出现 204
  //    config 模式：日志应出现 enabled=false source=user-setting；常规 204 属于预期，不判失败
  const ev = updateChannelEvidence(lock.lockedAt);
  if (!ev.file) {
    checks.push({ name: "更新通道实测", level: "warn", detail: "找不到更新日志目录（客户端可能从未运行过）" });
  } else if (ev.pending) {
    checks.push({
      name: "更新通道实测",
      level: "warn",
      detail: `当前会话启动于 ${ev.sessionStart}，早于锁定时间；完全退出重启后才有新会话可判定`,
    });
  } else if (lock.expected.mustStayPatched) {
    if (ev.alive) {
      checks.push({
        name: "更新通道实测",
        level: "fail",
        detail: `重启会话内仍出现 status=204 × ${ev.status204} —— 更新通道依然畅通`,
      });
      fixes.push("确认已完全退出客户端（含托盘）后重新启动；若新会话仍出现 204，说明还有第二条更新路径，用 wbvm lock --verify --json 输出继续查。");
    } else if (ev.status404 > 0) {
      checks.push({
        name: "更新通道实测",
        level: "ok",
        detail: `重启会话内 status=404 × ${ev.status404}，无 204（会话起始 ${ev.sessionStart}）`,
      });
    } else {
      checks.push({
        name: "更新通道实测",
        level: "warn",
        detail: `重启会话内还没有发起更新检查（${ev.sessionStart}），稍后再复查一次`,
      });
    }
  } else if (lock.expected.configStartupForceOff) {
    const f = ev.forceAutoUpdate;
    if (!f) {
      checks.push({
        name: "更新通道实测",
        level: "warn",
        detail: `本会话日志里没有"启动强制更新"判定记录（${ev.sessionStart}），可能尚未走到该阶段`,
      });
    } else if (f.enabled === false) {
      checks.push({
        name: "更新通道实测",
        level: "ok",
        detail: `enabled=false source=${f.source}（另有 status=204 × ${ev.status204} 属常规检查，不影响）`,
      });
    } else {
      checks.push({
        name: "更新通道实测",
        level: "fail",
        detail: `enabled=true source=${f.source} —— 启动阶段仍会强制升级`,
      });
      fixes.push("配置开关没被读到：确认 app-config.json 里的 startupForceAutoUpdate 为 false，且重启前该文件未被客户端覆盖。");
    }
  } else {
    checks.push({
      name: "更新通道实测",
      level: "warn",
      detail: `锁定未声明更新策略（会话 ${ev.sessionStart}，204 × ${ev.status204}）`,
    });
  }

  const ok = checks.every((c) => c.level !== "fail");
  return { ok, lock, checks, fixes };
}

/** 只改期望值（例如撤销配置开关后），不动锁定版本与指纹 */
export function updateLockExpected(patch) {
  const lock = readLock();
  if (!lock) return null;
  lock.expected = { ...lock.expected, ...patch };
  lock.updatedAt = new Date().toISOString();
  writeLock(lock);
  return lock;
}

export function removeLock() {
  const p = lockPath();
  if (!exists(p)) return { removed: false, path: p };
  fs.rmSync(p, { force: true });
  return { removed: true, path: p };
}
