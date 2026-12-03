// Phần duy nhất phụ thuộc vào Shopee.
export interface VideoResult {
  url?: string;         // link mp4 ưu tiên (bản không logo nếu có)
  fallbackUrl?: string; // bản có logo / bản gốc
  hasLogo?: boolean;   // undefined = chưa xác định
  caption: string;
  cover?: string;
  author?: string;
  videoId: string;
  note?: string;
  variants?: { url: string; size: number; label: string }[];
}

const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";

const SHARE_RE = /sv\.shopee\.vn\/share-video\/([^/?#]+)/;

// vn.shp.ee -> shopee.vn/universal-link?redir=<sv.shopee.vn/share-video/ID> -> sv.shopee.vn/share-video/ID
// Đi từng bước redirect, nếu gặp universal-link thì lấy luôn tham số redir.
export async function expandShortLink(link: string): Promise<string> {
  let current = link;
  for (let i = 0; i < 6; i++) {
    if (SHARE_RE.test(current)) return current;
    const u = new URL(current);
    const redir = u.searchParams.get("redir");
    if (redir && SHARE_RE.test(redir)) return redir;
    const res = await fetch(current, { redirect: "manual", headers: { "User-Agent": UA } });
    const loc = res.headers.get("location");
    if (!loc) break;
    current = new URL(loc, current).toString();
  }
  throw new Error("Không tìm thấy trang share-video từ link này");
}

const meta = (html: string, prop: string) => {
  const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']*)["']`, "i"))
        ?? html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${prop}["']`, "i"));
  return m ? decodeEntities(m[1]) : "";
};
const decodeEntities = (s: string) =>
  s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

// og:description có dạng: "<caption> | <N> likes , watch @<user>'s video in Shopee Video"
export function parseCaption(desc: string): string {
  const m = desc.match(/^([\s\S]*) \| [\d.,]+[KkMm]? likes?\s*,\s*watch @/);
  return (m ? m[1] : desc).trim();
}

// Mở trang share-video bằng trình duyệt thật (headless), bắt request video và lưu nội dung JSON/JS để dò.
async function capture(pageUrl: string) {
  let pw: typeof import("playwright");
  try { pw = await import("playwright"); }
  catch { return { mp4: [] as string[], bodies: [] as { url: string; text: string }[] }; }
  const { chromium, devices } = pw;
  const browser = await chromium.launch();
  const found = new Set<string>();
  const bodies: { url: string; text: string }[] = [];
  try {
    const ctx = await browser.newContext({ ...devices["iPhone 13"] });
    const page = await ctx.newPage();
    page.on("response", async (r) => {
      const url = r.url();
      const ct = r.headers()["content-type"] ?? "";
      if (/video\/|mpegurl/i.test(ct) || /\.(mp4|m3u8)(\?|$)/i.test(url)) { found.add(url); return; }
      if (/json|javascript|html|text/i.test(ct)) {
        try { const t = await r.text(); if (t.length < 2_000_000) bodies.push({ url, text: t }); } catch { /* bỏ qua */ }
      }
    });
    await page.goto(pageUrl, { waitUntil: "networkidle", timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(4000);
  } finally {
    await browser.close();
  }
  return { mp4: [...found].filter((u) => /\.mp4/i.test(u)), bodies };
}

// Thử các biến thể tên file bằng HEAD (cùng host với link mẫu, các host CDN đều trả cùng một file).
async function probeVariants(sample: string) {
  const su = new URL(sample);
  const m = su.pathname.match(/^(.*\/mms\/)([^./]+)\.(.+)\.mp4$/);
  if (!m) return [];
  const [, dir, stem, rest] = m;
  const names: [string, string][] = [
    [`${stem}.mp4`, "Bản gốc (tên file không hậu tố)"],
    [`${stem}.default.mp4`, "Bản default"],
    [`${stem}.${rest}.mp4`, "Bản có logo (watermarkVideoUrl)"],
  ];
  const out: { url: string; size: number; label: string }[] = [];
  for (const [n, label] of names) {
    const url = `https://${su.hostname}${dir}${n}`;
    try {
      const r = await fetch(url, { method: "HEAD", headers: { "User-Agent": UA, Referer: "https://sv.shopee.vn/" } });
      const size = Number(r.headers.get("content-length") ?? 0);
      console.log("[variant]", r.status, size, label, url);
      // File dưới ~100 KB không phải video thật (vd. file giữ chỗ 9,5 KB), bỏ qua.
      if (r.ok && size > 100_000) out.push({ url, size, label });
    } catch { console.log("[variant] lỗi kết nối", url); }
  }
  return out;
}

// Trang share-video render sẵn dữ liệu trong <script id="__NEXT_DATA__">.
function readNextData(html: string): any | null {
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

export async function resolveVideo(shareLink: string): Promise<VideoResult> {
  const pageUrl = await expandShortLink(shareLink);
  const videoId = decodeURIComponent(pageUrl.match(SHARE_RE)![1]);
  const html = await (await fetch(pageUrl, { headers: { "User-Agent": UA } })).text();

  const v = readNextData(html)?.props?.pageProps?.mediaInfo?.video;
  const caption: string = v?.caption ?? parseCaption(meta(html, "og:description"));
  const author = meta(html, "og:title").replace(/ on Shopee Video$/, "");
  const cover = meta(html, "og:image");

  if (v) {
    console.log("[mediaInfo.video] các trường:", Object.keys(v).join(", "));
    for (const [k, x] of Object.entries(v)) if (typeof x === "string" && /^https?:/.test(x)) console.log("  " + k + ":", x);
  }

  // Ưu tiên đọc thẳng từ dữ liệu trang; nếu không có thì mở trình duyệt thật để bắt request video.
  let sample: string | undefined = v?.watermarkVideoUrl;
  if (!sample) sample = (await capture(pageUrl)).mp4[0];
  if (!sample) return { caption, author, cover, videoId, note: "Đã lấy caption, chưa tìm được link video (xem log trong terminal)" };

  const variants = await probeVariants(sample);
  const plain = variants.find((x) => x.label.startsWith("Bản gốc"));
  // Chưa kiểm chứng "bản gốc" có hết logo hay không nên hasLogo để undefined.
  return { url: plain?.url ?? sample, fallbackUrl: sample, caption, author, cover, videoId, variants };
}
