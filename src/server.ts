import express from "express";
import { Readable } from "node:stream";
import { timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";
import { resolveVideo } from "./resolve.js";

const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.PORT ?? 3000);
const PASSWORD = process.env.PASSWORD ?? "";
const loopback = HOST === "127.0.0.1" || HOST === "localhost";
if (!loopback && !PASSWORD) {
  console.error("Khi mở ra ngoài localhost phải đặt biến môi trường PASSWORD.");
  process.exit(1);
}

const app = express();

// Đăng nhập bằng mật khẩu (Basic auth, tên đăng nhập để trống hoặc gì cũng được).
if (PASSWORD) {
  const want = Buffer.from(PASSWORD);
  app.use((req, res, next) => {
    const [scheme, b64] = (req.headers.authorization ?? "").split(" ");
    if (scheme === "Basic" && b64) {
      const decoded = Buffer.from(b64, "base64").toString();
      const got = Buffer.from(decoded.slice(decoded.indexOf(":") + 1));
      if (got.length === want.length && timingSafeEqual(got, want)) return next();
    }
    res.setHeader("WWW-Authenticate", 'Basic realm="shopee-dl"');
    res.status(401).send("Cần mật khẩu");
  });
}

app.use(express.json());
app.use(express.static("public"));

// Chỉ cho phép proxy tải từ các host này (chỉnh theo CDN thực tế bạn thấy).
const ALLOWED = (process.env.ALLOWED_HOSTS ?? "susercontent.com,shopee.vn,shp.ee").split(",");
const hostOk = (u: string) => {
  try { const h = new URL(u).hostname; return ALLOWED.some(d => h === d || h.endsWith("." + d)); }
  catch { return false; }
};

app.post("/api/resolve", async (req, res) => {
  const urls: string[] = (req.body?.urls ?? []).filter((u: string) => /^https?:\/\//.test(u));
  const items = [];
  for (const link of urls) {
    try { items.push({ link, ok: true, ...(await resolveVideo(link)) }); }
    catch (e) { items.push({ link, ok: false, error: (e as Error).message }); }
  }
  res.json({ items });
});

app.get("/api/download", async (req, res) => {
  const url = String(req.query.url ?? "");
  const name = String(req.query.name ?? "video").replace(/[^\w.-]/g, "_");
  if (!hostOk(url)) return res.status(400).send("Host không được phép");
  const upstream = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0", Referer: "https://sv.shopee.vn/" } });
  if (!upstream.ok || !upstream.body) return res.status(502).send("Không tải được video");
  res.setHeader("Content-Type", "video/mp4");
  res.setHeader("Content-Disposition", `attachment; filename="${name}.mp4"`);
  const len = upstream.headers.get("content-length");
  if (len) res.setHeader("Content-Length", len);
  Readable.fromWeb(upstream.body as any).pipe(res); // stream thẳng, không encode lại
});

app.listen(PORT, HOST, () => {
  console.log(`Máy tính: http://localhost:${PORT}`);
  if (!loopback) {
    for (const list of Object.values(networkInterfaces()))
      for (const i of list ?? []) if (i.family === "IPv4" && !i.internal) console.log(`Điện thoại: http://${i.address}:${PORT}`);
  }
});
