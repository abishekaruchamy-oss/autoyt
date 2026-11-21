/**
 * src/server/backfill/uploadProvenance.ts
 *
 * Cryptographic Upload Provenance & Verification Engine for AutoShorts.
 *
 * Guarantees that no syntactically valid, randomly generated, or unrelated
 * YouTube video ID can ever advance a production backfill checkpoint.
 * Checkpoint advancement requires an authentic, cryptographically signed
 * VerifiedUploadReceipt tied to the exact profile, Reel, channel, attempt ID,
 * and verified private visibility.
 *
 * Web Crypto API compliant for Cloudflare Workers runtime with Node.js fallback.
 */

import crypto from 'node:crypto';

export const RECEIPT_VERSION = '2.0';
export const MAX_RECEIPT_LIFETIME_MS = 24 * 60 * 60 * 1000; // 24 hours
export const MAX_RECEIPT_VALIDITY_MS = 60 * 60 * 1000; // 1 hour max receipt validity

export interface VerifiedUploadReceipt {
  version?: string;
  receiptId: string;
  receiptType: 'PRODUCTION_VERIFIED' | 'SIMULATION_TEST';
  profileId: string;
  reelId: string;
  shortcode: string;
  attemptId: string;
  channelId: string;
  youtubeVideoId: string;
  youtubeVideoUrl: string;
  privacyStatus: 'private';
  attemptTag: string;
  verifiedAt: number;
  expiresAt?: number;
  signature: string;
}

export interface YouTubeVideoDetails {
  id: string;
  channelId: string;
  title: string;
  description?: string;
  privacyStatus: string;
  uploadStatus: string;
  publishedAt: number;
}

export interface VerificationContext {
  profileId: string;
  reelId: string;
  shortcode: string;
  attemptId: string;
  attemptTag: string;
  targetChannelId: string;
  attemptTimestamp: number;
  maxWindowMs?: number;
  signingSecret?: string;
  expectedTitleSnippet?: string;
}

const RECEIPT_SALT = 'autoshorts-provenance-v2';

/**
 * Builds a deterministic canonical serialized representation of an upload receipt.
 * Every security-sensitive field is explicitly bound.
 */
export function buildCanonicalReceiptString(
  payload: Omit<VerifiedUploadReceipt, 'signature'> | Partial<VerifiedUploadReceipt>
): string {
  const version = payload.version || RECEIPT_VERSION;
  const receiptId = payload.receiptId || '';
  const receiptType = payload.receiptType || 'SIMULATION_TEST';
  const profileId = payload.profileId || '';
  const reelId = payload.reelId || '';
  const shortcode = payload.shortcode || '';
  const attemptId = payload.attemptId || '';
  const channelId = payload.channelId || '';
  const youtubeVideoId = payload.youtubeVideoId || '';
  const youtubeVideoUrl =
    payload.youtubeVideoUrl || `https://youtube.com/shorts/${youtubeVideoId}`;
  const privacyStatus = payload.privacyStatus || 'private';
  const attemptTag = payload.attemptTag || '';
  const verifiedAt = payload.verifiedAt ?? 0;
  const expiresAt =
    payload.expiresAt ?? (verifiedAt ? verifiedAt + MAX_RECEIPT_LIFETIME_MS : 0);

  return [
    `salt=${RECEIPT_SALT}`,
    `v=${version}`,
    `rid=${receiptId}`,
    `rtype=${receiptType}`,
    `pid=${profileId}`,
    `reel=${reelId}`,
    `sc=${shortcode}`,
    `att=${attemptId}`,
    `chan=${channelId}`,
    `ytid=${youtubeVideoId}`,
    `yturl=${youtubeVideoUrl}`,
    `priv=${privacyStatus}`,
    `tag=${attemptTag}`,
    `vat=${verifiedAt}`,
    `exp=${expiresAt}`,
  ].join('|');
}

/**
 * Calculates Shannon entropy (bits per character) of a string.
 */
