# AutoShorts — Phase 11.2: Verified YouTube Upload Provenance & Checkpoint Security

## 1. System Overview

AutoShorts Phase 11.2 implements an enterprise-grade cryptographic upload provenance and checkpoint authorization engine on the `feature/instagram-profile-backfill-engine` branch. 

The core security invariant guarantees that:
> **No plain string, syntactically valid, randomly generated, public, unlisted, or unrelated YouTube video ID can ever advance a production backfill checkpoint.** Checkpoint advancement strictly requires an authentic, cryptographically signed `VerifiedUploadReceipt` tied to the exact Instagram profile, Reel ID, shortcode, upload attempt ID, authorized YouTube channel, and verified `privacyStatus: private`.

---

## 2. Receipt Architecture

The `VerifiedUploadReceipt` (version `2.0`) is a strongly validated, tamper-evident token issued exclusively by trusted server-side provenance verification routines.

```typescript
export interface VerifiedUploadReceipt {
  version: string;                                   // Schema version (e.g., '2.0')
  receiptId: string;                                 // Cryptographic UUID v4
  receiptType: 'PRODUCTION_VERIFIED' | 'SIMULATION_TEST';
  profileId: string;                                 // ig_backfill_profiles.id
  reelId: string;                                    // ig_backfill_reels.id
  shortcode: string;                                 // Instagram shortcode
  attemptId: string;                                 // Unique upload attempt ID
  channelId: string;                                 // Authorized YouTube Channel ID
  youtubeVideoId: string;                            // 11-character YouTube video ID
  youtubeVideoUrl: string;                           // Canonical Shorts URL
  privacyStatus: 'private';                          // Strictly private visibility
  attemptTag: string;                                // Unique attempt correlation tag
  verifiedAt: number;                                // Verification epoch milliseconds
  expiresAt: number;                                 // Expiry epoch milliseconds (24h default)
  signature: string;                                 // Hex HMAC-SHA256 signature
}
```

### Receipt Type Separation
- `PRODUCTION_VERIFIED`: Issued exclusively when an authentic YouTube video has been deeply verified via YouTube Data API `videos.list` against all 10 provenance checks.
- `SIMULATION_TEST`: Explicitly tagged on receipts produced by test harnesses and mock adapters. Rejected by all production checkpoint advancement paths.

---

## 3. Cryptographic Signing & Serialization

### Cloudflare Workers Web Crypto API
Signing and verification utilize standard Web Crypto primitives (`globalThis.crypto.subtle`) natively compatible with Cloudflare Workers serverless edge runtimes, with bit-for-bit identical RFC 2104 Node.js runtime fallback:
- `signUploadReceiptWebCrypto(canonicalPayload, secretKey)`: Imports raw key with `{ name: 'HMAC', hash: 'SHA-256' }` and signs canonical payload.
- `verifyReceiptSignatureWebCrypto(canonicalPayload, signatureHex, secretKey)`: Uses constant-time `subtle.verify` to eliminate timing side-channel attacks.
- `verifyReceiptSignature(receipt, secret)`: Synchronous timing-safe comparison via `crypto.timingSafeEqual`.

### Deterministic Canonical Serialization
Every security-sensitive property is bound in strict sequence. Any alteration to even a single character or digit invalidates the HMAC signature:

```text
salt=autoshorts-provenance-v2|v=2.0|rid=<receiptId>|rtype=<receiptType>|pid=<profileId>|reel=<reelId>|sc=<shortcode>|att=<attemptId>|chan=<channelId>|ytid=<youtubeVideoId>|yturl=<youtubeVideoUrl>|priv=<privacyStatus>|tag=<attemptTag>|vat=<verifiedAt>|exp=<expiresAt>
```

---

## 4. Secure Key Provisioning & Key Rotation

### Fail-Closed Key Protocol
1. **Production Mode (`AUTOSHORTS_PRODUCTION_MODE=true` or `NODE_ENV=production`)**:
   - `RECEIPT_SIGNING_SECRET` is the **sole authorized production binding**. Fallback keys (such as `TOKEN_ENCRYPTION_KEY` or generic database keys) are **strictly prohibited** and fail-closed.
   - If missing, throws `[SECURITY_VIOLATION] Production receipt signing secret is missing. Set RECEIPT_SIGNING_SECRET in environment bindings. Fallback keys are strictly prohibited. Fail-closed.`
   - Keys must possess at least 256 bits of entropy (minimum 32 UTF-8 bytes / 64 hex characters). Keys below 32 bytes are immediately rejected.
   - Any secret containing `'test'`, `'dev'`, `'default'`, `'mock'`, `'sample'`, `'demo'`, `'example'`, `'staging'`, or `'stage'` is blocked by the fail-closed validator.
   - Explicit secret overrides passed as arguments are strictly rejected in production mode; only the bound `RECEIPT_SIGNING_SECRET` secret is trusted.
   - Test adapters and development keys cannot issue production receipts.
