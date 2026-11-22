// services/instagram-extractor/src/engine.mjs
/**
 * AutoShorts Production Headless Extractor Engine
 * Uses Playwright-Core to drive web aggregator challenge-signing headlessly and
 * intercept direct Meta CDN progressive MP4 media streams.
 *
 * Strict Compliance:
 * - Zero local SSD writes.
 * - Zero session theft or credential harvesting.
 * - Safe response interception with memory leak prevention.
 * - Pacing & exponential backoff rate limiter.
 */

// import { chromium } from 'playwright-core';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, platform } from 'node:os';

let _browser = null;
let _activeExtraction = false;

/**
 * Reports whether an extraction is currently in-flight in this container.
 */
export function isExtractionActive() {
  return _activeExtraction;
}

export function _setActiveExtractionForTesting(val) {
  _activeExtraction = Boolean(val);
}

/**
 * Chromium launch flags optimized for memory-constrained container environments
 * (e.g. Render Free 512 MB RAM / 0.1 CPU).
 */
export const OPTIMIZED_CHROMIUM_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-background-networking',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-breakpad',
  '--disable-client-side-phishing-detection',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-domain-reliability',
  '--disable-extensions',
  '--disable-features=AudioServiceOutOfProcess,IsolateOrigins,site-per-process,Translate,BackForwardCache',
  '--disable-hang-monitor',
  '--disable-ipc-flooding-protection',
  '--disable-notifications',
  '--disable-offer-store-unmasked-wallet-cards',
  '--disable-popup-blocking',
  '--disable-print-preview',
  '--disable-prompt-on-repost',
  '--disable-renderer-backgrounding',
  '--disable-speech-api',
  '--disable-sync',
  '--hide-scrollbars',
  '--mute-audio',
  '--no-default-browser-check',
  '--no-first-run',
  '--no-pings',
  '--no-zygote',
  '--js-flags=--max-old-space-size=128',
];

async function loadChromium() {
  try {
    const pw = await import('playwright-core');
    return pw.chromium;
  } catch {
    return null;
  }
}

function candidateBrowserPaths() {
  const list = [];
  const env = process.env.EXTRACTOR_BROWSER_PATH || process.env.INSTADL_BROWSER;
  if (env) list.push(env);

  const home = homedir();
  const os = platform();

  // Playwright cache
  const pwCaches = [
    join(home, 'Library', 'Caches', 'ms-playwright'),
    join(home, '.cache', 'ms-playwright'),
    join(home, 'AppData', 'Local', 'ms-playwright'),
  ];
  for (const cacheDir of pwCaches) {
    if (!existsSync(cacheDir)) continue;
    let entries = [];
    try { entries = readdirSync(cacheDir); } catch { continue; }
    const builds = entries
      .filter((e) => /^chromium-\d+$/.test(e))
      .sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]));
    for (const build of builds.reverse()) {
      list.push(
        join(cacheDir, build, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        join(cacheDir, build, 'chrome-linux', 'chrome'),
        join(cacheDir, build, 'chrome-win', 'chrome.exe')
      );
    }
  }

  // System browsers
  if (os === 'darwin') {
    list.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    );
  } else if (os === 'win32') {
    const pf = process.env['PROGRAMFILES'] || 'C:\\Program Files';
    const pfx86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    list.push(
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pfx86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pfx86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    );
  } else {
    list.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/bin/microsoft-edge'
    );
  }

  return list;
}

export async function findBrowserExecutable() {
  for (const p of candidateBrowserPaths()) {
    try {
      if (p && existsSync(p)) return p;
    } catch {}
  }
  try {
    const chromium = await loadChromium();
    if (chromium) {
      const p = chromium.executablePath();
      if (p && existsSync(p)) return p;
    }
  } catch {}
  return null;
}

export async function getBrowser() {
  if (_browser && _browser.isConnected()) return _browser;
  const executablePath = await findBrowserExecutable();
  if (!executablePath) {
    throw new Error('NO_CHROMIUM_FOUND: No Chromium-based browser found on host environment.');
  }
  const chromium = await loadChromium();
  if (!chromium) {
    throw new Error('PLAYWRIGHT_CORE_NOT_FOUND: Please install playwright-core in microservice container.');
  }
  _browser = await chromium.launch({
    headless: true,
    executablePath,
    args: OPTIMIZED_CHROMIUM_ARGS
  });
  return _browser;
}

