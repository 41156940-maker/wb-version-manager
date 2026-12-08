import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readLock, sha256File, updateChannelEvidence, verifyLock } from "./lock.mjs";
import { downloadBlockStatus } from "./netblock.mjs";
import { detectPatch } from "./patcher.mjs";
import { scanVersions } from "./scanner.mjs";
import { compareVersion } from "./util.mjs";

/**
 * 零权限看门狗。
 *
 * 设计前提（已实测，见 README / docs）：
 *   - WorkBuddy 的版本落地目录 F:\Program Files\WorkBuddy\versions 对普通用户 NOT_WRITABLE
 *   - 官方更新代码自己写了 `needsElevation=true reason=not-writable`
 *     并走 ShellExecuteEx 提权 -> 必然弹 UAC
 *   - UAC 策略 ConsentPromptBehaviorAdmin=5 + PromptOnSecureDesktop=1 -> 程序无法代点
 *   => 只要不以管理员身份运行客户端、不手动点 UAC，版本就不会变。
 *
 * 本模块不写客户端任何文件、不改权限、不联网，只做三件事：
 *   1. 定时读锁定记录 + 比对现实（目录 / asar 指纹 / 是否有更新版本落地 / 更新日志证据）
 *   2. 把每次判定追加到 guard.log
 *   3. 发现偏离时在日志里写 ALERT，并以退出码 2 告知失败
 */

export function guardDir() {
  if (process.env.WBVM_GUARD_DIR) return path.resolve(process.env.WBVM_GUARD_DIR);
  const base = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "wb-version-manager")
    : path.join(os.homedir(), ".wb-version-manager");
  return base;
}

export function guardLogPath() {
  return path.join(guardDir(), "guard.log");
}

function rotateIfLarge(file, maxBytes = 2 * 1024 * 1024) {
  try {
    const st = fs.statSync(file);
    if (st.size > maxBytes) {
      const prev = file + ".1";
      try {
        fs.rmSync(prev, { force: true });
      } catch {
        /* ignore */
      }
      fs.renameSync(file, prev);
    }
  } catch {
    /* 文件不存在，无需轮转 */
  }
}

function line(level, message) {
  return `${new Date().toISOString()} [${level.padEnd(5)}] ${message}`;
}

/**
 * 额外的一层独立复核：不依赖 lock.json 也能说出"现在到底锁没锁"。
 * 用于 lock.json 丢失/被误删时仍能给出判断。
 */
function physicalBarrier(root, lockVersion) {
  const result = { writable: null, newerVersions: [], asarState: null, download: [] };

  // 1. 安装根目录对当前用户是否可写（可写 = 闸门失效）
  //    注意：Windows 上 fs.access(W_OK) 只看 ACL，不看完整性级别（Mandatory Integrity Level）。
  //    Program Files 对普通用户 ACL 标着可写，实际写入会被 UAC 拒绝，所以要真写一次。
  const probeDir = path.join(root, "versions");
  const probeFile = path.join(probeDir, `.wbvm-guard-probe-${process.pid}`);
  try {
    fs.writeFileSync(probeFile, "probe", { flag: "w" });
    result.writable = true;
    try {
      fs.unlinkSync(probeFile);
    } catch {
      /* ignore */
    }
  } catch {
    result.writable = false;
  }

  // 2. 是否已经出现比锁定版本更新的目录
  try {
    result.newerVersions = scanVersions(root)
      .filter((v) => (lockVersion ? compareVersion(v.version, lockVersion) > 0 : false))
      .map((v) => v.version);
  } catch {
    result.newerVersions = [];
  }

  // 3. 当前版本 asar 状态
  try {
    const versions = scanVersions(root);
    const target =
      (lockVersion && versions.find((v) => v.version === lockVersion || v.dirName === lockVersion)) ||
      versions[versions.length - 1];
    if (target) {
      result.asarState = detectPatch(path.join(target.path, "resources", "app.asar")).state;
    }
  } catch {
    result.asarState = null;
  }

  // 4. 更新包下载目录是否仍被封锁（堵住"下载"这一步，不只是"安装"）
  try {
    result.download = downloadBlockStatus();
  } catch {
    result.download = [];
  }

  return result;
}

/**
 * 跑一次看门狗。返回 { ok, exitCode, lines[], detail }。
 * exitCode: 0 = 正常；1 = 没有锁定记录；2 = 锁定被破坏
 */
