// services/instagram-extractor/src/server.mjs
/**
 * Production HTTP Microservice Server for AutoShorts Instagram Reel Extraction
 * Exposes POST /extract and POST /resolve with token authentication, SSRF protection,
 * and stream validation.
 */

import http from 'node:http';
import { extractReelMedia, findBrowserExecutable, closeBrowser } from './engine.mjs';

const PORT = parseInt(process.env.PORT || '8080', 10);
const API_TOKEN = (process.env.MEDIA_RESOLVER_TOKEN || process.env.EXTRACTOR_API_TOKEN || '').trim();

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY'
  });
  res.end(JSON.stringify(data));
}

function isSsrfSafe(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    // Only allow instagram.com or instagr.am
    if (!host.endsWith('instagram.com') && host !== 'instagr.am') {
      return false;
    }
    // Block loopbacks & local IP formats
    if (/^(127\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.|169\.254\.|0\.0\.0\.0|localhost)/.test(host)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function probeVideoStream(mediaUrl) {
  try {
    const res = await fetch(mediaUrl, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Range: 'bytes=0-1023',
        Referer: 'https://www.instagram.com/'
      },
      signal: AbortSignal.timeout(8000)
    });

    const status = res.status;
    const contentType = res.headers.get('content-type') || '';
    const contentRange = res.headers.get('content-range') || '';
    const contentLength = res.headers.get('content-length') || '';

    let totalBytes = null;
    if (contentRange) {
      const m = contentRange.match(/\/(\d+)$/);
      if (m) totalBytes = parseInt(m[1], 10);
    } else if (contentLength && status === 200) {
      totalBytes = parseInt(contentLength, 10);
    }

    const chunk = Buffer.from(await res.arrayBuffer());
    let isMp4 = false;
    let boxType = null;
    if (chunk.length >= 12) {
      boxType = chunk.toString('ascii', 4, 8);
      isMp4 = boxType === 'ftyp';
    }

    return {
      status,
      contentType,
      totalBytes,
      isMp4ContainerVerified: isMp4,
      boxType
    };
  } catch (e) {
    return { error: e.message, isMp4ContainerVerified: false };
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // 1. Health check
  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(res, 200, {
      status: 'healthy',
      service: 'autoshorts-instagram-extractor',
      uptimeSeconds: Math.round(process.uptime()),
      chromiumAvailable: Boolean(await findBrowserExecutable()),
      nodeVersion: process.version
    });
  }

  // 2. Extraction Endpoints (POST /extract or POST /resolve)
  if (req.method === 'POST' && (url.pathname === '/extract' || url.pathname === '/resolve')) {
    // Auth check
    if (API_TOKEN) {
      const authHeader = req.headers['authorization'] || '';
      const token = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (token !== API_TOKEN) {
        return sendJson(res, 401, {
          success: false,
          status: 'UNAUTHORIZED',
          error: 'Missing or invalid Bearer authentication token.'
        });
      }
    }

    // Read body
    let bodyText = '';
    req.on('data', (chunk) => {
      bodyText += chunk;
      if (bodyText.length > 64 * 1024) {
        req.destroy(new Error('PAYLOAD_TOO_LARGE'));
      }
    });

    req.on('end', async () => {
      let body;
      try {
        body = JSON.parse(bodyText);
      } catch {
        return sendJson(res, 400, {
          success: false,
          status: 'INVALID_REQUEST',
          error: 'Request body must be valid JSON.'
        });
      }

      const inputUrl = (body.reelUrl || body.url || (body.shortcode ? `https://www.instagram.com/reel/${body.shortcode}/` : '')).trim();
      if (!inputUrl) {
        return sendJson(res, 400, {
          success: false,
          status: 'MISSING_URL',
          error: 'Field "reelUrl" or "shortcode" is required.'
        });
      }

      if (!isSsrfSafe(inputUrl)) {
        return sendJson(res, 400, {
          success: false,
          status: 'SECURITY_REJECTION',
          error: 'SSRF Security rejection: target URL must be an official instagram.com Reel.'
        });
      }

      try {
        const extraction = await extractReelMedia(inputUrl);

        // Stream probe verification
        const probe = await probeVideoStream(extraction.mediaUrl);

        return sendJson(res, 200, {
          success: true,
          shortcode: extraction.shortcode,
          canonicalUrl: extraction.canonicalUrl,
          provider: extraction.provider,
          username: extraction.username,
          caption: extraction.caption,
          mediaUrl: extraction.mediaUrl,
          mimeType: extraction.mimeType,
          sizeBytes: probe.totalBytes || undefined,
          quality: extraction.quality,
          isDirectMetaCdn: extraction.isDirectMetaCdn,
          containerVerified: probe.isMp4ContainerVerified,
          mediaExpiresAt: extraction.mediaExpiresAt,
          thumbnailUrl: extraction.thumbnailUrl,
          status: 'MEDIA_AVAILABLE'
        });
      } catch (err) {
        const msg = err.message || '';
        const isNotFound = /PERMANENT_FAILURE|not found|removed|doesn't exist/i.test(msg);
        const statusCode = isNotFound ? 404 : 502;

        return sendJson(res, statusCode, {
          success: false,
          shortcode: body.shortcode || '',
          status: isNotFound ? 'NOT_FOUND' : 'EXTRACTION_FAILED',
          error: msg,
          provider: 'HEADLESS_INTERCEPTOR_SSS'
        });
      }
    });

    return;
  }

  // Not found
  return sendJson(res, 404, {
    error: 'Endpoint not found',
    supportedEndpoints: ['GET /health', 'POST /extract', 'POST /resolve']
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[AutoShorts Extractor] Listening on port ${PORT}...`);
});

process.on('SIGTERM', async () => {
  console.log('[AutoShorts Extractor] Shutting down...');
  server.close();
  await closeBrowser();
  process.exit(0);
});