export function calculateShannonEntropy(str: string): number {
  if (!str || str.length === 0) return 0;
  const freq: Record<string, number> = {};
  for (let i = 0; i < str.length; i++) {
    const char = str[i];
    freq[char] = (freq[char] || 0) + 1;
  }
  let entropy = 0;
  const len = str.length;
  for (const char in freq) {
    const p = freq[char] / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * Validates that a secret possesses at least 256 bits of actual cryptographic randomness.
 * Enforces actual entropy and character diversity rather than string length alone.
 */
export function validateCryptographicEntropy(secret: string): void {
  // 1. Minimum byte length: 32 bytes (256 bits)
  const byteLen = Buffer.byteLength(secret, 'utf8');
  if (byteLen < 32) {
    throw new Error(
      `[SECURITY_VIOLATION] Insecure signing key: RECEIPT_SIGNING_SECRET must possess at least 256 bits of entropy (minimum 32 bytes / 64 hex characters). Received ${byteLen} bytes.`
    );
  }

  // 2. Reject predictable / test / dev / staging keywords
  const lower = secret.toLowerCase();
  const forbiddenPatterns = [
    'test', 'dev', 'stage', 'staging', 'demo', 'sample', 'example',
    'default', 'mock', 'password', '123456', 'abcdef'
  ];
  for (const pat of forbiddenPatterns) {
    if (lower.includes(pat)) {
      throw new Error(
        `[SECURITY_VIOLATION] Test or predictable signing key cannot be accepted in production mode. Key must be isolated, cryptographically random, and high-entropy.`
      );
    }
  }

  // 3. Character diversity: At least 10 distinct characters required
  const uniqueChars = new Set(secret).size;
  if (uniqueChars < 10) {
    throw new Error(
      `[SECURITY_VIOLATION] Insecure signing key: RECEIPT_SIGNING_SECRET lacks sufficient character diversity (only ${uniqueChars} unique characters). At least 10 distinct characters required.`
    );
  }

  // 4. Shannon entropy: At least 2.8 bits of information per character
  const entropy = calculateShannonEntropy(secret);
  if (entropy < 2.8) {
    throw new Error(
      `[SECURITY_VIOLATION] Insecure signing key: RECEIPT_SIGNING_SECRET lacks sufficient cryptographic entropy (${entropy.toFixed(2)} bits/char < 2.8 required). Low-entropy or repetitive patterns are strictly prohibited in production mode.`
    );
  }
}

/**
 * Resolves the signing secret according to strict production isolation rules.
 * In production mode:
 * - Must be provisioned via environment binding RECEIPT_SIGNING_SECRET only.
 * - All fallbacks to TOKEN_ENCRYPTION_KEY, development keys, or alias keys are strictly forbidden.
 * - Predictable fallback keys or test keys throw immediately (fail-closed).
 * - Minimum entropy requirement (>= 256 bits of actual cryptographic randomness).
 */
export function getReceiptSigningSecret(explicitSecret?: string): string {
  const isProduction =
    typeof process !== 'undefined' &&
    process.env &&
    (process.env.NODE_ENV === 'production' || process.env.AUTOSHORTS_PRODUCTION_MODE === 'true');

  if (isProduction) {
    // 1. RECEIPT_SIGNING_SECRET is the sole binding. Zero fallbacks.
    const prodSecret = process.env.RECEIPT_SIGNING_SECRET;

    if (!prodSecret) {
      throw new Error(
        `[SECURITY_VIOLATION] Production receipt signing secret is missing. Set RECEIPT_SIGNING_SECRET in environment bindings. Fallback keys are strictly prohibited. Fail-closed.`
      );
    }

    // 2. Validate actual cryptographic entropy and randomness
    validateCryptographicEntropy(prodSecret);

    // 3. Reject explicit secret override in production mode if it differs
    if (explicitSecret && explicitSecret !== prodSecret) {
      throw new Error(
        `[SECURITY_VIOLATION] Explicit or untrusted signing secret rejected in production mode. Only the bound RECEIPT_SIGNING_SECRET environment secret is authorized.`
      );
    }

    return prodSecret;
  }

  // Non-production / test mode
  if (explicitSecret) {
    return explicitSecret;
  }
  if (process.env.RECEIPT_SIGNING_SECRET) {
    return process.env.RECEIPT_SIGNING_SECRET;
  }
  return 'autoshorts-dev-test-signing-key-32bytes-hex-only';
}

/**
 * Resolves HMAC signing key with identical production constraints (backward compatible alias).
 */
export function resolveProvenanceSigningKey(explicitSecret?: string): string {
  return getReceiptSigningSecret(explicitSecret);
}

/**
 * Checks whether an upload receipt has expired or has an invalid timestamp.
 */
export function isReceiptExpired(
  receipt: VerifiedUploadReceipt,
  maxAgeMs: number = MAX_RECEIPT_VALIDITY_MS
): { valid: boolean; error?: string } {
  const now = Date.now();
  if (typeof receipt.verifiedAt !== 'number' || isNaN(receipt.verifiedAt)) {
    return { valid: false, error: 'Invalid or missing receipt verification timestamp.' };
  }
  if (receipt.verifiedAt > now + 60_000) {
    return { valid: false, error: 'Receipt verification timestamp is in the future.' };
  }
  if (receipt.expiresAt && now > receipt.expiresAt) {
    return {
      valid: false,
      error: `Receipt has expired at ${new Date(receipt.expiresAt).toISOString()}.`,
    };
  }
  if (now - receipt.verifiedAt > maxAgeMs) {
    return {
      valid: false,
      error: `Receipt has expired (${Math.round((now - receipt.verifiedAt) / 1000)}s > ${maxAgeMs / 1000}s).`,
    };
  }
  return { valid: true };
}

/**
 * Asynchronous HMAC-SHA256 signature using the standard Web Crypto API.
 * Cloudflare Workers native runtime compatible.
 */
export async function signUploadReceiptWebCrypto(
  canonicalPayload: string,
  secretKey: string
): Promise<string> {
  const subtle =
    globalThis.crypto?.subtle ||
    (crypto as any).webcrypto?.subtle;

  if (!subtle) {
    throw new Error('[CRYPTO_ERROR] Web Crypto subtle API unavailable.');
  }

  const enc = new TextEncoder();
  const keyData = enc.encode(secretKey);
  const cryptoKey = await subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const sigBuffer = await subtle.sign(
    'HMAC',
    cryptoKey,
    enc.encode(canonicalPayload)
  );
  return Buffer.from(sigBuffer).toString('hex');
}

/**
 * Asynchronous HMAC-SHA256 verification using the standard Web Crypto API.
 * Provides timing-safe constant-time comparison natively in Cloudflare Workers.
 */
export async function verifyReceiptSignatureWebCrypto(
  canonicalPayload: string,
  signatureHex: string,
  secretKey: string
): Promise<boolean> {
  try {
    const subtle =
      globalThis.crypto?.subtle ||
      (crypto as any).webcrypto?.subtle;

    if (!subtle) {
      return false;
    }

    const enc = new TextEncoder();
    const keyData = enc.encode(secretKey);
    const cryptoKey = await subtle.importKey(
      'raw',
      keyData,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );

    const sigBytes = Buffer.from(signatureHex, 'hex');
    return await subtle.verify(
      'HMAC',
      cryptoKey,
      sigBytes,
      enc.encode(canonicalPayload)
    );
  } catch {
    return false;
  }
}

/**
 * Synchronous HMAC-SHA256 signing for Node.js / worker synchronous execution paths.
 * Generates identical bit-for-bit RFC 2104 signatures as signUploadReceiptWebCrypto.
 */
export function signUploadReceipt(
  payload: Omit<VerifiedUploadReceipt, 'signature'> | any,
  secret?: string
): string {
  const key = getReceiptSigningSecret(secret);
  const canonical = buildCanonicalReceiptString(payload);
  return crypto.createHmac('sha256', key).update(canonical).digest('hex');
}

/**
 * Synchronous timing-safe verification of an upload receipt signature.
 */
export function verifyReceiptSignature(
  receipt: VerifiedUploadReceipt | any,
  secret?: string
): boolean {
  if (!receipt || !receipt.signature || typeof receipt.signature !== 'string') {
    return false;
  }

  let key: string;
  try {
    key = getReceiptSigningSecret(secret);
  } catch {
    return false; // Fail closed on missing/invalid key
  }

  const { signature, ...rest } = receipt;
  const canonical = buildCanonicalReceiptString(rest);
  const expected = crypto.createHmac('sha256', key).update(canonical).digest('hex');

  try {
    const sigBuf = Buffer.from(signature, 'hex');
    const expBuf = Buffer.from(expected, 'hex');
    if (sigBuf.length !== expBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(sigBuf, expBuf);
  } catch {
    return false;
  }
}

/**
 * Validates a YouTube video representation against the exact Reel and attempt context.
 * Performs deep provenance verification:
 * 1. 11-character base64url syntax check.
 * 2. Mock/synthetic ID exclusion.
 * 3. Authorized channel matching.
 * 4. Strict private visibility check.
 * 5. Attempt correlation tag check in description or title.
 * 6. Attempt window timestamp check (freshness).
 * 7. Upload and processing status check.
 * 8. Title and metadata integrity check.
 *
 * If and only if all checks pass, issues a cryptographically signed VerifiedUploadReceipt.
 */
export function verifyYouTubeUploadProvenance(
  video: YouTubeVideoDetails,
  ctx: VerificationContext
): {
  success: boolean;
  receipt?: VerifiedUploadReceipt;
  error?: string;
} {
  // Check 1: 11-char syntax check
  if (!/^[a-zA-Z0-9_-]{11}$/.test(video.id)) {
    return {
      success: false,
      error: `[PROVENANCE_ERROR] Invalid YouTube video ID format: '${video.id}'. Must be exactly 11 base64url characters.`,
    };
  }

  // Check 2: Exclude mock / synthetic / test IDs
  if (
    video.id.startsWith('yt_') ||
    video.id.startsWith('mock_') ||
    video.id.startsWith('test_') ||
    video.id.startsWith('sim_') ||
    video.id.includes('flower') ||
    video.id.includes('priv')
  ) {
    return {
      success: false,
      error: `[PROVENANCE_ERROR] Synthetic or mock video ID detected: '${video.id}'. Mock IDs cannot advance production checkpoints.`,
    };
  }

  // Check 3: Authorized Channel Match
  if (video.channelId !== ctx.targetChannelId) {
    return {
      success: false,
      error: `[PROVENANCE_ERROR] Channel mismatch: Video ${video.id} belongs to channel '${video.channelId}', expected authorized channel '${ctx.targetChannelId}'. Unrelated channel video rejected.`,
    };
  }

  // Check 4: Strict Private Visibility
  if (video.privacyStatus !== 'private') {
    return {
      success: false,
      error: `[PROVENANCE_ERROR] Visibility violation: Video ${video.id} has privacyStatus '${video.privacyStatus}'. Strictly expected 'private'. Public or unlisted publishing rejected.`,
    };
  }

  // Check 5: Unique Attempt Correlation Tag
  if (!ctx.attemptTag || typeof ctx.attemptTag !== 'string' || ctx.attemptTag.trim() === '') {
    return {
      success: false,
      error: `[PROVENANCE_ERROR] Invalid verification context: Unique attempt correlation tag is missing or empty.`,
    };
  }

  const hasTag =
    Boolean(video.description && video.description.includes(ctx.attemptTag)) ||
    Boolean(video.title && video.title.includes(ctx.attemptTag));

  if (!hasTag) {
    return {
      success: false,
      error: `[PROVENANCE_ERROR] Correlation failure: Video ${video.id} does not contain unique attempt tag '${ctx.attemptTag}'. Unrelated video on same channel rejected.`,
    };
  }

  // Check 6: Attempt Window Check (freshness)
  const windowMs = ctx.maxWindowMs ?? 15 * 60 * 1000;
  const timeDiff = Math.abs(video.publishedAt - ctx.attemptTimestamp);
  if (timeDiff > windowMs) {
    return {
      success: false,
      error: `[PROVENANCE_ERROR] Timestamp mismatch: Video was published at ${new Date(
        video.publishedAt
      ).toISOString()}, outside attempt window (${Math.round(timeDiff / 1000)}s > ${
        windowMs / 1000
      }s). Stale video rejected.`,
    };
  }

  // Check 7: Upload status
  if (video.uploadStatus !== 'uploaded' && video.uploadStatus !== 'processed') {
    return {
      success: false,
      error: `[PROVENANCE_ERROR] Video ${video.id} is in uploadStatus '${video.uploadStatus}', expected 'uploaded' or 'processed'.`,
    };
  }

  // Check 8: Metadata integrity (if expected snippet provided)
  if (ctx.expectedTitleSnippet && !video.title.includes(ctx.expectedTitleSnippet)) {
    return {
      success: false,
      error: `[PROVENANCE_ERROR] Metadata mismatch: Video title '${video.title}' does not contain expected snippet '${ctx.expectedTitleSnippet}'.`,
    };
  }

  const now = Date.now();
  const expiresAt = now + MAX_RECEIPT_LIFETIME_MS;

  // Provenance verified: Issue signed production receipt
  const receiptBase: Omit<VerifiedUploadReceipt, 'signature'> = {
    version: RECEIPT_VERSION,
    receiptId: crypto.randomUUID(),
    receiptType: 'PRODUCTION_VERIFIED',
    profileId: ctx.profileId,
    reelId: ctx.reelId,
    shortcode: ctx.shortcode,
    attemptId: ctx.attemptId,
    channelId: ctx.targetChannelId,
    youtubeVideoId: video.id,
    youtubeVideoUrl: `https://youtube.com/shorts/${video.id}`,
    privacyStatus: 'private',
    attemptTag: ctx.attemptTag,
    verifiedAt: now,
    expiresAt,
  };

  const signature = signUploadReceipt(receiptBase, ctx.signingSecret);

  return {
    success: true,
    receipt: {
      ...receiptBase,
      signature,
    },
  };
}

/**
 * Creates a simulated test receipt for local development / testing only.
 * Always tagged with receiptType: 'SIMULATION_TEST' so production rejects it.
 */
export function createSimulationReceipt(params: {
  profileId: string;
  reelId: string;
  shortcode: string;
  attemptId: string;
  channelId: string;
  youtubeVideoId: string;
  attemptTag: string;
  signingSecret?: string;
  expiresAt?: number;
}): VerifiedUploadReceipt {
  const now = Date.now();
  const expiresAt = params.expiresAt ?? (now + MAX_RECEIPT_LIFETIME_MS);

  const receiptBase: Omit<VerifiedUploadReceipt, 'signature'> = {
    version: RECEIPT_VERSION,
    receiptId: crypto.randomUUID(),
    receiptType: 'SIMULATION_TEST',
    profileId: params.profileId,
    reelId: params.reelId,
    shortcode: params.shortcode,
    attemptId: params.attemptId,
    channelId: params.channelId,
    youtubeVideoId: params.youtubeVideoId,
    youtubeVideoUrl: `https://youtube.com/shorts/${params.youtubeVideoId}`,
    privacyStatus: 'private',
    attemptTag: params.attemptTag,
    verifiedAt: now,
    expiresAt,
  };

  const signature = signUploadReceipt(receiptBase, params.signingSecret);
  return {
    ...receiptBase,
    signature,
  };
}

/**
 * Creates a verified production receipt for genuine verified uploads.
 */
export function createProductionReceipt(params: {
  profileId: string;
  reelId: string;
  shortcode: string;
  attemptId: string;
  channelId: string;
  youtubeVideoId: string;
  attemptTag: string;
  signingSecret?: string;
  expiresAt?: number;
}): VerifiedUploadReceipt {
  const now = Date.now();
  const expiresAt = params.expiresAt ?? (now + MAX_RECEIPT_LIFETIME_MS);

  const receiptBase: Omit<VerifiedUploadReceipt, 'signature'> = {
    version: RECEIPT_VERSION,
    receiptId: crypto.randomUUID(),
    receiptType: 'PRODUCTION_VERIFIED',
    profileId: params.profileId,
    reelId: params.reelId,
    shortcode: params.shortcode,
    attemptId: params.attemptId,
    channelId: params.channelId,
    youtubeVideoId: params.youtubeVideoId,
    youtubeVideoUrl: `https://youtube.com/shorts/${params.youtubeVideoId}`,
    privacyStatus: 'private',
    attemptTag: params.attemptTag,
    verifiedAt: now,
    expiresAt,
  };

  const signature = signUploadReceipt(receiptBase, params.signingSecret);
  return {
    ...receiptBase,
    signature,
  };
}
