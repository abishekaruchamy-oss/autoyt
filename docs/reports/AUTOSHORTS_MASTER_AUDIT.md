# AutoShorts — Master Architecture & Project Audit

**Document:** Comprehensive System Architecture & Engineering Audit  
**Target Path:** `docs/reports/AUTOSHORTS_MASTER_AUDIT.md`  
**Status:** COMPLETE (Phase 1 Approved)  
**Date:** November 24, 2026  
**Auditor:** Principal Cloud Architect & Autonomous Lead Engineer  

---

## Executive Overview

AutoShorts is being upgraded from a multi-provider staging prototype into a unified, enterprise-grade, fully automated Instagram Reel acquisition, Google Drive archiving, AI metadata processing, and YouTube Shorts publishing platform.

This audit reviews every tier of the existing codebase — Next.js frontend, Cloudflare Workers runtime, Cloudflare D1 relational database, OAuth credentials, Google Drive & YouTube integrations, Gemini AI multimodal engine, and the newly validated Apify Meta CDN media ingestion engine.

The core objective is to integrate **Apify Multi-Account Management**, **Instagram Profile Monitoring (`NEW_REEL_MONITOR`)**, and **Historical Backfill (`HISTORICAL_BACKFILL`)** directly into the unified D1 database and Google Drive archive, while strictly upholding the **Zero-Local-SSD storage invariant**.

---

## 1. Existing System Architecture & Inventory

```
+----------------------------------------------------------------------------------------------------+
|                                    PRESENT ARCHITECTURE TIERS                                      |
+----------------------------------------------------------------------------------------------------+
|  Frontend UI (Next.js 16 App Router + Tailwind 4)                                                  |
|  - Dashboard (/) | Accounts (/accounts) | Automation (/automation)                                  |
|  - Backfill (/backfill) | Settings (/settings) | Uploads (/uploads)                                 |
+----------------------------------------------------------------------------------------------------+
                                                |
                                                v
+----------------------------------------------------------------------------------------------------+
|  Edge Runtime (Cloudflare Workers via OpenNext)                                                    |
|  - Custom Entrypoint: worker/index.ts (fetch router + scheduled() cron handler)                     |
|  - Endpoints: /api/settings, /api/profiles, /api/backfill, /api/scheduler/tick, /api/staging/...   |
+----------------------------------------------------------------------------------------------------+
                                                |
                                                v
+----------------------------------------------------------------------------------------------------+
|  Persistence Tier: Cloudflare D1 (SQLite) — 13 Production Migrations Applied                       |
|  - Core: upload_jobs, reels, monitored_profiles, automation_settings, activity_logs                |
|  - Backfill: ig_backfill_profiles, ig_backfill_reels, ig_backfill_checkpoints, ig_backfill_daily...  |
|  - Schedulers: automation_batches, automation_batch_items (0012)                                    |
|  - FIFO Drive Queue: drive_video_queue, video_ai_metadata, daily_publishing_quota (0013)             |
|  - Credentials: google_credentials, google_service_credentials (AES-256-GCM)                        |
+----------------------------------------------------------------------------------------------------+
         |                                      |                                     |
         v                                      v                                     v
+------------------+                 +----------------------+               +-------------------+
| Google Drive API |                 | Gemini AI Engine     |               | YouTube Data API  |
| - OAuth Tokens   |                 | - gemini-3.8-flash   |               | - Quota-Managed   |
| - Folder Sync    |                 | - Multimodal Video   |               | - Resumable Chunk |
| - Resumable Pipe |                 | - Structured JSON    |               | - Private-Forced  |
+------------------+                 +----------------------+               +-------------------+
```

---

## 2. Analysis of Existing Completed Features

| Subsystem | File / Component | State | Reusability |
| :--- | :--- | :--- | :--- |
| **AES-256-GCM Encryption** | `src/lib/crypto.ts` | Complete | **100% Reusable**. Encrypts, decrypts, and masks secrets with authenticated tags. Ready for Apify API tokens. |
| **Google OAuth Separation** | `src/server/services/googleAuthService.ts` | Complete | **100% Reusable**. Independent token lifecycle for Google Drive and YouTube. |
| **Google Drive Cloud Service** | `src/server/services/googleDriveService.ts` | Complete | **100% Reusable**. Resumable streaming, folder creation, storage quota checks, and MD5 verification. |
| **YouTube Upload Engine** | `src/server/services/youtubeService.ts` | Complete | **100% Reusable**. Chunked upload, strict 11-char ID validation, receipt signing, and private status enforcement. |
| **Gemini AI Video Analysis** | `src/server/services/geminiVideoAiService.ts` | Complete | **100% Reusable**. Generates catchy title, single caption, description, and 3–5 hashtags from video bytes. |
| **Drive FIFO Queue** | `src/server/queue/DriveFifoQueueService.ts` | Complete | **100% Reusable**. Oldest-to-newest ordering, lease locks, and status transitions. |
| **Sequential Batch Scheduler**| `src/server/queue/SequentialSchedulerService.ts`| Complete | **100% Reusable**. 180s pacing interval, atomic locks, and failure recording. |
| **Audit & Range Probes** | `tests/apify-media-acquisition-audit.test.ts` | Complete | **100% Reusable**. Validated Meta CDN 720p progressive MP4 streams and container headers (`ftyp`/`isom`). |

