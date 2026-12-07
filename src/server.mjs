import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { backupVersion, listBackups, defaultBackupDir } from "./backup.mjs";
import { launchVersion } from "./launcher.mjs";
import { detectPatch } from "./patcher.mjs";
import { scan } from "./scanner.mjs";
import { humanSize } from "./util.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "..", "web");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function sendJson(res, code, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function publicReport(root) {
  const report = scan(root);
  return {
    ...report,
    backupDir: defaultBackupDir(),
    backups: listBackups(),
    totalHuman: humanSize(report.totalBytes),
    versions: report.versions.map((v) => ({
      version: v.version,
      dirName: v.dirName,
      path: v.path,
      bytes: v.bytes,
      humanBytes: humanSize(v.bytes),
      files: v.files,
      manifestOk: v.manifestOk,
      generatedAt: v.generatedAt,
      installedAt: v.installedAt,
      chromium: v.chromedir,
      asarBytes: v.asar.bytes,
      autoUpdatePatched: v.asar.autoUpdatePatched,
      active: report.active === v.version && report.versions[0]?.dirName === v.dirName,
    })),
  };
}

export function createServer({ root, port = 4732, host = "127.0.0.1" } = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
    try {
      if (url.pathname === "/api/report" && req.method === "GET") {
        sendJson(res, 200, publicReport(root));
        return;
      }

      if (url.pathname === "/api/backup" && req.method === "POST") {
        const body = JSON.parse((await readBody(req)) || "{}");
        const report = scan(root);
        const target = report.versions.find((v) => v.dirName === body.dirName || v.version === body.version);
        if (!target) return sendJson(res, 404, { error: "版本不存在" });
        const r = backupVersion(target, { destDir: body.destDir });
        return sendJson(res, 200, { ok: true, dest: r.dest, files: r.files, bytes: r.bytes, skipped: r.skipped });
      }

      if (url.pathname === "/api/launch" && req.method === "POST") {
        const body = JSON.parse((await readBody(req)) || "{}");
        const report = scan(root);
        const target = report.versions.find((v) => v.dirName === body.dirName || v.version === body.version);
        if (!target) return sendJson(res, 404, { error: "版本不存在" });
        const r = launchVersion(target, { userDataDir: body.userDataDir, detached: true });
        return sendJson(res, 200, { ok: true, ...r });
      }

      if (url.pathname === "/api/patch" && req.method === "GET") {
        const report = scan(root);
        return sendJson(
          res,
          200,
          report.versions.map((v) => ({ version: v.version, ...detectPatch(v.asar.exists ? path.join(v.path, "resources", "app.asar") : "") }))
        );
      }

      // 静态资源
      let rel = url.pathname === "/" ? "/index.html" : url.pathname;
      rel = decodeURIComponent(rel).replace(/\.\./g, "");
      const file = path.join(WEB_DIR, rel);
      if (!file.startsWith(WEB_DIR)) {
        res.writeHead(403).end("forbidden");
        return;
      }
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        const body = fs.readFileSync(file);
        res.writeHead(200, {
          "content-type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
          "content-length": body.length,
        });
        res.end(body);
        return;
      }
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("404 not found");
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve({ server, port, host }));
  });
}

export async function startServer({ root, port = 4732 } = {}) {
  const { port: actual } = await createServer({ root, port });
  return actual;
}

// 允许 `node src/server.mjs --root X --port Y` 直接启动
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const root = get("--root");
  const port = Number(get("--port") || 4732);
  startServer({ root, port })
    .then((p) => {
      console.log(`wb-version-manager UI: http://127.0.0.1:${p}`);
    })
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