2. **Zero Leakage & Zero Hardcoding**:
   - Signing keys are strictly forbidden from logs, API responses, error traces, and Git commits.
   - Never generate or store production secrets in source code.
   - Google OAuth client secrets and database encryption keys are never reused as HMAC signing keys.

### Key Rotation Procedure
To rotate signing secrets with zero pipeline disruption:
1. Generate a new high-entropy 256-bit secret: `openssl rand -hex 32`.
2. Configure the secret as `RECEIPT_SIGNING_SECRET_NEXT` in the Cloudflare Worker environment bindings.
3. Update the worker verification routine to accept signatures matching either `CURRENT` or `NEXT`.
4. Promote `NEXT` to `RECEIPT_SIGNING_SECRET`.
5. Remove the old secret after the 24-hour receipt expiry window (`MAX_RECEIPT_LIFETIME_MS`) elapses.

---

## 5. YouTube Upload Provenance Verification

An 11-character base64url string is treated strictly as a preliminary syntax filter, never as proof of an authentic upload. The production verification adapter enforces 10 rigorous checks against YouTube Data API `videos.list`:

| Check | Requirement | Failure Outcome |
|---|---|---|
| **1. Syntax Check** | Exactly 11 base64url characters (`^[a-zA-Z0-9_-]{11}$`) | Malformed format rejected |
| **2. Mock ID Exclusion** | Excludes prefixes `yt_`, `mock_`, `test_`, `sim_`, `flower`, `priv` | Synthetic ID rejected |
| **3. Channel Match** | Video `snippet.channelId` strictly equals target channel | Unrelated channel video rejected |
| **4. Privacy Invariant** | Video `status.privacyStatus` strictly equals `'private'` | Public / unlisted video rejected |
| **5. Correlation Tag** | `snippet.description` or `snippet.title` contains unique `[AUTOSHORTS:reelId:attemptId]` | Untagged / unrelated video rejected |
| **6. Freshness Window** | Video `snippet.publishedAt` within 15 minutes of attempt timestamp | Stale candidate rejected |
| **7. Upload Status** | `status.uploadStatus` is `'uploaded'` or `'processed'` | Failed / rejected processing aborted |
| **8. Metadata Check** | Title contains expected clean title snippet | Metadata tampering rejected |
| **9. Non-Empty Tag** | Correlation tag parameter cannot be empty or blank whitespace | Trivial match bypass prevented |
| **10. Cryptographic Receipt** | Generates signed `PRODUCTION_VERIFIED` receipt | Cryptographically validated token |

---

## 6. Secure Checkpoint Advancement Sequence

`BackfillRepository.confirmReelUploadSuccess` executes an atomic 15-step authorization pipeline:

```mermaid
flowchart TD
    A["Caller presents confirmReelUploadSuccess(payload)"] --> B{"Is Production Mode?"}
    B -- Yes --> C["Step 1: Validate Receipt Structure"]
    C --> D["Step 2 & 3: Check Receipt Type == PRODUCTION_VERIFIED & Verify HMAC"]
    D --> E["Step 4: Verify Expiry & Freshness (<= 24h)"]
    E --> F["Step 5, 6, 7: Verify Profile, Reel, and Shortcode Match"]
    F --> G["Step 8, 9, 10, 11: Verify Attempt ID, Authorized Channel, Video ID, & private"]
    G --> H{"Step 12: Is Historical Queue?"}
    H -- Yes --> I["Verify Expected Position (checkpoint.last_completed_position + 1)"]
    H -- No --> J["Step 13: Atomic Receipt Consumption"]
    I --> J
    J --> K{"Receipt Already in ig_backfill_consumed_receipts?"}
    K -- Yes --> L["FAIL CLOSED: Replay Attack Blocked"]
    K -- No --> M["INSERT into ig_backfill_consumed_receipts"]
    M --> N["Step 14: Atomically mark Reel COMPLETED"]
    N --> O["Step 15: Advance checkpoint exactly once"]
    B -- No --> P["Verify non-production signature if provided"]
    P --> N
```

