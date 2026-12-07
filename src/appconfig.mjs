import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { exists, readJson } from "./util.mjs";

/**
 * WorkBuddy 自己的配置存储（不是程序文件，是用户级 JSON）。
 *
 * 客户端在启动早期会读两把与更新相关的键：
 *   startupForceAutoUpdate                  —— 用户开关，precedence 最高（source=user-setting）
 *   startupForceAutoUpdateSystemDefault     —— 远端系统默认值的本地缓存
 *
 * 证据（app.asar /main/main-bootstrap.js）：
 *   resolveStartupForceAutoPreference(): userSetting > remoteFeature > cachedSystemDefault > productBase
 * 所以把 userSetting 写成 false，启动阶段的强制更新判定就会变成 enabled=false。
 */
export const KEY_USER = "startupForceAutoUpdate";
export const KEY_SYS_DEFAULT = "startupForceAutoUpdateSystemDefault";

export function appConfigPath() {
  if (process.env.WBVM_APP_CONFIG) return path.resolve(process.env.WBVM_APP_CONFIG);
  const home = process.env.USERPROFILE || os.homedir();
  return path.join(home, ".workbuddy", "app", "app-config.json");
}

export function readAppConfig(file = appConfigPath()) {
  return readJson(file) || {};
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 写入开关。dryRun 只报告不落盘；返回 { path, before, after, changed, backup }。
 * 写前把原文件复制一份 .bak-wbvm-<时间戳>，坏 JSON 时直接拒绝（不覆盖）。
 */
export function setStartupForceAutoUpdate(enabled, { dryRun = false, file = appConfigPath() } = {}) {
  if (!exists(file)) throw new Error(`找不到配置文件：${file}`);
  const cfg = readAppConfig(file);
  const before = cfg[KEY_USER];
  const after = Boolean(enabled);
  const changed = before !== after;
  const result = { path: file, before, after, changed, backup: null };

  if (dryRun) return result;
  if (!changed) return result;

  const backup = `${file}.bak-wbvm-${stamp()}`;
  fs.copyFileSync(file, backup);
  result.backup = backup;

  cfg[KEY_USER] = after;
  // 顺带把"远端系统默认"的本地缓存也写成同值：万一下次远端 feature 未下发，缓存不会把开启再顶回来。
  cfg[KEY_SYS_DEFAULT] = after;
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2), "utf8");
  return result;
}

/** 删掉两个键，回到"未设置"状态（客户端会退回 remoteFeature / productBase 的判定） */
export function clearStartupForceAutoUpdate({ dryRun = false, file = appConfigPath() } = {}) {
  if (!exists(file)) throw new Error(`找不到配置文件：${file}`);
  const cfg = readAppConfig(file);
  const had = KEY_USER in cfg || KEY_SYS_DEFAULT in cfg;
  const result = { path: file, before: cfg[KEY_USER], after: undefined, changed: had, backup: null };
  if (dryRun || !had) return result;

  const backup = `${file}.bak-wbvm-${stamp()}`;
  fs.copyFileSync(file, backup);
  result.backup = backup;
  delete cfg[KEY_USER];
  delete cfg[KEY_SYS_DEFAULT];
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2), "utf8");
  return result;
}

/** 供 verify 使用：当前开关的真实读数 */
export function readSwitchState(file = appConfigPath()) {
  if (!exists(file)) return { file, present: false, enabled: undefined, raw: null, bytes: 0 };
  const cfg = readAppConfig(file);
  const raw = cfg[KEY_USER];
  return {
    file,
    present: typeof raw === "boolean",
    enabled: typeof raw === "boolean" ? raw : undefined,
    raw,
    bytes: fs.statSync(file).size,
  };
}