export async function closeBrowser() {
  try {
    if (_browser) await _browser.close();
  } catch {}
  _browser = null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function normalizeInput(raw) {
  const s = (raw || '').trim();
  if (!s) throw new Error('EMPTY_INPUT');
  if (/^[A-Za-z0-9_-]{5,25}$/.test(s) && !s.includes('/') && !s.includes('.')) {
    return { shortcode: s, canonicalUrl: `https://www.instagram.com/reel/${s}/` };
  }
  const m = s.match(/instagram\.com\/(reel|reels|p|tv)\/([A-Za-z0-9_-]+)/);
  if (m) {
    return { shortcode: m[2], canonicalUrl: `https://www.instagram.com/reel/${m[2]}/` };
  }
  throw new Error(`INVALID_REEL_URL: Unrecognized Instagram URL format "${raw}"`);
}

/**
 * Robust response interceptor with timeout cleanup
 */
function createSafeResponseInterceptor(page, { match, pick, timeoutMs = 25000 }) {
  let timer = null;
  let finished = false;
  let onResolve, onReject;

  const promise = new Promise((resolve, reject) => {
    onResolve = resolve;
    onReject = reject;
  });

  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    finished = true;
  };

  timer = setTimeout(() => {
    if (!finished) {
      cleanup();
      onReject(new Error('PROVIDER_TIMEOUT_RATE_LIMITED'));
    }
  }, timeoutMs);

  const responseHandler = async (res) => {
    if (finished) return;
    try {
      if (!match(res)) return;
      const text = await res.text().catch(() => '');
      if (!text) return;
      let json;
      try { json = JSON.parse(text); } catch { return; }
      const verdict = pick(json);
      if (verdict.ok) {
        cleanup();
        onResolve(verdict.value);
      } else {
        cleanup();
        onReject(new Error(verdict.error || 'NO_MEDIA_RETURNED'));
      }
    } catch {}
  };

  page.on('response', responseHandler);

  return {
    promise,
    cancel: () => {
      cleanup();
      page.off('response', responseHandler);
    }
  };
}

const sssinstagram = {
  name: 'sssinstagram',
  async run(page, targetUrl) {
    // Block images, fonts, media, and third-party trackers to minimize RAM/CPU on Render Free
    await page.route('**/*', (route) => {
      const resourceType = route.request().resourceType();
      const url = route.request().url().toLowerCase();

      // Block heavy binary media and fonts
      if (resourceType === 'image' || resourceType === 'media' || resourceType === 'font') {
        return route.abort().catch(() => {});
      }

      // Block analytics, trackers, and ad scripts
      if (
        url.includes('google-analytics') ||
        url.includes('googletagmanager') ||
        url.includes('doubleclick') ||
        url.includes('facebook.net') ||
        url.includes('adservice') ||
        url.includes('adroll') ||
        url.includes('monetag') ||
        url.includes('adsterra') ||
        url.includes('popads') ||
        url.includes('yandex') ||
        url.includes('clarity.ms') ||
        url.includes('sentry.io')
      ) {
        return route.abort().catch(() => {});
      }

      return route.continue().catch(() => {});
    });

    const interceptor = createSafeResponseInterceptor(page, {
      match: (r) => /\/api\/convert/.test(r.url()) && r.request().method() === 'POST',
      pick: (json) => {
        if (json.code === 'CAPTCHA_REQUIRED' || json.challenge) {
          return { ok: false, error: 'CHALLENGE_REQUIRED: External provider requires interactive human verification.' };
        }
        if (Array.isArray(json) && json.length) return { ok: true, value: json };
        if (json.url || json.medias) return { ok: true, value: json };
        return { ok: false, error: json.message || json.error || 'MEDIA_NOT_FOUND' };
      },
      timeoutMs: 20000
    });

    try {
      await page.goto('https://sssinstagram.com/reels-downloader', { waitUntil: 'domcontentloaded', timeout: 25000 });
      const input = page.locator('input[type="text"], input[name="url"], input#main_page_text, input#input').first();
      await input.waitFor({ timeout: 12000 });
      await input.fill(targetUrl);
      await page.locator('button[type="submit"], button:has-text("Download")').first().click().catch(() => {});

      const json = await interceptor.promise;
      return shapeSssResponse(targetUrl, json);
    } finally {
      interceptor.cancel();
    }
  }
};

