/**
 * scripts/probe-canary-reel.mjs
 *
 * Diagnostic probe for real Instagram test inputs:
 * 1. Profile: https://www.instagram.com/zackdfilms/
 * 2. Reel: https://www.instagram.com/reel/Df7Psj8haz2/
 *
 * Single bounded anonymous probe with 8s AbortSignal timeout.
 * Zero auth bypass, zero credential fabrication.
 */

async function probeUrl(url, label) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);
  const startTime = Date.now();

  console.log(`\n========================================`);
  console.log(`PROBING [${label}]: ${url}`);
  console.log(`========================================`);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
      },
      redirect: 'manual', // do not follow redirects blindly to observe HTTP 301/302/login redirects
    });

    clearTimeout(timeoutId);
    const durationMs = Date.now() - startTime;
    const status = res.status;
    const location = res.headers.get('location');
    console.log(`HTTP Status: ${status} (took ${durationMs}ms)`);
    if (location) {
      console.log(`Redirect Location: ${location}`);
    }

    let text = '';
    if (status >= 200 && status < 400) {
      text = await res.text();
      console.log(`Response length: ${text.length} bytes`);
    }

    // Inspect meta tags & title
    const titleMatch = text.match(/<title>([^<]+)<\/title>/i);
    const ogTitleMatch = text.match(/<meta property=["']og:title["'] content=["']([^"']+)["']/i);
    const ogDescMatch = text.match(/<meta property=["']og:description["'] content=["']([^"']+)["']/i);
    const ogVideoMatch = text.match(/<meta property=["']og:video["'] content=["']([^"']+)["']/i);
    const ogUrlMatch = text.match(/<meta property=["']og:url["'] content=["']([^"']+)["']/i);

    console.log(`Title: ${titleMatch ? titleMatch[1] : '(none)'}`);
    console.log(`og:title: ${ogTitleMatch ? ogTitleMatch[1] : '(none)'}`);
    console.log(`og:description: ${ogDescMatch ? ogDescMatch[1] : '(none)'}`);
    console.log(`og:url: ${ogUrlMatch ? ogUrlMatch[1] : '(none)'}`);
    console.log(`og:video: ${ogVideoMatch ? 'Found video stream URL' : '(none)'}`);

    // Check for login gating indicators
    const isLoginRedirect = location && location.includes('/accounts/login');
    const hasLoginWall = text.includes('/accounts/login') || text.includes('login_required') || text.includes('Login • Instagram');
    const isShellOnly = text.includes('id="mount_0_0') && !ogVideoMatch && text.length < 150000;

    console.log(`Classification:`);
    console.log(`  - Login Redirect: ${isLoginRedirect}`);
    console.log(`  - Login Wall text: ${hasLoginWall}`);
    console.log(`  - React Client Shell: ${isShellOnly}`);

    return {
      status,
      location,
      durationMs,
      title: titleMatch ? titleMatch[1] : null,
      ogTitle: ogTitleMatch ? ogTitleMatch[1] : null,
      ogDesc: ogDescMatch ? ogDescMatch[1] : null,
      hasVideo: Boolean(ogVideoMatch),
      isLoginRedirect,
      hasLoginWall,
      textPreview: text.slice(0, 300),
    };
  } catch (err) {
    clearTimeout(timeoutId);
    console.error(`Probe error:`, err.message);
    return { error: err.message };
  }
}

async function run() {
  const profileUrl = 'https://www.instagram.com/zackdfilms/';
  const reelUrl = 'https://www.instagram.com/reel/Df7Psj8haz2/';

  const profileResult = await probeUrl(profileUrl, 'Instagram Profile');
  const reelResult = await probeUrl(reelUrl, 'Instagram Canary Reel');

  console.log(`\n========================================`);
  console.log(`AUTHOR RELATIONSHIP ANALYSIS`);
  console.log(`========================================`);
  console.log(`Target Profile: @zackdfilms`);
  console.log(`Canary Reel Shortcode: Df7Psj8haz2`);
  const authorMatches = 
    (reelResult.ogUrl && reelResult.ogUrl.includes('zackdfilms')) ||
    (reelResult.ogTitle && reelResult.ogTitle.toLowerCase().includes('zack d. films')) ||
    (reelResult.ogDesc && reelResult.ogDesc.toLowerCase().includes('zackdfilms'));

  if (authorMatches) {
    console.log(`Confirmed: Canary Reel Df7Psj8haz2 canonical URL and metadata verify authorship by @zackdfilms.`);
  } else {
    console.log(`Notice: Title/og:title did not expose author name directly or page was gated.`);
  }
}

run();
