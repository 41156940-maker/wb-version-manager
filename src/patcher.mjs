import fs from "node:fs";
import path from "node:path";

const NEEDLE = "/v2/update?platform=";
const REPLACEMENT = "/v2/updatx?platform="; // 与 needle 等长，原地覆盖，asar 偏移与哈希结构均不受影响
const BAK_SUFFIX = ".bak-noautoupdate-";
const CHUNK = 4 * 1024 * 1024;

/**
 * 流式扫描大文件（asar 常 100–500MB），返回 needle 的字节偏移列表。
 * 分块读取并在块间保留 needle.length-1 字节重叠，避免漏掉跨界命中。
 */
export function findOccurrences(filePath, needle = NEEDLE) {
  const needleBuf = Buffer.from(needle, "latin1");
  const out = [];
  let fd = -1;
  try {
    const size = fs.statSync(filePath).size;
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(Math.min(CHUNK, size));
    let pos = 0;
    let tail = Buffer.alloc(0);
    let base = 0;
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, size - pos), pos);
      if (n <= 0) break;
      const chunk = Buffer.concat([tail, buf.subarray(0, n)]);
      let idx = 0;
      for (;;) {
        const hit = chunk.indexOf(needleBuf, idx);
        if (hit === -1) break;
        out.push(base + hit);
        idx = hit + needleBuf.length;
      }
      const keep = needleBuf.length - 1;
      base += chunk.length - keep;
      tail = chunk.subarray(Math.max(0, chunk.length - keep));
      pos += n;
    }
  } catch {
    return out;
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  return out;
}

/** 检测 asar 自动更新补丁状态 */
export function detectPatch(asarPath) {
  const out = { path: asarPath, exists: false, original: 0, patched: 0, state: "unknown", offsets: [] };
  if (!asarPath || !fs.existsSync(asarPath)) {
    out.state = "missing";
    return out;
  }
  out.exists = true;
  out.offsets = findOccurrences(asarPath, NEEDLE);
  out.original = out.offsets.length;
  out.patched = findOccurrences(asarPath, REPLACEMENT).length;
  out.state = out.patched > 0 && out.original === 0 ? "patched" : out.original > 0 ? "original" : "unknown";
  return out;
}

/**
 * 对 app.asar 做等长字节补丁，关闭客户端自动更新检查。
 * 先备份为 <asar>.bak-noautoupdate-<stamp>，再用随机写覆盖命中位置（不重写整个文件）。
 */
export function patchAsar(asarPath, { dryRun = false } = {}) {
  if (!fs.existsSync(asarPath)) throw new Error(`asar 不存在：${asarPath}`);
  const needleBuf = Buffer.from(NEEDLE, "latin1");
  const replBuf = Buffer.from(REPLACEMENT, "latin1");
  if (needleBuf.length !== replBuf.length) throw new Error("补丁长度不一致，拒绝执行");

  const positions = findOccurrences(asarPath, NEEDLE);
  const already = findOccurrences(asarPath, REPLACEMENT).length;

  if (!positions.length) {
    if (already) return { ok: true, changed: 0, alreadyPatched: true, hits: [] };
    return { ok: false, changed: 0, reason: "未找到更新检查字符串（该版本结构可能不同）", hits: [] };
  }
  if (dryRun) return { ok: true, dryRun: true, changed: positions.length, hits: positions };

  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  const backup = `${asarPath}${BAK_SUFFIX}${stamp}`;
  fs.copyFileSync(asarPath, backup);

  let fd = -1;
  try {
    fd = fs.openSync(asarPath, "r+");
    for (const p of positions) fs.writeSync(fd, replBuf, 0, replBuf.length, p);
  } catch (err) {
    // 写入异常：用备份整体还原，避免半改状态
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
        fd = -1;
      } catch {
        /* ignore */
      }
    }
    try {
      fs.copyFileSync(backup, asarPath);
    } catch {
      /* ignore */
    }
    throw new Error(`写入失败已回滚：${err.message}`);
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }

  const after = detectPatch(asarPath);
  return {
    ok: after.state === "patched",
    changed: positions.length,
    hits: positions,
    backup,
    size: fs.statSync(asarPath).size,
    state: after.state,
  };
}

/** 从备份还原 asar；不指定 backup 时取最新一份 */
export function restoreAsar(asarPath, backupPath) {
  let use = backupPath;
  if (!use) {
    const list = listAsarBackups(asarPath);
    if (!list.length) throw new Error("未找到 asar 备份文件");
    use = list[0].path;
  }
  if (!fs.existsSync(use)) throw new Error(`备份不存在：${use}`);
  fs.copyFileSync(use, asarPath);
  return { ok: true, restoredFrom: use, state: detectPatch(asarPath).state };
}

/** 列出 asar 备份（新→旧） */
export function listAsarBackups(asarPath) {
  const dir = path.dirname(asarPath);
  const base = path.basename(asarPath) + BAK_SUFFIX;
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => n.startsWith(base))
      .map((n) => ({ name: n, path: path.join(dir, n), bytes: fs.statSync(path.join(dir, n)).size }))
      .sort((a, b) => b.name.localeCompare(a.name));
  } catch {
    return [];
  }
}
