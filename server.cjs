// Simple photo gallery server — no dependencies, just Node.
// Photos are stored in ./photos, order/metadata in ./photos/manifest.json
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const PORT = process.env.PORT || 4321;
const KEY = "Riopesto13!!";
const MAX_BYTES = 50 * 1024 * 1024; // 50 MB

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const PHOTOS_DIR = path.join(ROOT, "photos");
const MANIFEST = path.join(PHOTOS_DIR, "manifest.json");

fs.mkdirSync(PHOTOS_DIR, { recursive: true });
if (!fs.existsSync(MANIFEST)) fs.writeFileSync(MANIFEST, "[]");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

const ALLOWED_EXT = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".avif", ".heic"]);
// Formats browsers can't display: stored as-is, converted to a viewing JPEG via macOS `sips`.
const CONVERT_EXT = new Set([".arw", ".cr2", ".cr3", ".nef", ".dng", ".raf", ".rw2", ".orf", ".tif", ".tiff"]);

function sips(args) {
  return new Promise((resolve, reject) => {
    execFile("sips", args, { timeout: 60000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

async function imageDims(filePath) {
  try {
    const out = await sips(["-g", "pixelWidth", "-g", "pixelHeight", filePath]);
    const w = Number(/pixelWidth: (\d+)/.exec(out)?.[1]) || 0;
    const h = Number(/pixelHeight: (\d+)/.exec(out)?.[1]) || 0;
    return { w, h };
  } catch {
    return { w: 0, h: 0 };
  }
}

function unlinkPhoto(rel) {
  if (rel) fs.unlink(path.join(PHOTOS_DIR, path.basename(rel)), () => {});
}

function readManifest() {
  try {
    return JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  } catch {
    return [];
  }
}

function writeManifest(list) {
  fs.writeFileSync(MANIFEST, JSON.stringify(list, null, 2));
}

function json(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function serveFile(res, filePath) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404);
      return res.end("Not found");
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": "no-cache",
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = decodeURIComponent(url.pathname);

  // ---- API ----
  if (pathname === "/api/photos" && req.method === "GET") {
    return json(res, 200, readManifest());
  }

  if (pathname === "/api/photos" && req.method === "POST") {
    if (req.headers["x-gallery-key"] !== KEY) return json(res, 403, { error: "nope" });

    const name = String(req.headers["x-filename"] || "photo.jpg");
    let ext = path.extname(name).toLowerCase();
    if (!ALLOWED_EXT.has(ext) && !CONVERT_EXT.has(ext)) ext = ".jpg";

    const declared = Number(req.headers["content-length"] || 0);
    if (declared > MAX_BYTES) return json(res, 413, { error: "File is over 50 MB" });

    // ?originalFor=<id> attaches this upload as the unedited original of an existing photo.
    const origFor = url.searchParams.get("originalFor");
    if (origFor && !readManifest().some((p) => p.id === origFor)) {
      return json(res, 404, { error: "No such photo" });
    }

    const id = origFor || crypto.randomBytes(8).toString("hex");
    const file = origFor ? origFor + "-orig" + ext : id + ext;
    const dest = path.join(PHOTOS_DIR, file);
    const out = fs.createWriteStream(dest);
    let received = 0;
    let aborted = false;

    req.on("data", (chunk) => {
      received += chunk.length;
      if (received > MAX_BYTES && !aborted) {
        aborted = true;
        out.destroy();
        fs.unlink(dest, () => {});
        json(res, 413, { error: "File is over 50 MB" });
        req.destroy();
      }
    });
    req.pipe(out);

    async function finalize() {
      // Browsers can't render RAW/TIFF — keep the file, make a JPEG for display.
      let display = file;
      let raw = null;
      if (CONVERT_EXT.has(ext)) {
        raw = file;
        display = file.slice(0, -ext.length) + ".jpg";
        try {
          await sips(["-s", "format", "jpeg", "-s", "formatOptions", "92", dest, "--out", path.join(PHOTOS_DIR, display)]);
        } catch {
          fs.unlink(dest, () => {});
          return json(res, 422, { error: "Couldn't convert " + ext + " to a viewable image" });
        }
      }

      const list = readManifest();

      if (origFor) {
        const entry = list.find((p) => p.id === origFor);
        if (!entry) return json(res, 404, { error: "No such photo" });
        if (entry.orig && path.basename(entry.orig) !== display) unlinkPhoto(entry.orig);
        if (entry.origRaw && path.basename(entry.origRaw) !== raw) unlinkPhoto(entry.origRaw);
        entry.orig = "/photos/" + display;
        if (raw) entry.origRaw = "/photos/" + raw;
        else delete entry.origRaw;
        writeManifest(list);
        return json(res, 200, entry);
      }

      let w = Number(req.headers["x-width"]) || 0;
      let h = Number(req.headers["x-height"]) || 0;
      if (!w || !h) ({ w, h } = await imageDims(path.join(PHOTOS_DIR, display)));

      const replaceId = url.searchParams.get("replace");
      const entry = { id, file: "/photos/" + display, w, h };
      if (raw) entry.raw = "/photos/" + raw;
      const idx = replaceId ? list.findIndex((p) => p.id === replaceId) : -1;
      if (idx >= 0) {
        const old = list[idx];
        [old.file, old.raw, old.orig, old.origRaw].forEach(unlinkPhoto);
        list[idx] = entry;
      } else {
        list.push(entry);
      }
      writeManifest(list);
      json(res, 200, entry);
    }

    out.on("finish", () => {
      if (aborted) return;
      finalize().catch(() => json(res, 500, { error: "Failed to process file" }));
    });
    out.on("error", () => {
      if (!aborted) json(res, 500, { error: "Failed to save file" });
    });
    return;
  }

  const delMatch = pathname.match(/^\/api\/photos\/([a-f0-9]+)$/);
  if (delMatch && req.method === "DELETE") {
    if (req.headers["x-gallery-key"] !== KEY) return json(res, 403, { error: "nope" });
    const list = readManifest();
    const idx = list.findIndex((p) => p.id === delMatch[1]);
    if (idx < 0) return json(res, 404, { error: "Not found" });
    const [removed] = list.splice(idx, 1);
    [removed.file, removed.raw, removed.orig, removed.origRaw].forEach(unlinkPhoto);
    writeManifest(list);
    return json(res, 200, { ok: true });
  }

  // ---- Static files ----
  if (pathname.startsWith("/photos/")) {
    const file = path.join(PHOTOS_DIR, path.basename(pathname));
    return serveFile(res, file);
  }
  const rel = pathname === "/" ? "index.html" : pathname.slice(1);
  const safe = path.normalize(rel).replace(/^(\.\.[/\\])+/, "");
  return serveFile(res, path.join(PUBLIC_DIR, safe));
});

server.listen(PORT, () => {
  console.log(`Photo gallery running at http://localhost:${PORT}`);
});
