#!/usr/bin/env node
import path from "node:path";

import { backupVersion, defaultBackupDir, listBackups, pruneVersions, restoreBackup } from "../src/backup.mjs";
import { launchVersion } from "../src/launcher.mjs";
import { detectPatch, listAsarBackups, patchAsar, restoreAsar } from "../src/patcher.mjs";
import { activeVersion, resolveRoot, scan, scanVersions } from "../src/scanner.mjs";
import { c, fmtTime, humanSize, table } from "../src/util.mjs";

const argv = process.argv.slice(2);
const cmd = argv[0];
const rest = argv.slice(1);

function flag(name, def) {
  const i = rest.indexOf(name);
  if (i === -1) return def;
  const next = rest[i + 1];
  if (next === undefined || next.startsWith("--")) return true;
  return next;
}
const has = (name) => rest.includes(name);
const positional = rest.filter((a) => !a.startsWith("--") && !isFlagValue(a));
function isFlagValue(a) {
  const idx = rest.indexOf(a);
  if (idx <= 0) return false;
  const prev = rest[idx - 1];
  return (
    prev === "--root" ||
    prev === "--port" ||
    prev === "--keep" ||
    prev === "--dest" ||
    prev === "--protect" ||
    prev === "--user-data-dir" ||
    prev === "--out"
  );
}

const ROOT = flag("--root", undefined);
const asJson = has("--json");

function die(msg) {
  console.error(c.red(`✖ ${msg}`));
  process.exit(1);
}

function header(title) {
  if (asJson) return;
  console.log(c.bold(`\n${title}`));
}

function requireRoot() {
  const root = resolveRoot(ROOT);
  if (!root) die("未找到 WorkBuddy 安装目录。用 --root <安装根> 指定，或设置 WORKBUDDY_HOME。");
  return root;
}

function findVersion(versions, key) {
  const byDir = versions.find((v) => v.dirName === key);
  if (byDir) return byDir;
  const byVer = versions.filter((v) => v.version === key);
  if (byVer.length === 1) return byVer[0];
  if (byVer.length > 1) die(`版本 ${key} 存在多个目录，请用目录名指定：${byVer.map((v) => v.dirName).join(", ")}`);
  die(`找不到版本：${key}`);
}

function patchLabel(state) {
  if (state === true || state === "patched") return c.green("已禁用自动更新");
  if (state === false || state === "original") return c.yellow("自动更新开启");
  return c.gray("未知");
}

function cmdScan() {
  const root = requireRoot();
  const report = scan(root);
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  header(`安装根：${root}`);
  const active = activeVersion(report.versions);
  if (!report.versions.length) {
    console.log(c.yellow("  versions 目录下没有可用版本。"));
    return;
  }
  const rows = report.versions.map((v) => [
    v.version === active?.version ? "*" : " ",
    v.version,
    v.dirName,
    humanSize(v.bytes),
    String(v.files),
    fmtTime(v.installedAt),
    patchLabel(v.asar.autoUpdatePatched),
  ]);
  console.log(
    table(["", "版本", "目录", "体积", "文件数", "安装时间", "自动更新"], rows).replace(/^ {2}/gm, "  ")
  );
  console.log(
    c.gray(
      `\n  共 ${report.count} 个版本，占用 ${humanSize(report.totalBytes)}；活跃版本（launcher 默认取最新）：${active?.version || "-"}`
    )
  );
  if (report.duplicates.length) {
    console.log(c.yellow(`  警告：存在重复版本目录 ${report.duplicates.map(([a, b]) => `${a}/${b}`).join(", ")}`));
  }
}

function cmdInfo() {
  const key = positional[0] || die("用法：wbvm info <版本或目录名>");
  const root = requireRoot();
  const v = findVersion(scanVersions(root), key);
  if (asJson) {
    console.log(JSON.stringify(v, null, 2));
    return;
  }
  header(`版本 ${v.version}`);
  const rows = [
    ["目录", v.path],
    ["应用", v.appExe],
    ["清单", v.manifestOk ? `${v.manifestPath}（fileCount=${v.fileCount}）` : "缺失"],
    ["清单生成时间", v.generatedAt || "-"],
    ["安装 / 更新时间", fmtTime(v.installedAt)],
    ["Chromium 内核", v.chromedir || "-"],
    ["磁盘占用", `${humanSize(v.bytes)}（${v.files} 文件 / ${v.dirs} 目录）`],
    ["app.asar", v.asar.exists ? `${humanSize(v.asar.bytes)}，${fmtTime(v.asar.mtimeMs)}` : "缺失"],
    ["自动更新", patchLabel(v.asar.autoUpdatePatched)],
  ];
  for (const [k, val] of rows) console.log(`  ${c.gray(k.padEnd(12))} ${val}`);
}

