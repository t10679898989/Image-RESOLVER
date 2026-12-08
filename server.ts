import express from "express";
import path from "path";
import crypto from "crypto";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";

dotenv.config();

const app = express();

const rawPort = process.env.PORT || "10000";
const PORT = Number(rawPort);

if (!Number.isFinite(PORT)) {
  throw new Error(`Invalid PORT: ${rawPort}`);
}

// Increase request size limits for base64 uploads
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

// Temporary storage for images
// Key: unique ID, Value: image metadata & data
interface TempImage {
  id: string;
  filename: string;
  base64: string;
  mimeType: string;
  expireAt: number;
}
const tempStore = new Map<string, TempImage>();

// Serve CORS headers for any external engines attempting to scrape
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept");
  next();
});

// Clean up expired temp images every 1 minute
setInterval(() => {
  const now = Date.now();
  for (const [id, img] of tempStore.entries()) {
    if (img.expireAt < now) {
      tempStore.delete(id);
    }
  }
}, 60000);

// Initialize Gemini Client
const aiKey = process.env.GEMINI_API_KEY;
let ai: GoogleGenAI | null = null;
if (aiKey && aiKey !== "MY_GEMINI_API_KEY") {
  ai = new GoogleGenAI({
    apiKey: aiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

// ---------------------- API ROUTES ----------------------

// Proxy endpoint for downloading external image thumbnails to calculate hashes on frontend canvas without CORS taints
app.get("/api/proxy-image", async (req, res) => {
  try {
    const { url } = req.query;
    if (!url) {
      return res.status(400).send("Error: Missing url parameter");
    }
    const response = await fetch(url as string, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
      }
    });
    if (!response.ok) {
      throw new Error(`Target image replied with status code ${response.status}`);
    }
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const contentType = response.headers.get("content-type") || "image/jpeg";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": buffer.length,
      "Cache-Control": "public, max-age=1800", // Cache for 30 minutes
      "Access-Control-Allow-Origin": "*",
    });
    res.end(buffer);
  } catch (error: any) {
    res.status(500).send("Proxy error: " + error.message);
  }
});

function parseFileSizeToBytes(text?: string): number | undefined {
  if (!text) return undefined;
  const match = text.match(/([\d,.]+)\s*(Bytes?|Ki?B|Mi?B|Gi?B)\b/i);
  if (!match) return undefined;
  const num = parseFloat(match[1].replace(/,/g, ""));
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const unit = match[2].toUpperCase();
  if (unit.startsWith("G")) return Math.round(num * 1024 * 1024 * 1024);
  if (unit.startsWith("M")) return Math.round(num * 1024 * 1024);
  if (unit.startsWith("K")) return Math.round(num * 1024);
  return Math.round(num);
}

function dataUrlToBlob(dataUrl: string): { blob: Blob; ext: string } | null {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) return null;
  const mime = match[1] || "image/jpeg";
  const buffer = Buffer.from(match[2], "base64");
  const ext = mime.includes("png") ? "png" : mime.includes("gif") ? "gif" : "jpg";
  return { blob: new Blob([buffer], { type: mime }), ext };
}

function isLocalhostUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return ["localhost", "127.0.0.1", "0.0.0.0"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

// Proxy route for TinEye automatic search matching via JSON API
app.post("/api/search-tineye", async (req, res) => {
  try {
    const { tempUrl, searchImageDataUrl } = req.body;
    if (!tempUrl && !searchImageDataUrl) {
      return res.status(400).json({ error: "Missing tempUrl param" });
    }

    const baseHeaders = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      "Accept": "application/json, text/plain, */*",
      "Origin": "https://tineye.com",
      "Referer": "https://tineye.com/"
    };

    const queryByFileUpload = async (): Promise<Response | null> => {
      let filePart = typeof searchImageDataUrl === "string" ? dataUrlToBlob(searchImageDataUrl) : null;
      if (!filePart && tempUrl) {
        try {
          const imgRes = await fetch(tempUrl, {
            headers: { "User-Agent": baseHeaders["User-Agent"] },
            signal: AbortSignal.timeout(15000)
          });
          if (imgRes.ok) {
            const ct = imgRes.headers.get("content-type") || "image/jpeg";
            const buf = Buffer.from(await imgRes.arrayBuffer());
            const ext = ct.includes("png") ? "png" : ct.includes("gif") ? "gif" : "jpg";
            filePart = { blob: new Blob([buf], { type: ct }), ext };
          }
        } catch {
          // ignore local fetch failure
        }
      }
      if (!filePart) return null;
      const formData = new FormData();
      formData.append("image", filePart.blob, `query.${filePart.ext}`);
      return fetch("https://tineye.com/api/v1/result_json/?sort=size&order=desc&limit=20", {
        method: "POST",
        body: formData,
        headers: baseHeaders,
        signal: AbortSignal.timeout(25000)
      });
    };

    let result: Response | null = null;
    if (tempUrl && !isLocalhostUrl(tempUrl)) {
      result = await fetch(
        `https://tineye.com/api/v1/result_json/?sort=size&order=desc&limit=20&url=${encodeURIComponent(tempUrl)}`,
        {
          headers: baseHeaders,
          signal: AbortSignal.timeout(25000)
        }
      );
      if (result.status === 422) {
        const uploadedRes = await queryByFileUpload();
        if (uploadedRes) result = uploadedRes;
      }
    } else {
      result = await queryByFileUpload();
    }

    if (!result) {
      return res.json({ success: false, results: [], error: "manual_required" });
    }

    const rawText = await result.text();
    const lowerText = rawText.toLowerCase();
    if (
      result.status === 401 ||
      result.status === 403 ||
      lowerText.includes("just a moment...") ||
      lowerText.includes("cloudflare") ||
      lowerText.includes("cf_turnstile") ||
      lowerText.includes("turnstile")
    ) {
      return res.json({ success: false, results: [], error: "cloudflare_block" });
    }
    if (result.status === 429 || lowerText.includes("rate limit")) {
      return res.json({ success: false, results: [], error: "rate_limit" });
    }
    if (!result.ok) {
      return res.json({ success: false, results: [], error: `TinEye status ${result.status}` });
    }

    let data: any;
    try {
      data = JSON.parse(rawText);
    } catch {
      return res.json({ success: false, results: [], error: "cloudflare_block" });
    }

    if (data?.need_turnstile || data?.turnstile_required) {
      return res.json({ success: false, results: [], error: "cloudflare_block" });
    }

    const matches = Array.isArray(data?.matches) ? data.matches : [];
    const querySearchUrl = data?.query_hash
      ? `https://tineye.com/search/${data.query_hash}`
      : (tempUrl ? `https://tineye.com/search?url=${encodeURIComponent(tempUrl)}` : "https://tineye.com/");

    const formattedResults: any[] = [];
    for (const m of matches) {
      const width = Number(m.width) || 0;
      const height = Number(m.height) || 0;
      const fileSizeBytes = typeof m.filesize === "number" && m.filesize > 0 ? m.filesize : undefined;
      const firstBacklink = Array.isArray(m.backlinks) && m.backlinks.length > 0 ? m.backlinks[0] : null;
      const directImageUrl = firstBacklink?.url || "";
      const sourcePageUrl = firstBacklink?.backlink || directImageUrl || querySearchUrl;
      const candidateUrl = directImageUrl || sourcePageUrl;
      const thumbnailUrl = m.image_url || "";
      const score = typeof m.score === "number" ? Math.round(m.score * 10) / 10 : 85;
      const ext = m.format ? ` (${String(m.format).toUpperCase()})` : "";
      const sizeStr = fileSizeBytes ? `, ${formatBytesServer(fileSizeBytes)}${ext}` : (ext ? ext : "");

      if (candidateUrl) {
        formattedResults.push({
          candidateUrl,
          sourcePageUrl,
          thumbnailUrl,
          title: m.domain ? `TinEye (${m.domain})` : "TinEye Match",
          similarity: score,
          width,
          height,
          fileSizeBytes,
          trustedMatch: score >= 40,
          resolutionText: width && height ? `${width}x${height}${sizeStr}` : ""
        });
      }
    }

    res.json({ success: true, results: formattedResults });
  } catch (error: any) {
    res.json({ success: false, results: [], error: error.message });
  }
});

