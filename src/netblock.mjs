import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 更新包下载目录封锁（零权限）。
 *
 * 为什么需要这一层：Program Files 不可写只能挡住"落地"，挡不住"下载"。
 * 官方更新器的下载目标是 `%TEMP%/<workbuddy-update-arch-appname>`，
 * TEMP 对当前用户可写，所以每次发现新版都会先吃掉几百 MB 再弹 UAC。
 * 把该目录设成 deny(W,D) 后，下载在第一步就失败——`DOWNLOAD_ERROR`，
 * 客户端进入 error 状态，不崩、不装、不弹窗。
 *
 * 只动这一个子目录，不动父级 client-tmp（客户端运行时还要在里面建临时文件）。
 */

/** 客户端临时根：%APPDATA%\WorkDaddy\client-tmp\workbuddy-cn（真机上实测） */
export function clientTmpRoot() {
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(appData, "WorkDaddy", "client-tmp", "workbuddy-cn");
}

/**
 * 找出所有更新包下载目录。
 * 命名规则（update-service.win32.js）：
 *   `workbuddy-update-${process.arch}-${applicationName.toLowerCase()}`
 * 这里按前缀枚举，不猜具体后缀。
 */
export function updateDownloadDirs(root = clientTmpRoot()) {
  const out = [];
  try {
    for (const name of fs.readdirSync(root)) {
      if (!/^workbuddy-update-/i.test(name)) continue;
      const full = path.join(root, name);
      try {
        if (fs.statSync(full).isDirectory()) out.push(full);
      } catch {
        /* ignore */
      }
    }
  } catch {
    return [];
  }
  return out;
}

function currentUser() {
  return process.env.USERNAME || os.userInfo().username;
}

/** 把 icacls 的输出按系统 ANSI（GBK）解码，避免中文用户名变乱码 */
function decodeAnsi(buf) {
  try {
    return new TextDecoder("gbk").decode(buf);
  } catch {
    return buf.toString("latin1");
  }
}

function runIcacls(args) {
  const buf = execFileSync("icacls", args, { windowsHide: true });
  return decodeAnsi(buf);
}

/** 读 ACL，判断该目录是否已有本工具的 deny ACE */
export function readAcl(dir) {
  try {
    const out = runIcacls([dir]);
    const denyLines = out
      .split(/\r?\n/)
      .filter((l) => /\(DENY\)/i.test(l))
      .map((l) => l.trim());
    return { raw: out, lines: out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean), denyLines };
  } catch (e) {
    return { raw: "", lines: [], denyLines: [], error: String(e.message || e) };
  }
}

/** 实测写入（唯一可信的判定方式：ACL + 完整性级别都会在这里体现） */
export function probeWritable(dir) {
  const probe = path.join(dir, `.wbvm-probe-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(probe, "probe", { flag: "w" });
    try {
      fs.unlinkSync(probe);
    } catch {
      /* ignore */
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 加 deny(W,D)：禁止写入与删除，保留读与遍历。
 * (OI)(CI) 让子目录继承。用 icacls 而不是 Node 的 fs.chmod，
 * 因为 Windows 上没有 chmod 的等价 ACL 操作。
 */
export function blockDownload({ dirs = updateDownloadDirs(), user = currentUser() } = {}) {
  const results = [];
  for (const dir of dirs) {
    const before = probeWritable(dir);
    let added = false;
    let error = null;
    try {
      runIcacls([dir, "/deny", `${user}:(OI)(CI)(W,D)`]);
      added = true;
    } catch (e) {
      error = String(e.message || e);
    }
    const after = probeWritable(dir);
    results.push({ dir, before, after, blocked: after === false, added, error });
  }
  return results;
}

/** 撤销 deny */
export function unblockDownload({ dirs = updateDownloadDirs(), user = currentUser() } = {}) {
  const results = [];
  for (const dir of dirs) {
    let removed = false;
    let error = null;
    try {
      runIcacls([dir, "/remove:d", user]);
      removed = true;
    } catch (e) {
      error = String(e.message || e);
    }
    const after = probeWritable(dir);
    results.push({ dir, writable: after, removed, error });
  }
  return results;
}

/** 只看状态，不改 */
export function downloadBlockStatus({ dirs = updateDownloadDirs() } = {}) {
  return dirs.map((dir) => {
    const acl = readAcl(dir);
    const writable = probeWritable(dir);
    return {
      dir,
      writable,
      blocked: writable === false,
      denyAce: acl.denyLines.length,
      denyLines: acl.denyLines,
    };
  });
}