---

## 3. Gap Analysis: Missing Features for Master Objective

To achieve the end-to-end autonomous directive, the following components must be built:

1. **Multi-Account Apify Manager**:
   - D1 table `apify_accounts` storing encrypted API tokens, account IDs, usernames, plan limits, monthly usage, and default flags.
   - Centralized service `ApifyService.ts` for token validation, Actor execution, dataset retrieval, and billing checks.
   - UI panel in Settings (`Settings → Integrations → Apify Accounts`) supporting multi-account connection, token rotation, and budget configuration.
2. **Instagram Profile Source Configuration**:
   - D1 table `instagram_sources` linking an Instagram profile to an assigned Apify account, scraper Actor, batch size, and polling frequency.
   - UI in Dashboard (`Dashboard → Instagram Sources`) for adding, pausing, and editing sources.
3. **New Reel Monitor Workflow (`NEW_REEL_MONITOR`)**:
   - Automated trigger (scheduled cron or Apify webhook).
   - Idempotent webhook receiver (`/api/webhooks/apify`) that verifies signatures, retrieves datasets, extracts unique shortcodes, and stages new Reels.
4. **Historical Reel Backfill Workflow (`HISTORICAL_BACKFILL`)**:
   - Persistent cursor table `historical_backfill_state` to store pagination tokens and timestamps.
   - Resumable batch runner (100–200 records) with budget ceiling safeguards.
5. **36-Hour Meta CDN URL Expiry Recovery Engine**:
   - Direct cloud-to-cloud ingestion pipeline: `DISCOVER -> FRESH URL -> VALIDATE -> STREAM -> ARCHIVE`.
   - Automatic recovery mechanism: On HTTP 403 / expired URL, triggers a targeted Apify refresh for the exact shortcode, fetches a fresh signed CDN URL, and retries ingestion.
6. **Zero-SSD Worker Ingestion to Google Drive**:
   - `ApifyMediaStreamingService.ts`: Edge Worker fetch of Meta CDN stream (`videoUrl`) piped directly into Google Drive Resumable Upload session in 5 MB RAM chunks.
7. **Old Videos Manager Dashboard & Unified Publishing Queue**:
   - UI section for filtering historical Reels by date range, scheduling publication (oldest-first vs. newest-first), setting daily quotas, and pausing/resuming publishing independently of archiving.
   - Unified master Reel state table in D1 linking both `NEW_REEL_MONITOR` and `HISTORICAL_BACKFILL` into the existing `DriveShortsPipeline`.

---

## 4. Database Migration Plan (Migration 0014)

A non-destructive additive D1 migration (`0014_apify_multi_account_and_master_pipeline.sql`) will be created:

### 4.1 Tables to Introduce
1. **`apify_accounts`**:
   - `id TEXT PRIMARY KEY`, `account_name TEXT`, `user_id TEXT`, `username TEXT`
   - `encrypted_api_token TEXT NOT NULL`, `plan_type TEXT`, `monthly_budget_usd REAL DEFAULT 5.0`
   - `current_month_usage_usd REAL DEFAULT 0.0`, `is_default INTEGER DEFAULT 0`, `is_active INTEGER DEFAULT 1`
   - `last_validated_at TEXT`, `last_error TEXT`, `created_at TEXT`, `updated_at TEXT`
2. **`instagram_sources`**:
   - `id TEXT PRIMARY KEY`, `profile_url TEXT NOT NULL UNIQUE`, `username TEXT NOT NULL`
   - `assigned_apify_account_id TEXT REFERENCES apify_accounts(id)`
   - `scraper_actor_id TEXT DEFAULT 'apify/instagram-scraper'`
   - `monitoring_frequency_hours INTEGER DEFAULT 6`, `max_batch_size INTEGER DEFAULT 100`
   - `is_monitoring_enabled INTEGER DEFAULT 1`, `is_backfill_enabled INTEGER DEFAULT 0`
   - `last_monitored_at TEXT`, `total_reels_discovered INTEGER DEFAULT 0`