function formatBytesServer(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

async function searchMoebooruSimilar(options: {
  apiBaseUrl: string;
  publicBaseUrl: string;
  siteLabel: string;
  tempUrl: string;
  searchImageDataUrl?: string;
}) {
  const { apiBaseUrl, publicBaseUrl, siteLabel, tempUrl, searchImageDataUrl } = options;
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Accept": "application/json,text/html,*/*"
  };

  let result: Response | null = null;
  let text = "";

  if (tempUrl && !isLocalhostUrl(tempUrl)) {
    const targetUrl = `${apiBaseUrl}/post/similar.json?url=${encodeURIComponent(tempUrl)}`;
    result = await fetch(targetUrl, { headers, signal: AbortSignal.timeout(15000) });
    text = await result.text();
  }

  if ((!result || !result.ok || text.trim().startsWith("<")) && typeof searchImageDataUrl === "string") {
    const filePart = dataUrlToBlob(searchImageDataUrl);
    if (filePart) {
      const formData = new FormData();
      formData.append("file", filePart.blob, `query.${filePart.ext}`);
      result = await fetch(`${apiBaseUrl}/post/similar.json`, {
        method: "POST",
        body: formData,
        headers,
        signal: AbortSignal.timeout(20000)
      });
      text = await result.text();
    }
  }

  if (!result) {
    return { success: false, error: "manual_required", results: [] };
  }

  if (result.status === 403 || text.includes("Just a moment...") || text.includes("Cloudflare")) {
    return { success: false, error: "cloudflare_block", results: [] };
  }
  if (result.status === 429 || text.toLowerCase().includes("rate limit")) {
    return { success: false, error: "rate_limit", results: [] };
  }
  if (!result.ok) {
    throw new Error(`${siteLabel} returned status code ${result.status}`);
  }

  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${siteLabel} returned non-JSON response`);
  }

  // If URL fetch returned API error inside HTTP 200 JSON, retry once with file upload
  if (data?.success === false && typeof searchImageDataUrl === "string" && !text.includes("posts")) {
    const filePart = dataUrlToBlob(searchImageDataUrl);
    if (filePart) {
      const formData = new FormData();
      formData.append("file", filePart.blob, `query.${filePart.ext}`);
      const retryRes = await fetch(`${apiBaseUrl}/post/similar.json`, {
        method: "POST",
        body: formData,
        headers,
        signal: AbortSignal.timeout(20000)
      });
      if (retryRes.ok) {
        try {
          data = JSON.parse(await retryRes.text());
        } catch {
          // keep original data
        }
      }
    }
  }

  if (data?.success === false) {
    throw new Error(data.reason || data.message || `${siteLabel} search failed`);
  }

  const posts = Array.isArray(data?.posts) ? data.posts : [];
  const formattedResults = posts.map((post: any) => {
    const width = Number(post.width) || 0;
    const height = Number(post.height) || 0;
    const fileSizeBytes = typeof post.file_size === "number" && post.file_size > 0 ? post.file_size : undefined;
    const parsedSim = Number(post.similarity);
    const similarity = Number.isFinite(parsedSim) && parsedSim > 0 ? Math.round(parsedSim * 10) / 10 : 85;
    let thumbnailUrl = post.preview_url || post.sample_url || "";
    if (thumbnailUrl.startsWith("//")) thumbnailUrl = "https:" + thumbnailUrl;
    const candidateUrl = `${publicBaseUrl}/post/show/${post.id}`;
    const ext = post.file_ext ? ` (${String(post.file_ext).toUpperCase()})` : "";
    const sizeLabel = fileSizeBytes ? `, ${formatBytesServer(fileSizeBytes)}${ext}` : "";

    return {
      candidateUrl,
      sourcePageUrl: candidateUrl,
      thumbnailUrl,
      title: `${siteLabel} #${post.id}`,
      similarity,
      width,
      height,
      fileSizeBytes,
      resolutionText: width && height ? `${width}x${height}${sizeLabel}` : ""
    };
  });

  return { success: true, results: formattedResults };
}

// Proxy route for Konachan automatic search matching (returns size + dimensions + similarity; falls back to IQDB for explicit posts)
app.post("/api/search-konachan", async (req, res) => {
  try {
    const { tempUrl, searchImageDataUrl } = req.body;
    if (!tempUrl && !searchImageDataUrl) {
      return res.status(400).json({ error: "Missing tempUrl param" });
    }
    const payload = await searchMoebooruSimilar({
      apiBaseUrl: "https://konachan.net",
      publicBaseUrl: "https://konachan.com",
      siteLabel: "Konachan",
      tempUrl: tempUrl || "",
      searchImageDataUrl
    });

    // konachan.net omits Explicit (R18) posts; if 0 results, fall back to IQDB (which indexes konachan.com including explicit)
    if (payload.success && payload.results.length === 0) {
      const iqdbPayload = await fetchIqdbShared(tempUrl || "", searchImageDataUrl);
      if (iqdbPayload.success) {
        const konachanFromIqdb = iqdbPayload.results.filter(item => item.service === "konachan");
        if (konachanFromIqdb.length > 0) {
          return res.json({ success: true, results: konachanFromIqdb });
        }
      }
    }

    res.json(payload);
  } catch (error: any) {
    res.json({ success: false, results: [], error: error.message });
  }
});

// Proxy route for yande.re automatic search matching (returns size + dimensions + similarity)
app.post("/api/search-yandere", async (req, res) => {
  try {
    const { tempUrl, searchImageDataUrl } = req.body;
    if (!tempUrl && !searchImageDataUrl) {
      return res.status(400).json({ error: "Missing tempUrl param" });
    }
    const payload = await searchMoebooruSimilar({
      apiBaseUrl: "https://yande.re",
      publicBaseUrl: "https://yande.re",
      siteLabel: "yande.re",
      tempUrl: tempUrl || "",
      searchImageDataUrl
    });
    res.json(payload);
  } catch (error: any) {
    res.json({ success: false, results: [], error: error.message });
  }
});

async function searchSauceNaoByDb(tempUrl: string, db: number, defaultTitle: string, pixivOnly = false) {
  const targetUrl = `https://saucenao.com/search.php?db=${db}&url=${encodeURIComponent(tempUrl)}`;
  const result = await fetch(targetUrl, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    },
    signal: AbortSignal.timeout(20000)
  });

  const html = await result.text();
  if (result.status === 403 || html.includes("Just a moment...") || html.includes("Cloudflare")) {
    return { success: false, error: "cloudflare_block", results: [] };
  }
  if (result.status === 429 || html.includes("rate limit") || html.includes("3 searches every 30 seconds")) {
    return { success: false, error: "rate_limit", results: [] };
  }
  if (!result.ok) {
    throw new Error(`SauceNAO returned status code ${result.status}`);
  }

  const formattedResults: any[] = [];
  const resultRegex = /<div class="result.*?">([\s\S]*?)<\/div>\s*<!-- end result -->/g;
  let match;
  while ((match = resultRegex.exec(html)) !== null) {
    const block = match[1];

    let similarity = 0;
    const simMatch = block.match(/<div class="resultsimilarityinfo">([\d.]+)%<\/div>/);
    if (simMatch) {
      similarity = parseFloat(simMatch[1]);
    }

    let title = defaultTitle;
    const titleMatch = block.match(/<div class="resulttitle">([^<]+)<\/div>/);
    if (titleMatch) {
      title = titleMatch[1].trim();
    }

    let thumbnailUrl = "";
    const imgMatch = block.match(/<img[^>]+src="([^"]+)"/);
    if (imgMatch) {
      thumbnailUrl = imgMatch[1];
      if (thumbnailUrl.startsWith("/")) {
        thumbnailUrl = "https://saucenao.com" + thumbnailUrl;
      }
    }

    let candidateUrl = "";
    const linkMatch = block.match(/<div class="resultcontent">[\s\S]*?<a[^>]*href="([^"]+)"/);
    if (linkMatch) {
      candidateUrl = linkMatch[1];
    } else {
      candidateUrl = `https://saucenao.com/search.php?db=${db}&url=${encodeURIComponent(tempUrl)}`;
    }

    if (pixivOnly && !candidateUrl.includes("pixiv.net") && !block.toLowerCase().includes("pixiv")) {
      continue;
    }

    let width = 0, height = 0;
    const resMatch = block.match(/(\d+)\s*[xX×]\s*(\d+)/);
    if (resMatch) {
      width = parseInt(resMatch[1], 10);
      height = parseInt(resMatch[2], 10);
    }

    formattedResults.push({
      candidateUrl,
      sourcePageUrl: candidateUrl,
      thumbnailUrl,
      title,
      similarity,
      width,
      height,
      resolutionText: width && height ? `${width}x${height}` : ""
    });
  }

  return { success: true, results: formattedResults };
}

// Proxy route for SauceNAO automatic search matching
app.post("/api/search-saucenao", async (req, res) => {
  try {
    const { tempUrl } = req.body;
    if (!tempUrl) {
      return res.status(400).json({ error: "Missing tempUrl param" });
    }
    res.json(await searchSauceNaoByDb(tempUrl, 999, "SauceNAO Match", false));
  } catch (error: any) {
    res.json({ success: false, results: [], error: error.message });
  }
});

// Proxy route for Pixiv automatic search matching via SauceNAO Pixiv DB (db=5)
app.post("/api/search-pixiv", async (req, res) => {
  try {
    const { tempUrl } = req.body;
    if (!tempUrl) {
      return res.status(400).json({ error: "Missing tempUrl param" });
    }
    res.json(await searchSauceNaoByDb(tempUrl, 5, "Pixiv Artwork Match", true));
  } catch (error: any) {
    res.json({ success: false, results: [], error: error.message });
  }
});

interface IqdbParsedItem {
  candidateUrl: string;
  sourcePageUrl: string;
  thumbnailUrl: string;
  title: string;
  similarity: number;
  width: number;
  height: number;
  resolutionText: string;
  service: string;
  trustedMatch?: boolean;
}

interface IqdbCacheEntry {
  expiresAt: number;
  payload: { success: boolean; error?: string; results: IqdbParsedItem[] };
}

const iqdbCache = new Map<string, IqdbCacheEntry>();
const iqdbInFlight = new Map<string, Promise<{ success: boolean; error?: string; results: IqdbParsedItem[] }>>();

function detectIqdbService(url: string): string {
  const lower = url.toLowerCase();
  if (lower.includes("gelbooru.com")) return "gelbooru";
  if (lower.includes("sankakucomplex.com")) return "sankaku";
  if (lower.includes("e-shuushuu.net")) return "e-shuushuu";
  if (lower.includes("zerochan.net")) return "zerochan";
  if (lower.includes("anime-pictures.net")) return "anime-pictures";
  if (lower.includes("danbooru.donmai.us")) return "danbooru";
  if (lower.includes("konachan.com") || lower.includes("konachan.net")) return "konachan";
  if (lower.includes("yande.re")) return "yandere";
  return "iqdb";
}

function getIqdbTitleForService(service: string): string {
  switch (service) {
    case "gelbooru": return "Gelbooru Source File";
    case "sankaku": return "Sankaku Channel Match";
    case "e-shuushuu": return "e-shuushuu Match";
    case "zerochan": return "Zerochan Match";
    case "anime-pictures": return "Anime-Pictures Match";
    case "danbooru": return "Danbooru Source File";
    case "konachan": return "Konachan Match";
    case "yandere": return "yande.re Match";
    default: return "Anime Fanart Match";
  }
}

function parseIqdbTables(sectionHtml: string, isMoreSection: boolean): IqdbParsedItem[] {
  const items: IqdbParsedItem[] = [];
  const tableRegex = /<table\b[^>]*>((?:(?!<table\b)[\s\S])*?)<\/table>/gi;
  let tableMatch;
  while ((tableMatch = tableRegex.exec(sectionHtml)) !== null) {
    const tableContent = tableMatch[1];
    // Skip "Your image" block or form tables without a result link inside td.image
    const imageCellMatch = tableContent.match(
      /<td[^>]*class=['"]image['"][^>]*>\s*<a\b[^>]*href=['"]([^'"]+)['"][^>]*>\s*<img\b[^>]*src=['"]([^'"]+)['"][^>]*>\s*<\/a>([\s\S]*)/i
    );
    if (!imageCellMatch) continue;

    let href = imageCellMatch[1];
    let src = imageCellMatch[2];
    const rowContent = imageCellMatch[3];

    if (href.startsWith("//")) href = "https:" + href;
    if (src.startsWith("/")) src = "https://iqdb.org" + src;

    let width = 0, height = 0, similarity = isMoreSection ? 45 : 85;
    const resMatch = rowContent.match(/(\d+)\s*[x×]\s*(\d+)/i);
    if (resMatch) {
      width = parseInt(resMatch[1], 10);
      height = parseInt(resMatch[2], 10);
    }
    const simMatch = rowContent.match(/([\d.]+)%\s*similarity/i);
    if (simMatch) {
      similarity = parseFloat(simMatch[1]);
    }

    // Filter out very low similarity noise in "Other results" (< 55%)
    if (isMoreSection && similarity < 55) {
      continue;
    }

    const isPrimaryVerified = !isMoreSection && (
      tableContent.includes("Best match") ||
      tableContent.includes("Additional match") ||
      (tableContent.includes("Possible match") && similarity >= 65) ||
      similarity >= 68
    );

    const primaryService = detectIqdbService(href);
    items.push({
      candidateUrl: href,
      sourcePageUrl: href,
      thumbnailUrl: src,
      title: getIqdbTitleForService(primaryService),
      similarity,
      width,
      height,
      resolutionText: width && height ? `${width}x${height}` : "",
      service: primaryService,
      trustedMatch: isPrimaryVerified
    });

    const secondaryRegex = /<span class=["']el["']>\s*<a[^>]*href=["']([^"']+)["'][^>]*>/g;
    let secMatch;
    while ((secMatch = secondaryRegex.exec(rowContent)) !== null) {
      let secHref = secMatch[1];
      if (secHref.startsWith("//")) secHref = "https:" + secHref;
      const secService = detectIqdbService(secHref);
      if (secService !== primaryService) {
        items.push({
          candidateUrl: secHref,
          sourcePageUrl: secHref,
          thumbnailUrl: src,
          title: getIqdbTitleForService(secService),
          similarity,
          width,
          height,
          resolutionText: width && height ? `${width}x${height}` : "",
          service: secService,
          trustedMatch: isPrimaryVerified
        });
      }
    }
  }
  return items;
}

async function fetchIqdbShared(
  tempUrl: string,
  searchImageDataUrl?: string
): Promise<{ success: boolean; error?: string; results: IqdbParsedItem[] }> {
  const cacheKey = tempUrl || (searchImageDataUrl ? searchImageDataUrl.slice(0, 128) : "empty");
  const now = Date.now();
  const cached = iqdbCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.payload;
  }

  const existingPromise = iqdbInFlight.get(cacheKey);
  if (existingPromise) {
    return existingPromise;
  }

  const submitIqdbRequest = async (useFile: boolean) => {
    const formData = new FormData();
    if (useFile && typeof searchImageDataUrl === "string") {
      const filePart = dataUrlToBlob(searchImageDataUrl);
      if (filePart) {
        formData.append("file", filePart.blob, `query.${filePart.ext}`);
      } else if (tempUrl) {
        formData.append("url", tempUrl);
      }
    } else if (tempUrl) {
      formData.append("url", tempUrl);
    }
    for (const sid of ["1", "2", "3", "4", "5", "6", "11", "13"]) {
      formData.append("service[]", sid);
    }

    const result = await fetch("https://iqdb.org/", {
      method: "POST",
      body: formData,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
      },
      signal: AbortSignal.timeout(45000)
    });
    const html = await result.text();
    return { result, html };
  };

  const runPromise = (async () => {
    try {
      // Prefer direct JPEG file upload when searchImageDataUrl is present (avoids WebP/size/ImgBB fetch errors)
      const preferFile = Boolean(searchImageDataUrl);
      let { result, html } = await submitIqdbRequest(preferFile);

      // If IQDB actually queued our request (not the static JS template), wait briefly and retry once
      const isQueuedPage =
        html.includes("Your query has been queued") ||
        /<[^>]+id=['"]queue['"][^>]*>[^<]*(?:queued|Place in queue)/i.test(html) ||
        /queue\(\s*\d+/.test(html);
      if (isQueuedPage && !html.includes("id='pages'") && !html.includes('id="pages"')) {
        await new Promise(resolve => setTimeout(resolve, 2500));
        ({ result, html } = await submitIqdbRequest(preferFile));
      }

      // If URL fetch returned an IQDB error and we have searchImageDataUrl, retry via direct file upload
      const errMatch = html.match(/<div[^>]*class=['"]err['"][^>]*>([\s\S]*?)<\/div>/i);
      if (errMatch && !preferFile && searchImageDataUrl) {
        ({ result, html } = await submitIqdbRequest(true));
      }

      if (result.status === 403 || html.includes("Just a moment...") || html.includes("Cloudflare")) {
        const failPayload = { success: false, error: "cloudflare_block", results: [] };
        iqdbCache.set(cacheKey, { expiresAt: Date.now() + 20 * 1000, payload: failPayload });
        return failPayload;
      }
      const stillQueued =
        (html.includes("Your query has been queued") ||
          /<[^>]+id=['"]queue['"][^>]*>[^<]*(?:queued|Place in queue)/i.test(html)) &&
        !html.includes("id='pages'") &&
        !html.includes('id="pages"');
      if (result.status === 429 || html.includes("rate limit") || stillQueued) {
        const failPayload = { success: false, error: "rate_limit", results: [] };
        iqdbCache.set(cacheKey, { expiresAt: Date.now() + 20 * 1000, payload: failPayload });
        return failPayload;
      }
      if (!result.ok) {
        throw new Error(`IQDB returned status code ${result.status}`);
      }

      const finalErrMatch = html.match(/<div[^>]*class=['"]err['"][^>]*>([\s\S]*?)<\/div>/i);
      if (finalErrMatch && !html.includes("id='pages'") && !html.includes('id="pages"')) {
        const failPayload = { success: false, error: finalErrMatch[1].replace(/<[^>]+>/g, "").trim() || "manual_required", results: [] };
        iqdbCache.set(cacheKey, { expiresAt: Date.now() + 20 * 1000, payload: failPayload });
        return failPayload;
      }

      const moreIdx = html.search(/<div[^>]*id=['"]more1['"]/i);
      const primaryHtml = moreIdx >= 0 ? html.slice(0, moreIdx) : html;
      const moreHtml = moreIdx >= 0 ? html.slice(moreIdx) : "";

      const primaryResults = parseIqdbTables(primaryHtml, false);
      const moreResults = moreHtml ? parseIqdbTables(moreHtml, true) : [];
      const formattedResults = [...primaryResults, ...moreResults];

      const payload = { success: true, results: formattedResults };
      iqdbCache.set(cacheKey, { expiresAt: Date.now() + 5 * 60 * 1000, payload });
      return payload;
    } catch (error: any) {
      const failPayload = { success: false, results: [], error: error.message };
      iqdbCache.set(cacheKey, { expiresAt: Date.now() + 20 * 1000, payload: failPayload });
      return failPayload;
    } finally {
      iqdbInFlight.delete(cacheKey);
    }
  })();

  iqdbInFlight.set(cacheKey, runPromise);
  return runPromise;
}

// Proxy route for IQDB automatic search matching
app.post("/api/search-iqdb", async (req, res) => {
  try {
    const { tempUrl, searchImageDataUrl } = req.body;
    if (!tempUrl && !searchImageDataUrl) {
      return res.status(400).json({ error: "Missing tempUrl param" });
    }
    const payload = await fetchIqdbShared(tempUrl || "", searchImageDataUrl);
    res.json(payload);
  } catch (error: any) {
    res.json({ success: false, results: [], error: error.message });
  }
});

// IQDB-backed service routes for Gelbooru, Sankaku, e-shuushuu, Zerochan, Anime-Pictures
for (const [routePath, serviceKey] of [
  ["/api/search-gelbooru", "gelbooru"],
  ["/api/search-sankaku", "sankaku"],
  ["/api/search-eshuushuu", "e-shuushuu"],
  ["/api/search-zerochan", "zerochan"],
  ["/api/search-animepictures", "anime-pictures"]
] as const) {
  app.post(routePath, async (req, res) => {
    try {
      const { tempUrl, searchImageDataUrl } = req.body;
      if (!tempUrl && !searchImageDataUrl) {
        return res.status(400).json({ error: "Missing tempUrl param" });
      }
      const payload = await fetchIqdbShared(tempUrl || "", searchImageDataUrl);
      if (!payload.success) {
        return res.json(payload);
      }
      res.json({
        success: true,
        results: payload.results.filter(item => item.service === serviceKey)
      });
    } catch (error: any) {
      res.json({ success: false, results: [], error: error.message });
    }
  });
}

// Proxy route for Danbooru automatic search matching (with IQDB fallback when Danbooru is Cloudflare-blocked)
app.post("/api/search-danbooru", async (req, res) => {
  try {
    const { tempUrl, searchImageDataUrl } = req.body;
    if (!tempUrl && !searchImageDataUrl) {
      return res.status(400).json({ error: "Missing tempUrl param" });
    }

    let directBlockedOrFailed = false;
    if (tempUrl && !isLocalhostUrl(tempUrl)) {
      try {
        const targetUrl = `https://danbooru.donmai.us/iqdb_queries?url=${encodeURIComponent(tempUrl)}`;
        const result = await fetch(targetUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
          },
          signal: AbortSignal.timeout(15000)
        });

        const html = await result.text();
        if (result.status === 403 || html.includes("Just a moment...") || html.includes("Cloudflare") || html.includes("cloudflare")) {
          directBlockedOrFailed = true;
        } else if (result.status === 429 || html.includes("rate limit")) {
          directBlockedOrFailed = true;
        } else if (!result.ok) {
          directBlockedOrFailed = true;
        } else {
          const formattedResults: any[] = [];
          const blockRegex = /<article.*?class="(?=[^>]*\bpost-preview\b)[^>]+">([\s\S]*?)<\/article>/gs;
          let match;
          while ((match = blockRegex.exec(html)) !== null) {
            const articleHtml = match[1];
            const linkMatch = articleHtml.match(/<a class="(?=[^>]*\bpost-preview-link\b)[^>]+" href="([^"]+)"/);
            const imgMatch = articleHtml.match(/<img.*?src="([^"]+)"/);

            let width = 0, height = 0, similarity = 85;
            const resMatch = articleHtml.match(/(\d+)x(\d+)/);
            if (resMatch) {
              width = parseInt(resMatch[1], 10);
              height = parseInt(resMatch[2], 10);
            }
            const simMatch = articleHtml.match(/([\d.]+)%\s*similar/i);
            if (simMatch) {
              similarity = parseFloat(simMatch[1]);
            }

            if (linkMatch && imgMatch) {
              let href = linkMatch[1];
              let src = imgMatch[1];
              if (href.startsWith("/")) href = "https://danbooru.donmai.us" + href;
              formattedResults.push({
                candidateUrl: href,
                sourcePageUrl: href,
                thumbnailUrl: src,
                title: "Danbooru Artwork",
                similarity,
                width,
                height,
                trustedMatch: similarity >= 70,
                resolutionText: width && height ? `${width}x${height}` : ""
              });
            }
          }
          return res.json({ success: true, results: formattedResults });
        }
      } catch {
        directBlockedOrFailed = true;
      }
    } else {
      directBlockedOrFailed = true;
    }

    if (directBlockedOrFailed) {
      const iqdbPayload = await fetchIqdbShared(tempUrl || "", searchImageDataUrl);
      if (iqdbPayload.success) {
        return res.json({
          success: true,
          results: iqdbPayload.results.filter(item => item.service === "danbooru")
        });
      }
      return res.json({ success: false, error: iqdbPayload.error || "cloudflare_block", results: [] });
    }

    res.json({ success: false, error: "cloudflare_block", results: [] });
  } catch (error: any) {
    res.json({ success: false, results: [], error: error.message });
  }
});


app.post("/api/search-ascii2d", async (req, res) => {
  try {
    const { tempUrl } = req.body;
    if (!tempUrl) {
      return res.status(400).json({ error: "Missing tempUrl param" });
    }
    const targetUrl = `https://ascii2d.net/search/url/${encodeURIComponent(tempUrl)}`;
    const result = await fetch(targetUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
      },
      signal: AbortSignal.timeout(20000)
    });

    const html = await result.text();
    if (result.status === 403 || html.includes("Just a moment...") || html.includes("Cloudflare")) {
       return res.json({ success: false, error: "cloudflare_block" });
    }
    if (result.status === 429 || html.includes("rate limit") || html.includes("3 searches every 30 seconds")) {
       return res.json({ success: false, error: "rate_limit" });
    }
    if (!result.ok) {
      throw new Error(`Ascii2d returned status code ${result.status}`);
    }

    const formattedResults: any[] = [];
    const blocks = html.split(/<div[^>]*class=["'][^"']*\bitem-box\b[^"']*["'][^>]*>/i).slice(1);
    for (const blockContent of blocks) {
      const imgM = blockContent.match(/<img[^>]+src="([^"]+)"/);
      // Prefer external artwork URL (Pixiv, Twitter/X, Booru, etc.) over internal ascii2d links
      const allLinks = [...blockContent.matchAll(/<a[^>]+href="(https?:\/\/[^"]+)"/g)].map(m => m[1]);
      const externalLink = allLinks.find(u => !u.includes("ascii2d.net"));
      const fallbackLink = blockContent.match(/<a[^>]+href="([^"]+)"/)?.[1] || "";
      const rawHref = externalLink || fallbackLink;

      let width = 0, height = 0, sizeText = "";
      const resMatch = blockContent.match(/\b(\d+)\s*[x×]\s*(\d+)\b(?:[\s\S]{0,40}?((?:JPEG|JPG|PNG|GIF|WEBP|BMP)?\s*[\d,.]+\s*(?:Bytes?|Ki?B|Mi?B|Gi?B)))?/i);
      if (resMatch) {
         width = parseInt(resMatch[1], 10);
         height = parseInt(resMatch[2], 10);
         sizeText = resMatch[3] ? resMatch[3].replace(/\s+/g, " ").trim() : "";
      }
      const fileSizeBytes = parseFileSizeToBytes(sizeText) ?? parseFileSizeToBytes(blockContent);

      if (imgM && rawHref) {
        let src = imgM[1];
        let href = rawHref;
        if (src.startsWith("/")) src = "https://ascii2d.net" + src;
        if (href.startsWith("/")) href = "https://ascii2d.net" + href;
        formattedResults.push({
          candidateUrl: href,
          sourcePageUrl: href,
          thumbnailUrl: src,
          title: href.includes("pixiv") ? "Pixiv Artwork Match" : "Ascii2d Index Match",
          similarity: 80,
          width,
          height,
          fileSizeBytes,
          resolutionText: sizeText ? `${width}x${height} ${sizeText}` : (width ? `${width}x${height}` : "")
        });
      }
    }

    res.json({ success: true, results: formattedResults });
  } catch (error: any) {
    res.json({ success: false, results: [], error: error.message });
  }
});

// Server metadata/healthcheck
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    hasGeminiKey: !!aiKey && aiKey !== "MY_GEMINI_API_KEY",
    tempImagesCount: tempStore.size,
  });
});

app.get("/api/config", (req, res) => {
  res.json({
    serverHasImgBBKey: !!process.env.IMGBB_API_KEY,
    allowUserImgBBKey: process.env.ALLOW_USER_IMGBB_KEY === "true",
    isProduction: process.env.NODE_ENV === "production"
  });
});

// Upload endpoint for generating temporary externally readable URLs
app.post("/api/upload", async (req, res) => {
  try {
    const { base64, filename, mimeType, expireMinutes } = req.body;
    if (!base64 || !filename) {
      return res.status(400).json({ error: "Missing base64 data or filename" });
    }

    const allowUserImgBBKey = process.env.ALLOW_USER_IMGBB_KEY === "true";
    const serverImgBBKey = process.env.IMGBB_API_KEY;
    const userImgBBKey =
      typeof req.body.imgbbApiKey === "string"
        ? req.body.imgbbApiKey.trim()
        : "";

    const imgbbKey =
      allowUserImgBBKey && userImgBBKey
        ? userImgBBKey
        : serverImgBBKey;

    if (!imgbbKey) {
      if (process.env.NODE_ENV === "production" || allowUserImgBBKey) {
        return res.status(401).json({
          success: false,
          code: "IMGBB_KEY_REQUIRED",
          error: "ImgBB API key is required. Please provide your own ImgBB API key."
        });
      }
    }

    if (imgbbKey) {
      // Production-safe third-party ImgBB integration
      const cleanedBase64 = base64.split(",")[1] || base64;
      
      const params = new URLSearchParams();
      params.append("key", imgbbKey);
      params.append("image", cleanedBase64);
      params.append("name", filename);
      if (expireMinutes) {
        // ImgBB expiration is in seconds (min 60)
        params.append("expiration", (expireMinutes * 60).toString());
      }

      const imgbbRes = await fetch("https://api.imgbb.com/1/upload", {
        method: "POST",
        body: params,
      });

      if (!imgbbRes.ok) {
        let errText = "";
        try {
           errText = await imgbbRes.text();
        } catch(e) {}
        throw new Error("ImgBB upload API error");
      }

      const imgbbData = await imgbbRes.json();
      const durationMs = (expireMinutes || 15) * 60 * 1000;

      return res.json({
        success: true,
        provider: imgbbKey === userImgBBKey ? "user_imgbb" : "server_imgbb",
        id: imgbbData.data.id || crypto.randomUUID(),
        tempUrl: imgbbData.data.url, // Directly the absolutely public i.ibb.co URL
        expireAt: Date.now() + durationMs,
        filename,
      });
    }

    if (process.env.NODE_ENV === "production") {
      return res.status(401).json({
        success: false,
        code: "IMGBB_KEY_REQUIRED",
        error: "ImgBB API key is required. Please provide your own ImgBB API key."
      });
    }

    const id = crypto.randomUUID();
    const durationMs = (expireMinutes || 15) * 60 * 1000;
    const expireAt = Date.now() + durationMs;

    tempStore.set(id, {
      id,
      filename,
      base64,
      mimeType: mimeType || "image/png",
      expireAt,
    });

    // Solve self-referencing server host
    let host = process.env.APP_URL;
    if (!host) {
      const forwardedProto = req.headers["x-forwarded-proto"] || req.protocol;
      const hostHeader = req.headers["x-forwarded-host"] || req.get("host");
      host = `${forwardedProto}://${hostHeader}`;
    }

    // Clean trailing slashes
    if (host.endsWith("/")) {
      host = host.slice(0, -1);
    }

    const tempUrl = `${host}/api/temp-images/${id}`;

    res.json({
      success: true,
      provider: "local-temp-store",
      id,
      tempUrl,
      expireAt,
      filename,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Retrieve raw image for external systems (Reverse Image Search bots)
app.get("/api/temp-images/:id", (req, res) => {
  const { id } = req.params;
  const img = tempStore.get(id);

  if (!img) {
    return res.status(404).send("Error: Image not found (expired or invalid token)");
  }

  if (img.expireAt < Date.now()) {
    tempStore.delete(id);
    return res.status(410).send("Error: This temporary URL has expired (10-120 minutes window exceeded)");
  }

  try {
    const base64Data = img.base64.split(",")[1] || img.base64;
    const buffer = Buffer.from(base64Data, "base64");

    res.writeHead(200, {
      "Content-Type": img.mimeType,
      "Content-Length": buffer.length,
      "Cache-Control": "public, max-age=900", // 15 mins cache
      "Access-Control-Allow-Origin": "*",
    });
    res.end(buffer);
  } catch (error: any) {
    res.status(500).send("Error rendering image: " + error.message);
  }
});

// Endpoints removed



// ---------------------- VITE SETUP ----------------------

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server launched and ready! Port: ${PORT}`);
  });
}

startServer();