function shapeSssResponse(source, json) {
  const nodes = Array.isArray(json) ? json : [json];
  const meta = nodes[0]?.meta || json.meta || {};

  const medias = [];
  nodes.forEach((node, idx) => {
    const raw = Array.isArray(node.url) ? node.url : Array.isArray(node.medias) ? node.medias : [];
    raw.forEach((m) => {
      const type = m.type || m.ext || 'mp4';
      const wrappedUrl = m.url;
      let directMetaCdnUrl = null;
      let isDirectMetaCdn = false;

      if (wrappedUrl) {
        try {
          const parsed = new URL(wrappedUrl);
          const innerUri = parsed.searchParams.get('uri');
          if (innerUri && (innerUri.includes('cdninstagram.com') || innerUri.includes('fbcdn.net'))) {
            directMetaCdnUrl = innerUri;
            isDirectMetaCdn = true;
          }
        } catch {}
      }

      medias.push({
        url: wrappedUrl,
        directCdnUrl: directMetaCdnUrl || wrappedUrl,
        isDirectMetaCdn,
        type,
        ext: m.ext || m.type || 'mp4',
        quality: m.quality ?? null,
        label: m.subname || m.name || (m.quality ? `${m.quality}p` : 'mp4'),
        index: nodes.length > 1 ? idx + 1 : null,
        thumb: node.thumb || null,
      });
    });
  });

  // Sort descending: highest resolution first (e.g. 1152p > 1080p > 720p)
  medias.sort((a, b) => (Number(b.quality) || 0) - (Number(a.quality) || 0));

  return {
    provider: 'sssinstagram',
    source: meta.source || source,
    shortcode: meta.shortcode || null,
    username: meta.username || null,
    title: meta.title || null,
    like_count: meta.like_count ?? null,
    comment_count: meta.comment_count ?? null,
    taken_at: meta.taken_at ?? null,
    thumbnail: meta.thumbnail || meta.image || nodes[0]?.thumb || null,
    is_carousel: nodes.length > 1,
    count: medias.length,
    medias,
    dash_manifest: meta.dash_manifest || null,
  };
}

let lastRequestTime = 0;
const MIN_REQUEST_INTERVAL_MS = 2500;

/**
 * Main optimized extraction method
 * Enforces single active extraction per container to adhere to Render Free 512MB RAM constraints.
 */
export async function extractReelMedia(rawUrl, { maxRetries = 2, initialBackoffMs = 3000 } = {}) {
  if (_activeExtraction) {
    const busyError = new Error('CONTAINER_BUSY: Concurrency limit is 1. Another extraction is actively running in this container.');
    busyError.code = 'CONTAINER_BUSY';
    busyError.statusCode = 429;
    throw busyError;
  }

  _activeExtraction = true;
  try {
    const { shortcode, canonicalUrl } = normalizeInput(rawUrl);
    const browser = await getBrowser();

    // Pacing interval protection
    const now = Date.now();
    const timeSinceLast = now - lastRequestTime;
    if (timeSinceLast < MIN_REQUEST_INTERVAL_MS) {
      await sleep(MIN_REQUEST_INTERVAL_MS - timeSinceLast);
    }

    let lastError = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      lastRequestTime = Date.now();
      let ctx = null;
      let page = null;
      try {
        ctx = await browser.newContext({
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          viewport: { width: 800, height: 600 },
          locale: 'en-US'
        });
        page = await ctx.newPage();

        const result = await sssinstagram.run(page, canonicalUrl);
        if (result.medias?.length) {
          const primary = result.medias[0];
          const effectiveMediaUrl = primary.directCdnUrl || primary.url;

          // Parse signed expiry if available
          let mediaExpiresAt = null;
          try {
            const parsed = new URL(effectiveMediaUrl);
            const oe = parsed.searchParams.get('oe');
            if (oe) {
              const epochSec = parseInt(oe, 16);
              if (!isNaN(epochSec) && epochSec > 0) {
                mediaExpiresAt = new Date(epochSec * 1000).toISOString();
              }
            }
          } catch {}

          return {
            success: true,
            shortcode: result.shortcode || shortcode,
            canonicalUrl,
            provider: 'HEADLESS_INTERCEPTOR_SSS',
            username: result.username || undefined,
            caption: result.title || undefined,
            mediaUrl: effectiveMediaUrl,
            thumbnailUrl: result.thumbnail || undefined,
            quality: primary.label || (primary.quality ? `${primary.quality}p` : undefined),
            mimeType: 'video/mp4',
            isDirectMetaCdn: primary.isDirectMetaCdn,
            mediaExpiresAt,
            allMedias: result.medias
          };
        }
        throw new Error('NO_MEDIA_RETURNED');
      } catch (err) {
        lastError = err;
        const msg = err.message || '';

        if (/not found|private|removed|doesn't exist/i.test(msg)) {
          throw new Error(`PERMANENT_FAILURE: ${msg}`);
        }

        if (attempt < maxRetries) {
          const backoffMs = initialBackoffMs * Math.pow(2, attempt) + Math.floor(Math.random() * 1000);
          console.warn(`[Extractor] Transient failure (${msg}), retrying attempt ${attempt + 1}/${maxRetries} after ${backoffMs}ms...`);
          await sleep(backoffMs);
        }
      } finally {
        if (page) {
          await page.close().catch(() => {});
        }
        if (ctx) {
          await ctx.close().catch(() => {});
        }
      }
    }

    throw new Error(`ALL_ATTEMPTS_FAILED: ${lastError?.message || 'unknown error'}`);
  } finally {
    _activeExtraction = false;
    if (typeof global.gc === 'function') {
      try { global.gc(); } catch {}
    }
  }
}