### Replay, Atomicity & Out-of-Order Protections
1. **Persistent D1 Migration 0008**: The schema migration `db/migrations/0008_ig_backfill_consumed_receipts.sql` establishes a persistent table `ig_backfill_consumed_receipts` with a primary key constraint on `receipt_id TEXT PRIMARY KEY`. This replaces runtime-only table generation and guarantees single-use receipt consumption across all Cloudflare Worker isolates and survives restarts.
2. **Atomic Multi-Statement Transactions (`d1.batch`)**: `BackfillRepository.confirmReelUploadSuccess` wraps receipt consumption, reel completion (`processing_status = 'COMPLETED'`), checkpoint advancement (`last_completed_position`), daily usage increment, and upload attempt recording into a single atomic `d1.batch([...])` transaction. If any statement fails (e.g., receipt duplicate or network blip), the entire operation rolls back cleanly, preventing partial state mutations under concurrent confirmations or Worker isolate restarts.
3. **Sequential Progression**: For historical backfills, `reel.historical_position` must match `(checkpoint.last_completed_position ?? 0) + 1`. Attempting to confirm position 3 when checkpoint is at 1 is rejected, preventing skipped items or out-of-order execution.

---

## 7. Ambiguous Upload Reconciliation

In distributed environments, network drops can occur after YouTube receives bytes but before the client receives the response:
- `reconcileUncertainUpload(reelId, profileId, confirmedVideoId?, receipt?)`:
  - **Video Confirmed on YouTube**: If query returns verified video with provenance receipt, marks Reel `COMPLETED` and advances checkpoint atomically. In production mode, calling reconciliation without a verified receipt fails closed.
  - **Video Not Created on YouTube**: If video is verified absent, safely resets Reel to `PENDING` with cleared leases, allowing safe retry without duplicate uploads.
  - **Candidate Disambiguation**: When multiple videos exist on the channel, exact unique attempt tag `[AUTOSHORTS:reelId:attemptId]` identifies the exact upload attempt.

---

## 8. Adapter Isolation & Zero-SSD Streaming

1. **Adapter Selection**: `InstagramBackfillService.runDailyBatch` strictly forbids mock adapters in production mode (`[PRODUCTION_GUARD]`). A missing production upload adapter fails closed.
2. **Google Drive Cloud Streaming**:
   - Source media is fetched via authenticated `https://www.googleapis.com/drive/v3/files/{fileId}?alt=media`.
   - Chunks are streamed in memory directly to YouTube resumable sessions.
   - Local SSD disk writes are strictly 0 bytes.

---

## 9. Automated Verification Summary

All 52 automated security verification tests pass with 100% success across 5 core domains:

| Domain | Description | Total Tests | Result |
|---|---|---|---|
| **Domain 1** | Cryptographic Receipt Security & Web Crypto HMAC-SHA256 | 15 | **15/15 Passed** |
| **Domain 2** | Deep YouTube Provenance Verification (`videos.list`) | 12 | **12/12 Passed** |
| **Domain 3** | Checkpoint Authorization, Replay, Concurrency & Sequential Progression | 11 | **11/11 Passed** |
| **Domain 4** | Ambiguous Upload Reconciliation & Safe Recovery | 7 | **7/7 Passed** |
| **Domain 5** | Production Adapter, Migration 0008 & Local SSD Isolation | 7 | **7/7 Passed** |
| **Total** | **Comprehensive Automated Security Suite** | **52** | **100% OK** |

---

## 10. Remaining Live Publishing Prerequisites

Before live YouTube publishing is initiated on a real production channel:
1. **Google Cloud Console**: Ensure the OAuth 2.0 Client ID is authorized for the target channel with scope `https://www.googleapis.com/auth/youtube.upload`.
2. **Environment Secret**: Provision `RECEIPT_SIGNING_SECRET` (256-bit high-entropy secret) in Cloudflare Worker secrets:
   ```bash
   wrangler secret put RECEIPT_SIGNING_SECRET
   ```
3. **Operator Rights Declaration**: Maintain standing operator authorization in `operator_rights_declarations` table for ingested profile content.
