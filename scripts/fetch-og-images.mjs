import { readdir, readFile, writeFile, mkdir, copyFile, access } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { existsSync } from 'node:fs';

const NOTES_DIR = join(import.meta.dirname, '..', 'src', 'content', 'notes');
const CACHE_FILE = join(import.meta.dirname, '..', 'src', 'data', 'og-cache.json');
// Cloudflare Pages persists /opt/buildhome/.cache between builds
const CF_CACHE_FILE = '/opt/buildhome/.cache/genai-insight/og-cache.json';
const CONCURRENCY = 10;
const TIMEOUT = 8000;
const FORCE = process.argv.includes('--force');

const UA = 'Mozilla/5.0 (compatible; GenAIInsightBot/1.0; +https://genai-insight.pages.dev)';

async function loadCache() {
  // Try Cloudflare persistent cache first (most complete), then git baseline
  for (const path of [CF_CACHE_FILE, CACHE_FILE]) {
    try {
      const data = JSON.parse(await readFile(path, 'utf-8'));
      const count = Object.keys(data).length;
      if (count > 0) {
        console.log(`Loaded cache from ${path} (${count} entries)`);
        return data;
      }
    } catch {}
  }
  console.log('No existing cache found, starting fresh');
  return {};
}

async function saveCache(cache) {
  // Save to both locations: src/data for the build, CF cache for persistence
  await writeFile(CACHE_FILE, JSON.stringify(cache, null, 2));
  try {
    await mkdir(dirname(CF_CACHE_FILE), { recursive: true });
    await writeFile(CF_CACHE_FILE, JSON.stringify(cache, null, 2));
    console.log(`Cache saved to ${CF_CACHE_FILE} for next build`);
  } catch (e) {
    // Not on Cloudflare, skip
  }
}

function extractOgImage(html, url) {
  const match = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
  if (!match) return null;
  const img = match[1];
  // Threads profile pics are useless (tiny avatars, not post content)
  if (url.includes('threads.com') && (/\/t51\.82787-19\//.test(img) || /\/t51\.2885-19\//.test(img))) {
    return null;
  }
  // WeChat images are hotlink-protected, won't render on external sites
  if (img.includes('mmbiz.qpic.cn')) {
    return null;
  }
  return img;
}

async function fetchOgImage(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': UA },
      redirect: 'follow',
    });
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('text/html')) return null;
    const text = await res.text();
    return extractOgImage(text, url);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function getUrlsFromNotes() {
  const files = (await readdir(NOTES_DIR)).filter(f => f.endsWith('.md'));
  const urls = [];
  for (const file of files) {
    const content = await readFile(join(NOTES_DIR, file), 'utf-8');
    const match = content.match(/^url:\s*"?([^"\n]+)"?/m);
    if (match) urls.push(match[1].trim());
  }
  return [...new Set(urls)];
}

async function processInBatches(urls, cache) {
  let fetched = 0, success = 0;
  const queue = [...urls];

  async function worker() {
    while (queue.length > 0) {
      const url = queue.shift();
      fetched++;
      const img = await fetchOgImage(url);
      if (img) {
        cache[url] = img;
        success++;
      } else {
        cache[url] = null;
      }
      if (fetched % 10 === 0) {
        process.stdout.write(`  ${fetched}/${urls.length} fetched (${success} with images)\r`);
      }
    }
  }

  const workers = Array.from({ length: CONCURRENCY }, () => worker());
  await Promise.all(workers);
  console.log(`  ${fetched}/${urls.length} fetched (${success} with images)`);
}

async function main() {
  await mkdir(join(import.meta.dirname, '..', 'src', 'data'), { recursive: true });
  const cache = await loadCache();
  const allUrls = await getUrlsFromNotes();

  const toFetch = FORCE
    ? allUrls
    : allUrls.filter(url => !(url in cache));

  console.log(`OG images: ${allUrls.length} URLs total, ${toFetch.length} to fetch (${allUrls.length - toFetch.length} cached)`);

  if (toFetch.length > 0) {
    await processInBatches(toFetch, cache);
    await saveCache(cache);
  }

  const withImages = Object.values(cache).filter(v => v !== null).length;
  console.log(`OG cache: ${withImages}/${Object.keys(cache).length} URLs have images`);
}

main();