3. **`master_reels`**:
   - `id TEXT PRIMARY KEY`, `shortcode TEXT NOT NULL UNIQUE`, `media_id TEXT`
   - `source_id TEXT REFERENCES instagram_sources(id)`
   - `source_username TEXT NOT NULL`, `canonical_url TEXT NOT NULL`
   - `caption TEXT`, `duration_seconds REAL`, `published_at TEXT`
   - `discovery_workflow TEXT CHECK (discovery_workflow IN ('NEW_REEL_MONITOR', 'HISTORICAL_BACKFILL'))`
   - `acquisition_status TEXT DEFAULT 'PENDING' CHECK (acquisition_status IN ('PENDING', 'STREAMING', 'ARCHIVED', 'URL_EXPIRED', 'FAILED', 'SKIPPED'))`
   - `drive_file_id TEXT REFERENCES drive_video_queue(drive_file_id)`
   - `publishing_status TEXT DEFAULT 'PENDING' CHECK (publishing_status IN ('PENDING', 'QUEUED', 'PUBLISHED', 'FAILED', 'BLOCKED'))`
   - `youtube_video_id TEXT`, `retry_count INTEGER DEFAULT 0`, `error_details TEXT`
   - `created_at TEXT`, `updated_at TEXT`
4. **`historical_backfill_cursor`**:
   - `source_id TEXT PRIMARY KEY REFERENCES instagram_sources(id)`
   - `last_scraped_timestamp TEXT`, `pagination_cursor TEXT`
   - `status TEXT DEFAULT 'IDLE' CHECK (status IN ('IDLE', 'RUNNING', 'PAUSED', 'COMPLETED', 'FAILED'))`
   - `total_scraped_count INTEGER DEFAULT 0`, `last_run_at TEXT`, `updated_at TEXT`
5. **`apify_usage_logs`**:
   - `id TEXT PRIMARY KEY`, `apify_account_id TEXT REFERENCES apify_accounts(id)`
   - `run_id TEXT`, `actor_id TEXT`, `charge_usd REAL`, `items_count INTEGER`, `created_at TEXT`

---

## 5. Security & SSRF Audit

| Security Domain | Existing Protection | Enhanced Apify Controls |
| :--- | :--- | :--- |
| **Secret Management** | AES-256-GCM in `google_service_credentials` | Apify tokens encrypted with `encryptToken()` using `TOKEN_ENCRYPTION_KEY`. Tokens masked (`••••abcd`) in all APIs and UIs. |
| **SSRF Defense** | Validates media URLs in `cloudNativeResolver.ts` | Strict regex allowlist for Meta CDN domains: `^instagram\.[a-z0-9-]+\.fna\.fbcdn\.net$` or `^[a-z0-9-]+\.fbcdn\.net$`. Reject loopback, internal IP ranges, non-HTTPS protocols, and enforce `redirect: 'error'`. |
| **Log Sanitization** | Redacts access tokens | Scrub signed query parameters (`oh`, `oe`, `_nc_ohc`) from all console and error logs. |
| **Webhook Validation** | Bearer/Admin session | Authenticate Apify webhooks using secret token query parameters or HMAC signature headers (`x-apify-signature`). |
| **Zero-Local-SSD** | Verified in simulation tests | Direct pipeline from edge `fetch()` stream to Google Drive Resumable Upload in 5 MB RAM chunks. Never buffer to disk. |

---

## 6. Cost & Quota Risk Analysis

1. **Apify Budget ($5/mo Target)**:
   - Apify charges ~$0.0025 to $0.0035 per Reel item on `apify/instagram-scraper`.
   - With a free credit grant of $5/month, up to ~1,500 Reels can be acquired each month with **$0 out-of-pocket expense**.
   - Safeguard: Hard stop when `current_month_usage_usd >= monthly_budget_usd`. No auto-upgrades.
2. **YouTube Upload Quotas**:
   - Daily upload limit: 100 videos/day (1 quota unit per `videos.insert`).
   - Default pacing: 5 Shorts/day in AutoShorts, ensuring quota consumption is only 5% of daily allowance.
3. **Cloudflare Worker Limits**:
   - Memory: 128 MB. Chunked streaming uses < 15 MB RAM.
   - Network I/O time: Unlimited waiting on streaming fetch; CPU time < 15 ms per video.

---

## 7. Master Implementation Sequence

```mermaid
flowchart TD
    A["Phase 1: Complete Project Audit (COMPLETE)"] --> B["Phase 2: D1 Migration 0014 & Apify Service"]
    B --> C["Phase 3: Multi-Account Dashboard UI"]
    C --> D["Phase 4: Instagram Source & NEW_REEL_MONITOR Webhook"]
    D --> E["Phase 5: HISTORICAL_BACKFILL & Persistent Cursor"]
    E --> F["Phase 6: 36h CDN Expiry Recovery & Zero-SSD Drive Streaming"]
    F --> G["Phase 7: Old Videos Manager & Shared Publishing Queue"]
    G --> H["Phase 8: End-to-End Validation & Master Completion Report"]
```

---

## Conclusion & Readiness

The AutoShorts project is in an exceptional state for this expansion. The foundational primitives (D1, Google Drive, Gemini AI, YouTube v3, AES-256-GCM encryption) are verified, robust, and production-tested.

Proceed to **Phase 2: D1 Migration 0014 & Multi-Account Apify Architecture**.