function cmdLaunch() {
  const key = positional[0] || die("用法：wbvm launch <版本> [--user-data-dir <目录>]");
  const root = requireRoot();
  const v = findVersion(scanVersions(root), key);
  const userDataDir = flag("--user-data-dir", undefined);
  if (has("--dry-run")) {
    console.log(JSON.stringify({ exe: v.appExe, args: userDataDir ? [`--user-data-dir=${userDataDir}`] : [] }, null, 2));
    return;
  }
  const r = launchVersion(v, { userDataDir, detached: true });
  console.log(c.green(`✔ 已启动 ${v.version}（PID ${r.pid}）`));
  console.log(c.gray(`  ${r.exe} ${r.args.join(" ")}`));
}

function cmdBackup() {
  const key = positional[0] || die("用法：wbvm backup <版本> [--dest <目录>]");
  const root = requireRoot();
  const v = findVersion(scanVersions(root), key);
  const dest = flag("--dest", undefined);
  console.log(c.gray(`备份 ${v.version}（${humanSize(v.bytes)}）→ ${dest || defaultBackupDir()} ...`));
  const r = backupVersion(v, { destDir: dest });
  console.log(c.green(`✔ 完成：${r.dest}`));
  console.log(`  ${r.files} 文件 / ${humanSize(r.bytes)}${r.skipped ? `，跳过 ${r.skipped} 项` : ""}`);
}

function cmdBackups() {
  const dest = flag("--dest", undefined);
  const list = listBackups(dest);
  if (asJson) {
    console.log(JSON.stringify(list, null, 2));
    return;
  }
  header(`备份目录：${dest || defaultBackupDir()}`);
  if (!list.length) {
    console.log(c.yellow("  暂无备份。"));
    return;
  }
  console.log(
    table(
      ["版本", "创建时间", "体积", "文件数", "名称"],
      list.map((b) => [
        b.version,
        fmtTime(b.createdAt ? Date.parse(b.createdAt) : 0),
        humanSize(b.bytes),
        String(b.files ?? "-"),
        b.name,
      ])
    )
  );
}

function cmdRestore() {
  const name = positional[0] || die("用法：wbvm restore <备份名称> [--force]");
  const root = requireRoot();
  const dest = flag("--dest", undefined);
  const list = listBackups(dest);
  const b = list.find((x) => x.name === name) || list.find((x) => x.version === name);
  if (!b) die(`找不到备份：${name}`);
  const r = restoreBackup(b.path, path.join(root, "versions"), { force: has("--force") });
  console.log(c.green(`✔ 已恢复到 ${r.dest}`));
}

function cmdPrune() {
  const root = requireRoot();
  const keep = Number(flag("--keep", 2));
  const protect = String(flag("--protect", "")).split(",").filter(Boolean);
  const dry = has("--dry-run") || !has("--yes");
  const versions = scanVersions(root);
  const { removed, retained } = pruneVersions(versions, { keep, protect, dryRun: dry });
  header(dry ? "预演（未删除，加 --yes 真正执行）" : "清理结果");
  console.log(`  保留：${retained.map((v) => v.version).join(", ") || "-"}`);
  console.log(`  ${dry ? "待删除" : "已删除"}：${removed.map((v) => v.version).join(", ") || "-"}`);
  if (!dry && removed.length) {
    console.log(c.green(`✔ 释放约 ${humanSize(removed.reduce((s, v) => s + v.bytes, 0))}`));
  }
}

