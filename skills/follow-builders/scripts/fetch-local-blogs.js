import { readFile } from "fs/promises";
import { join } from "path";
import { execFile } from "child_process";
import { promisify } from "util";

const SCRIPT_DIR = decodeURIComponent(new URL(".", import.meta.url).pathname);
const SOURCES_PATH = join(SCRIPT_DIR, "..", "config", "local-sources.json");
const LOOKBACK_HOURS = 72;
const MAX_CANDIDATES_PER_SOURCE = 12;
const MAX_ARTICLES_PER_SOURCE = 3;
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const execFileAsync = promisify(execFile);

function decodeHtml(value = "") {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function stripHtml(value = "") {
  return decodeHtml(
    value
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
      .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeUrl(href, indexUrl) {
  try {
    const url = new URL(decodeHtml(href), indexUrl);
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function discoverCandidates(html, source) {
  const candidates = [];
  const seen = new Set();
  const hrefRegex = /href=["']([^"']+)["']/gi;
  let match;

  if (source.includeIndex) {
    candidates.push(source.indexUrl);
    seen.add(source.indexUrl);
  }

  while ((match = hrefRegex.exec(html)) !== null) {
    const url = normalizeUrl(match[1], source.indexUrl);
    if (!url || seen.has(url) || url === source.indexUrl) continue;
    if (!source.articlePrefixes.some((prefix) => url.startsWith(prefix))) continue;
    if (/\/(tag|category|page|author)\//i.test(url)) continue;
    if (/\/feed\/?(?:\?|$)/i.test(url)) continue;
    if (/\/wp-content\/|\.(?:ico|png|jpe?g|gif|svg|css|js|xml|rss|md)(?:\?|$)/i.test(url)) continue;
    seen.add(url);
    candidates.push(url);
    if (candidates.length >= MAX_CANDIDATES_PER_SOURCE) break;
  }

  return candidates;
}

function discoverSitemapCandidates(xml, source) {
  const discovered = [];
  const urlBlockRegex = /<url>([\s\S]*?)<\/url>/gi;
  let match;

  while ((match = urlBlockRegex.exec(xml)) !== null) {
    const location = match[1].match(/<loc>([\s\S]*?)<\/loc>/i)?.[1];
    const lastModified = match[1].match(/<lastmod>([\s\S]*?)<\/lastmod>/i)?.[1] || null;
    const url = normalizeUrl(stripHtml(location || ""), source.indexUrl);
    if (!url) continue;
    if (!source.articlePrefixes.some((prefix) => url.startsWith(prefix))) continue;
    if (/\/(tag|category|page|author)\//i.test(url)) continue;
    discovered.push({ url, lastModified });
  }

  return discovered
    .sort((a, b) => {
      const aTime = a.lastModified ? new Date(a.lastModified).getTime() : 0;
      const bTime = b.lastModified ? new Date(b.lastModified).getTime() : 0;
      return bTime - aTime;
    })
    .slice(0, MAX_CANDIDATES_PER_SOURCE)
    .map((item) => item.url);
}

function parseJsonLd(html) {
  const entries = [];
  const regex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1]);
      entries.push(...(Array.isArray(parsed) ? parsed : [parsed]));
    } catch {
      // Ignore malformed structured data and use HTML metadata instead.
    }
  }
  return entries.flatMap((entry) => entry?.["@graph"] || entry || []);
}

function metaContent(html, key, attribute = "property") {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]*${attribute}=["']${escaped}["'][^>]*content=["']([^"']*)["'][^>]*>`, "i"),
    new RegExp(`<meta[^>]*content=["']([^"']*)["'][^>]*${attribute}=["']${escaped}["'][^>]*>`, "i"),
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) return decodeHtml(match[1]).trim();
  }
  return "";
}

function extractArticle(html, url, sourceName) {
  const structured = parseJsonLd(html).find((entry) => {
    const type = entry?.["@type"];
    return type === "Article" || type === "BlogPosting" || type === "NewsArticle";
  });
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const title =
    structured?.headline ||
    metaContent(html, "og:title") ||
    (h1 ? stripHtml(h1[1]) : "") ||
    "Untitled";
  const publishedAt =
    structured?.datePublished ||
    metaContent(html, "article:published_time") ||
    metaContent(html, "date", "name") ||
    null;
  const authorValue = structured?.author;
  const author =
    (Array.isArray(authorValue) ? authorValue[0]?.name : authorValue?.name) ||
    metaContent(html, "author", "name") ||
    "";
  const articleBody =
    html.match(/<article[^>]*>([\s\S]*?)<\/article>/i)?.[1] ||
    html.match(/<main[^>]*>([\s\S]*?)<\/main>/i)?.[1] ||
    html;
  const content = stripHtml(articleBody).slice(0, 50000);

  return {
    source: "blog",
    name: sourceName,
    title,
    url,
    publishedAt,
    author,
    description: metaContent(html, "description", "name"),
    content,
  };
}

function isRecent(publishedAt) {
  if (!publishedAt) return true;
  const timestamp = new Date(publishedAt).getTime();
  if (!Number.isFinite(timestamp)) return true;
  return timestamp >= Date.now() - LOOKBACK_HOURS * 60 * 60 * 1000;
}

async function fetchHtml(url) {
  const response = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  if (response.ok) return response.text();

  // Some legal-tech sites challenge Node's fetch but allow a normal browser-like curl request.
  try {
    const { stdout } = await execFileAsync("curl", ["-L", "-sS", "--fail", url], {
      maxBuffer: 20 * 1024 * 1024,
    });
    return stdout;
  } catch {
    throw new Error(`HTTP ${response.status}`);
  }
}

export async function fetchLocalBlogs() {
  const errors = [];
  const blogs = [];
  let config;

  try {
    config = JSON.parse(await readFile(SOURCES_PATH, "utf-8"));
  } catch (error) {
    return { blogs, errors: [`Local blogs: could not read sources: ${error.message}`] };
  }

  for (const source of config.blogs || []) {
    try {
      const discoveryUrl = source.sitemapUrl || source.indexUrl;
      const indexHtml = await fetchHtml(discoveryUrl);
      const candidates = source.sitemapUrl
        ? discoverSitemapCandidates(indexHtml, source)
        : discoverCandidates(indexHtml, source);
      let added = 0;

      for (const url of candidates) {
        try {
          const article = extractArticle(await fetchHtml(url), url, source.name);
          if (!article.content || !isRecent(article.publishedAt)) continue;
          blogs.push(article);
          added += 1;
          if (added >= MAX_ARTICLES_PER_SOURCE) break;
        } catch (error) {
          errors.push(`Local blog ${source.name}: ${url}: ${error.message}`);
        }
      }
    } catch (error) {
      errors.push(`Local blog ${source.name}: index: ${error.message}`);
    }
  }

  return { blogs, errors };
}

if (process.argv[1] === decodeURIComponent(new URL(import.meta.url).pathname)) {
  fetchLocalBlogs()
    .then((result) => console.log(JSON.stringify(result, null, 2)))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
