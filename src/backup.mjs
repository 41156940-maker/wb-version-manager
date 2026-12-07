import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { compareVersion, exists, fmtTime, readJson } from "./util.mjs";

/**
 * 备份目录：默认 <project>/backups 或 %LOCALAPPDATA%\wb-version-manager\backups
 * 备份内容：版本目录整体（可选排除 app.asar.unpacked 以省空间时用 --slim）
 */
export function defaultBackupDir() {
  const base = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "wb-version-manager", "backups")
    : path.join(os.homedir(), ".wb-version-manager", "backups");
  return base;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 复制版本目录到备份区。
 * 返回 { ok, dest, bytes, files, skipped }
 */
export function backupVersion(versionInfo, { destDir, label } = {}) {
  const destRoot = destDir || defaultBackupDir();
  const tag = label || versionInfo.version;
  const dest = path.join(destRoot, `${tag}-${stamp()}`);
  let bytes = 0;
  let files = 0;
  let skipped = 0;

  const walk = (src, dst) => {
    fs.mkdirSync(dst, { recursive: true });
    let entries;
    try {
      entries = fs.readdirSync(src, { withFileTypes: true });
    } catch {
      skipped += 1;
      return;
    }
    for (const ent of entries) {
      const s = path.join(src, ent.name);
      const d = path.join(dst, ent.name);
      if (ent.isSymbolicLink()) {
        skipped += 1;
        continue;
      }
      try {
        if (ent.isDirectory()) {
          walk(s, d);
          continue;
        }
        if (!ent.isFile()) {
          skipped += 1;
          continue;
        }
        fs.copyFileSync(s, d);
        bytes += fs.statSync(d).size;
        files += 1;
      } catch {
        skipped += 1;
      }
    }
  };

  walk(versionInfo.path, dest);

  const meta = {
    version: versionInfo.version,
    dirName: versionInfo.dirName,
    source: versionInfo.path,
    createdAt: new Date().toISOString(),
    files,
    bytes,
    skipped,
  };
  fs.writeFileSync(path.join(dest, "wbvm-backup.json"), JSON.stringify(meta, null, 2), "utf8");
  return { ok: true, dest, bytes, files, skipped, meta };
}

/** 列出备份 */
export function listBackups(destDir) {
  const root = destDir || defaultBackupDir();
  if (!exists(root)) return [];
  const out = [];
  for (const name of fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)) {
    const dir = path.join(root, name);
    const meta = readJson(path.join(dir, "wbvm-backup.json"));
    let bytes = 0;
    try {
      bytes = Number(meta?.bytes || 0);
    } catch {
      bytes = 0;
    }
    out.push({
      name,
      path: dir,
      version: meta?.version || name.split("-")[0],
      createdAt: meta?.createdAt || null,
      files: meta?.files ?? null,
      bytes,
      source: meta?.source || null,
    });
  }
  out.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  return out;
}

/**
 * 清理旧版本。keep = 保留最新 N 个版本（按版本号）；protect 额外保护名单。
 * dryRun 只打印不删除。
 */
export function pruneVersions(versions, { keep = 2, protect = [], dryRun = false } = {}) {
  const sorted = [...versions].sort((a, b) => compareVersion(b.version, a.version));
  const keepSet = new Set(sorted.slice(0, Math.max(1, keep)).map((v) => v.dirName));
  for (const p of protect) keepSet.add(p);
  const removed = [];
  const retained = [];
  for (const v of sorted) {
    if (keepSet.has(v.dirName) || keepSet.has(v.version)) {
      retained.push(v);
      continue;
    }
    if (dryRun) {
      removed.push(v);
      continue;
    }
    // 删除前先整体改名到 .wbvm-trash-<stamp>，失败可还原，避免直接 fd 删除
    const trash = `${v.path}.wbvm-trash-${stamp()}`;
    try {
      fs.renameSync(v.path, trash);
      fs.rmSync(trash, { recursive: true, force: true });
      removed.push(v);
    } catch (err) {
      throw new Error(`删除 ${v.version} 失败：${err.message}`);
    }
  }
  return { removed, retained };
}

/** 恢复：把备份目录复制回 versions/<dirName>，目标已存在则拒绝（除非 force） */
export function restoreBackup(backupDir, versionsDir, { force = false } = {}) {
  const meta = readJson(path.join(backupDir, "wbvm-backup.json"));
  if (!meta?.dirName) throw new Error("备份缺少 wbvm-backup.json，无法确定目标版本目录");
  const dest = path.join(versionsDir, meta.dirName);
  if (exists(dest) && !force) {
    throw new Error(`目标已存在：${dest}（加 --force 覆盖）`);
  }
  if (exists(dest) && force) {
    fs.renameSync(dest, `${dest}.wbvm-old-${stamp()}`);
  }
  fs.cpSync(backupDir, dest, { recursive: true, filter: (s) => path.basename(s) !== "wbvm-backup.json" });
  return { dest, meta, restoredAt: new Date().toISOString() };
}

export function describeBackup(b) {
  return `${b.version}  ${fmtTime(b.createdAt ? Date.parse(b.createdAt) : 0)}  ${b.name}`;
}