export function runGuard({ quiet = false } = {}) {
  const lock = readLock();
  const out = [];

  if (!lock) {
    out.push(line("WARN", "没有锁定记录（lock.json 不存在）——无法判定，先执行 wbvm lock"));
    return { ok: false, exitCode: 1, lines: out, detail: { reason: "no-lock" } };
  }

  const v = verifyLock();
  const failItems = v.checks.filter((c) => c.level === "fail");
  const warnItems = v.checks.filter((c) => c.level === "warn");
  const phys = physicalBarrier(lock.root, lock.version);

  // 一行摘要，便于日后 grep
  const summary = v.checks.map((c) => `${c.name}=${c.level}`).join(" | ");
  out.push(line(v.ok ? "OK" : "ALERT", `${lock.version} | ${summary}`));

  if (warnItems.length) {
    out.push(line("WARN", warnItems.map((c) => `${c.name}: ${c.detail}`).join(" ;; ")));
  }
  if (failItems.length) {
    out.push(line("ALERT", failItems.map((c) => `${c.name}: ${c.detail}`).join(" ;; ")));
  }

  // 物理闸门单独记录一条：这是"绝不自动升级"真正的依据
  if (phys.writable === true) {
    out.push(line("ALERT", `安装目录对当前用户可写（${path.join(lock.root, "versions")}）—— UAC 闸门失效，必须立即处理`));
  } else {
    out.push(
      line(
        "OK",
        `物理闸门：versions 目录不可写=${phys.writable === false}，更新版本目录=${phys.newerVersions.length ? phys.newerVersions.join(",") : "无"}，asar=${phys.asarState ?? "unknown"}`
      )
    );
  }

  // 下载目录封锁状态：这是"连下载都不发生"的那一层
  if (phys.download.length) {
    const blocked = phys.download.filter((d) => d.blocked);
    if (blocked.length === phys.download.length) {
      out.push(line("OK", `下载闸门：${blocked.length} 个更新包目录全部不可写（下载即 DOWNLOAD_ERROR）`));
    } else {
      const open = phys.download.filter((d) => !d.blocked).map((d) => d.dir);
      out.push(line("ALERT", `下载闸门：仍有目录可写 -> ${open.join(", ")}；客户端会先下几百 MB 再弹 UAC`));
    }
  } else {
    out.push(line("INFO", "下载闸门：没有找到更新包下载目录（客户端可能从未下载过更新；首次下载后可重跑一次）"));
  }

  // 更新日志侧证：只记录，不参与 ok 判定（204 属常规检查）
  try {
    const ev = updateChannelEvidence(lock.lockedAt);
    if (ev.file) {
      out.push(
        line(
          "INFO",
          `更新日志：会话=${ev.sessionStart ?? "?"} pending=${ev.pending} 204×${ev.status204} 404×${ev.status404} force=${ev.forceAutoUpdate ? `${ev.forceAutoUpdate.enabled}/${ev.forceAutoUpdate.source}` : "?"}`
        )
      );
    }
  } catch {
    /* 日志不可读时忽略 */
  }

  const broken =
    failItems.length > 0 ||
    phys.writable === true ||
    (phys.download.length > 0 && phys.download.some((d) => !d.blocked));
  return {
    ok: !broken,
    exitCode: broken ? 2 : 0,
    lines: out,
    detail: {
      version: lock.version,
      checks: v.checks,
      fixes: v.fixes,
      physical: phys,
      lockedAt: lock.lockedAt,
    },
  };
}

/** 把一次判定写进 guard.log（含轮转） */
export function appendGuardLog(lines) {
  const dir = guardDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = guardLogPath();
  rotateIfLarge(file);
  fs.appendFileSync(file, lines.join(os.EOL) + os.EOL, "utf8");
  return file;
}

/** CLI 入口：wbvm guard [--quiet] [--print] */
export function guardCommand({ quiet = false } = {}) {
  const r = runGuard({ quiet });
  appendGuardLog(r.lines);
  if (!quiet) {
    for (const l of r.lines) console.log(l);
    if (r.detail?.fixes?.length) {
      console.log("");
      console.log("修复建议：");
      for (const f of r.detail.fixes) console.log("  - " + f);
    }
  }
  return r;
}