function cmdPatch() {
  const root = requireRoot();
  const versions = scanVersions(root);
  const targets = has("--all") ? versions : [findVersion(versions, positional[0] || die("用法：wbvm patch <版本> | --all"))];
  for (const v of targets) {
    if (!v.asar.exists) {
      console.log(c.yellow(`- ${v.version}: 无 app.asar，跳过`));
      continue;
    }
    const asar = path.join(v.path, "resources", "app.asar");
    try {
      const r = patchAsar(asar, { dryRun: has("--dry-run") });
      if (r.alreadyPatched) console.log(c.gray(`- ${v.version}: 已是禁用状态`));
      else if (r.dryRun) console.log(`- ${v.version}: 预演命中 ${r.changed} 处`);
      else if (r.ok) {
        console.log(c.green(`✔ ${v.version}: 补丁 ${r.changed} 处，备份 ${path.basename(r.backup)}`));
      } else console.log(c.red(`✖ ${v.version}: ${r.reason || "补丁失败"}`));
    } catch (err) {
      console.log(c.red(`✖ ${v.version}: ${err.message}`));
    }
  }
  console.log(c.yellow("提示：需完全退出 WorkBuddy（含托盘）再启动才生效。"));
}

function cmdUnpatch() {
  const root = requireRoot();
  const versions = scanVersions(root);
  const key = positional[0];
  const targets = key ? [findVersion(versions, key)] : versions;
  for (const v of targets) {
    const asar = path.join(v.path, "resources", "app.asar");
    const backups = listAsarBackups(asar);
    if (!backups.length) {
      console.log(c.gray(`- ${v.version}: 无备份，跳过`));
      continue;
    }
    const r = restoreAsar(asar, backups[0].path);
    console.log(c.green(`✔ ${v.version}: 已还原自 ${path.basename(r.restoredFrom)}（当前 ${r.state}）`));
  }
}

function cmdDoctor() {
  const root = resolveRoot(ROOT);
  header("环境检查");
  console.log(`  Node           ${process.version}（${process.platform}/${process.arch}）`);
  console.log(`  安装根         ${root || c.red("未找到")}`);
  if (root) {
    const versions = scanVersions(root);
    console.log(`  版本数         ${versions.length}`);
    const patchStates = versions.map((v) => detectPatch(path.join(v.path, "resources", "app.asar")));
    console.log(`  自动更新补丁   ${patchStates.map((p, i) => `${versions[i].version}:${p.state}`).join(", ") || "-"}`);
    console.log(`  备份目录       ${defaultBackupDir()}`);
  }
  if (process.platform !== "win32") {
    console.log(c.yellow("  注意：本工具的路径探测与启动逻辑针对 Windows，当前平台仅只读可用。"));
  }
}

async function cmdServe() {
  const port = Number(flag("--port", 4732));
  const { startServer } = await import("../src/server.mjs");
  const actual = await startServer({ root: ROOT, port });
  console.log(c.green(`✔ 面板已启动：http://127.0.0.1:${actual}`));
  console.log(c.gray("  仅绑定本机回环，数据不出机器。Ctrl+C 退出。"));
}

function usage() {
  console.log(`wb-version-manager — WorkBuddy 客户端版本管理器

用法：wbvm <命令> [参数]

  scan                    扫描并列出所有已安装版本（--json 输出机器可读）
  info <版本>             查看单个版本详情
  launch <版本>           直接启动指定版本（--user-data-dir <目录> 隔离 profile）
  backup <版本>           备份版本目录（--dest <目录>）
  backups                 列出已有备份
  restore <备份>          从备份恢复（--force 覆盖）
  prune                   清理旧版本（--keep N / --protect 版本 / --yes 执行）
  patch <版本> | --all    等长字节补丁禁用自动更新（--dry-run 预演）
  unpatch [版本]          还原 asar 备份
  serve                   启动本地 Web 面板（--port 4732）
  doctor                  环境与补丁状态检查

全局：--root <安装根> 指定 WorkBuddy 安装目录；--json 输出 JSON。`);
}

switch (cmd) {
  case "scan":
  case "list":
  case "ls":
    cmdScan();
    break;
  case "info":
    cmdInfo();
    break;
  case "launch":
    cmdLaunch();
    break;
  case "backup":
    cmdBackup();
    break;
  case "backups":
    cmdBackups();
    break;
  case "restore":
    cmdRestore();
    break;
  case "prune":
    cmdPrune();
    break;
  case "patch":
    cmdPatch();
    break;
  case "unpatch":
    cmdUnpatch();
    break;
  case "serve":
    await cmdServe();
    break;
  case "doctor":
    cmdDoctor();
    break;
  case undefined:
  case "--help":
  case "-h":
  case "help":
    usage();
    break;
  default:
    die(`未知命令：${cmd}（wbvm --help 查看用法）`);
}

export {};
