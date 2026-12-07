import fs from "node:fs";
import path from "node:path";

export const IS_WIN = process.platform === "win32";

/** 人类可读体积 */
export function humanSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

/** 语义化版本比较：a > b 返回 1，相等 0，小于 -1。非数字段退化为字符串比较 */
export function compareVersion(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = String(b).split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (typeof x === "number" && typeof y === "number") {
      if (x !== y) return x > y ? 1 : -1;
    } else if (String(x) !== String(y)) {
      return String(x) > String(y) ? 1 : -1;
    }
  }
  return 0;
}

/** 递归统计目录体积与文件数，跳过符号链接，防死循环 */
export function dirStats(root, { maxEntries = 400000 } = {}) {
  let bytes = 0;
  let files = 0;
  let dirs = 0;
  const stack = [root];
  const seen = new Set();
  while (stack.length) {
    const dir = stack.pop();
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    dirs += 1;
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!ent.isFile()) continue;
      try {
        const st = fs.statSync(full);
        bytes += st.size;
        files += 1;
      } catch {
        /* 忽略被占用/无权限文件 */
      }
      if (files + dirs > maxEntries) return { bytes, files, dirs, truncated: true };
    }
  }
  return { bytes, files, dirs, truncated: false };
}

/** 安全读 JSON，失败返回 null */
export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

/** 时间戳格式化：本地时区 yyyy-mm-dd hh:mm */
export function fmtTime(ms) {
  if (!ms) return "-";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "-";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 让 ANSI 颜色在非 TTY / NO_COLOR 下自动关闭 */
const COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (code) => (s) => (COLOR ? `\u001b[${code}m${s}\u001b[0m` : String(s));

export const c = {
  bold: wrap("1"),
  dim: wrap("2"),
  green: wrap("32"),
  yellow: wrap("33"),
  red: wrap("31"),
  cyan: wrap("36"),
  gray: wrap("90"),
};

/** 按显示宽度补空格（CJK 算 2 列） */
export function padEndWidth(str, width) {
  const s = String(str);
  let w = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0);
    w += code > 0x2e80 ? 2 : 1;
  }
  return s + " ".repeat(Math.max(0, width - w));
}

/** 简易表格输出 */
export function table(headers, rows) {
  const widths = headers.map((h, i) =>
    Math.max(
      String(h).length,
      ...rows.map((r) => {
        const v = String(r[i] ?? "");
        let w = 0;
        for (const ch of v) w += ch.codePointAt(0) > 0x2e80 ? 2 : 1;
        return w;
      })
    )
  );
  const line = (cells) =>
    cells
      .map((cell, i) => {
        const s = String(cell ?? "");
        let w = 0;
        for (const ch of s) w += ch.codePointAt(0) > 0x2e80 ? 2 : 1;
        return s + " ".repeat(Math.max(0, widths[i] - w));
      })
      .join("  ")
      .trimEnd();
  const out = [line(headers), line(widths.map((w) => "-".repeat(w)))];
  for (const r of rows) out.push(line(r));
  return out.join("\n");
}
