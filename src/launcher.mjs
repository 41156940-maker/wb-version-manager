import { spawn } from "node:child_process";

import { exists } from "./util.mjs";

/**
 * 直接启动指定版本的 Electron 主体（versions/<ver>/WorkBuddy-app.exe）。
 * 与官方 launcher 的区别：不经过 WorkBuddy.exe 的版本选择与更新检查，
 * 用于临时验证某个旧版本行为；profile 目录可独立，避免污染默认 userData。
 */
export function launchVersion(versionInfo, { userDataDir, args = [], detached = true } = {}) {
  if (!versionInfo?.hasAppExe) throw new Error("该版本缺少 WorkBuddy-app.exe，无法启动");
  if (!exists(versionInfo.appExe)) throw new Error(`可执行文件不存在：${versionInfo.appExe}`);

  const argv = [...args];
  if (userDataDir) argv.push(`--user-data-dir=${userDataDir}`);

  const child = spawn(versionInfo.appExe, argv, {
    cwd: versionInfo.path,
    detached,
    stdio: detached ? "ignore" : "inherit",
    windowsHide: false,
  });
  if (detached) child.unref();
  return { pid: child.pid, exe: versionInfo.appExe, args: argv };
}
