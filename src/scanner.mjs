import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { compareVersion, dirStats, exists, readJson } from "./util.mjs";
import { detectPatch } from "./patcher.mjs";

/**
 * 发现候选安装根目录。顺序：显式参数 > 环境变量 > 常见默认位置。
 * 一个"安装根"的特征：其下存在 versions/<x.y.z>/ 且该版本目录内含 WorkBuddy-app.exe。
 */
export function candidateRoots(explicit) {
  const roots = [];
  if (explicit) roots.push(path.resolve(explicit));
  if (process.env.WORKBUDDY_HOME) roots.push(path.resolve(process.env.WORKBUDDY_HOME));

  const bases = [
    "C:\\Program Files\\WorkBuddy",
    "C:\\Program Files (x86)\\WorkBuddy",
    "D:\\Program Files\\WorkBuddy",
    "E:\\Program Files\\WorkBuddy",
    "F:\\Program Files\\WorkBuddy",
  ];
  if (process.env.LOCALAPPDATA) {
    bases.push(path.join(process.env.LOCALAPPDATA, "Programs", "WorkBuddy"));
    bases.push(path.join(process.env.LOCALAPPDATA, "WorkBuddy"));
  }
  if (process.env.APPDATA) bases.push(path.join(process.env.APPDATA, "WorkBuddy"));
  if (process.env.ProgramFiles) bases.push(path.join(process.env.ProgramFiles, "WorkBuddy"));
  roots.push(...bases);

  const seen = new Set();
  return roots.filter((r) => {
    const k = r.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** 一个目录是否是"安装根"（含 versions 子目录） */
export function isInstallRoot(dir) {
  const versions = path.join(dir, "versions");
  if (!exists(versions)) return false;
  try {
    return fs
      .readdirSync(versions, { withFileTypes: true })
      .some((d) => d.isDirectory() && exists(path.join(versions, d.name, "WorkBuddy-app.exe")));
  } catch {
    return false;
  }
}

export function resolveRoot(explicit) {
  for (const r of candidateRoots(explicit)) {
    if (exists(r) && isInstallRoot(r)) return r;
  }
  return null;
}

/** 读取单个版本详情 */
export function inspectVersion(root, dirName) {
  const dir = path.join(root, "versions", dirName);
  const manifestPath = path.join(dir, "resources", "install-manifest.json");
  const manifest = readJson(manifestPath);
  const appExe = path.join(dir, "WorkBuddy-app.exe");
  const asarPath = path.join(dir, "resources", "app.asar");

  let mtimeMs = 0;
  let manifestMtime = 0;
  try {
    mtimeMs = fs.statSync(dir).mtimeMs;
  } catch {
    /* ignore */
  }
  try {
    manifestMtime = fs.statSync(manifestPath).mtimeMs;
  } catch {
    /* ignore */
  }

  const stats = dirStats(dir);
  const asar = inspectAsar(asarPath);

  return {
    version: manifest?.appVersion || dirName,
    dirName,
    path: dir,
    appExe,
    hasAppExe: exists(appExe),
    manifestPath,
    manifestOk: Boolean(manifest),
    generatedAt: manifest?.generatedAt || null,
    fileCount: manifest?.fileCount ?? null,
    installedAt: manifestMtime || mtimeMs,
    chromedir: readChromiumVersion(dir),
    bytes: stats.bytes,
    files: stats.files,
    dirs: stats.dirs,
    truncated: stats.truncated,
    asar: asar,
  };
}

function readChromiumVersion(dir) {
  try {
    return fs.readFileSync(path.join(dir, "version"), "utf8").trim();
  } catch {
    return null;
  }
}

/** app.asar 基本信息 + 自动更新补丁状态（流式扫描，支持数百 MB 的 asar） */
export function inspectAsar(asarPath) {
  const info = { exists: false, bytes: 0, autoUpdatePatched: null, mtimeMs: 0, state: "missing" };
  try {
    const st = fs.statSync(asarPath);
    info.exists = true;
    info.bytes = st.size;
    info.mtimeMs = st.mtimeMs;
    const p = detectPatch(asarPath);
    info.state = p.state;
    // patched = 已被补丁禁用自动更新；original = 仍在检查更新
    info.autoUpdatePatched = p.state === "patched" ? true : p.state === "original" ? false : null;
  } catch {
    /* 文件不存在或无权限 */
  }
  return info;
}

/** 扫描安装根下所有版本，按版本号降序 */
export function scanVersions(root) {
  const versionsDir = path.join(root, "versions");
  let names = [];
  try {
    names = fs
      .readdirSync(versionsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
  const list = names.map((n) => inspectVersion(root, n)).filter((v) => v.hasAppExe || v.manifestOk);
  list.sort((a, b) => compareVersion(b.version, a.version));
  return list;
}

/** 判定"活跃版本"：优先环境变量，其次最新版本（launcher 默认取最新） */
export function activeVersion(list) {
  if (!list.length) return null;
  const pinned = process.env.WORKBUDDY_ACTIVE_VERSION;
  if (pinned) {
    const hit = list.find((v) => v.version === pinned || v.dirName === pinned);
    if (hit) return hit;
  }
  return list[0];
}

/** 汇总报告 */
export function buildReport({ root, versions }) {
  const totalBytes = versions.reduce((s, v) => s + v.bytes, 0);
  const active = activeVersion(versions);
  const duplicates = [];
  const seen = new Map();
  for (const v of versions) {
    const key = v.version;
    if (seen.has(key)) duplicates.push([seen.get(key), v.dirName]);
    else seen.set(key, v.dirName);
  }
  return {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    host: os.hostname(),
    root,
    versionsDir: root ? path.join(root, "versions") : null,
    active: active ? active.version : null,
    count: versions.length,
    totalBytes,
    duplicates,
    versions,
  };
}

/** 完整扫描入口 */
export function scan(explicitRoot) {
  const root = resolveRoot(explicitRoot);
  const versions = root ? scanVersions(root) : [];
  return buildReport({ root, versions });
}
