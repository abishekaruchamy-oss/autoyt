import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { Repository } from '@/server/db/repository';
import { ApifyService, validateApifyMonthlyBudget } from '@/server/services/apifyService';
import { ApifyReelFallbackProvider } from '@/server/media/apifyFallbackProvider';
import { encryptToken, decryptToken } from '@/lib/crypto';
import { ApifyAccount, ApifyAccountPublicDto } from '@/types';

export const runtime = 'nodejs';

/**
 * GET /api/integrations/apify/accounts
 * Lists all connected Apify accounts with masked token previews and budget telemetry.
 */
export async function GET(req: NextRequest) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const envSecretConfigured = Boolean(process.env.APIFY_API_TOKEN?.trim());
    if (envSecretConfigured) {
      await ApifyReelFallbackProvider.ensureApifyAccountFromEnvSecret().catch(() => null);
    }

    const [accounts, budgetSummary] = await Promise.all([
      Repository.listApifyAccounts(),
      Repository.getApifyMonthlyBudgetSummary(),
    ]);

    const dtos: ApifyAccountPublicDto[] = accounts.map((acc) => {
      let preview = '••••••••';
      try {
        const plain = decryptToken(acc.encrypted_api_token);
        preview = ApifyService.maskApifyToken(plain);
      } catch {
        preview = '••••••••';
      }

      return {
        id: acc.id,
        account_name: acc.account_name,
        user_id: acc.user_id,
        username: acc.username,
        token_preview: preview,
        plan_type: acc.plan_type,
        monthly_budget_usd: acc.monthly_budget_usd,
        current_month_usage_usd: acc.current_month_usage_usd,
        is_default: acc.is_default,
        is_active: acc.is_active,
        connection_status: acc.connection_status,
        last_validated_at: acc.last_validated_at,
        last_successful_run_at: acc.last_successful_run_at,
        last_error: acc.last_error,
        created_at: acc.created_at,
        updated_at: acc.updated_at,
      };
    });

    return NextResponse.json(
      {
        success: true,
        accounts: dtos,
        envSecretConfigured,
        budgetSummary,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to list Apify accounts') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

/**
 * POST /api/integrations/apify/accounts
 * Connects, validates, encrypts, and registers a new Apify account (or syncs APIFY_API_TOKEN).
 */
export async function POST(req: NextRequest) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const body: any = await req.json();
    const {
      accountName,
      apiToken,
      monthlyBudgetUsd = 5.0,
      isDefault = false,
      syncWorkerSecret = false,
    } = body;

    const budgetCheck = validateApifyMonthlyBudget(monthlyBudgetUsd, 5.0);
    if (!budgetCheck.ok) {
      return NextResponse.json(
        { success: false, error: budgetCheck.error },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    const safeBudgetUsd = budgetCheck.value;

    const rawCandidate =
      syncWorkerSecret && !apiToken ? process.env.APIFY_API_TOKEN || '' : apiToken || '';

    if (typeof rawCandidate !== 'string' || rawCandidate.trim().length === 0) {
      return NextResponse.json(
        {
          success: false,
          error: syncWorkerSecret
            ? 'Worker secret APIFY_API_TOKEN is not configured.'
            : 'Apify API token is required.',
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const cleanToken = rawCandidate.trim();
    const cleanName = (
      accountName || (syncWorkerSecret ? 'Production Apify (Worker Secret)' : 'Apify Account')
    ).trim();

    // 1. Live Validation against Apify API
    const validation = await ApifyService.validateToken(cleanToken);
    if (!validation.valid || !validation.user) {
      return NextResponse.json(
        {
          success: false,
          error: `Apify validation failed: ${sanitizeErrorMessage(validation.error, 'Invalid token')}`,
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    // 2. Encrypt token using AES-256-GCM
    const encryptedToken = encryptToken(cleanToken);
    const nowIso = new Date().toISOString();

    const existingAccounts = await Repository.listApifyAccounts();
    const existing = existingAccounts.find(
      (a) => a.user_id === validation.user?.id || (a.username && a.username === validation.user?.username)
    );

    let targetId = existing?.id || `apify_${randomUUID()}`;
    const makeDefault = isDefault || (existing ? existing.is_default : existingAccounts.length === 0);

    const safePlanType = typeof validation.user.plan === 'string'
      ? validation.user.plan.trim()
      : (validation.user.plan as any)?.id || (validation.user.plan as any)?.name || 'FREE';

    if (existing) {
      await Repository.updateApifyAccount(existing.id, {
        account_name: cleanName !== 'Apify Account' ? cleanName : existing.account_name,
        encrypted_api_token: encryptedToken,
        plan_type: String(safePlanType),
        monthly_budget_usd: safeBudgetUsd,
        is_active: true,
        connection_status: 'CONNECTED',
        last_validated_at: nowIso,
        last_error: null,
        is_default: makeDefault,
      });
    } else {
      const newAccount: ApifyAccount = {
        id: targetId,
        account_name: cleanName,
        user_id: validation.user.id,
        username: validation.user.username,
        encrypted_api_token: encryptedToken,
        plan_type: String(safePlanType),
        monthly_budget_usd: safeBudgetUsd,
        current_month_usage_usd: 0.0,
        is_default: makeDefault,
        is_active: true,
        connection_status: 'CONNECTED',
        last_validated_at: nowIso,
        created_at: nowIso,
        updated_at: nowIso,
      };
      await Repository.addApifyAccount(newAccount);
    }

    const [savedAccount, budgetSummary] = await Promise.all([
      Repository.getApifyAccount(targetId),
      Repository.getApifyMonthlyBudgetSummary(),
    ]);

    await Repository.logActivity(
      'SETTINGS_UPDATED',
      `Apify account "${cleanName}" (@${validation.user.username}) verified and connected ($${safeBudgetUsd.toFixed(2)}/mo cap)`,
      undefined,
      { accountId: targetId, username: validation.user.username, monthlyBudgetUsd: safeBudgetUsd }
    );

    const dto: ApifyAccountPublicDto = {
      id: targetId,
      account_name: savedAccount?.account_name || cleanName,
      user_id: validation.user.id,
      username: validation.user.username,
      token_preview: ApifyService.maskApifyToken(cleanToken),
      plan_type: savedAccount?.plan_type || validation.user.plan || 'FREE',
      monthly_budget_usd: savedAccount?.monthly_budget_usd ?? safeBudgetUsd,
      current_month_usage_usd: savedAccount?.current_month_usage_usd || 0.0,
      is_default: savedAccount?.is_default || makeDefault,
      is_active: true,
      connection_status: 'CONNECTED',
      last_validated_at: nowIso,
      created_at: savedAccount?.created_at || nowIso,
      updated_at: nowIso,
    };

    return NextResponse.json(
      {
        success: true,
        message: `Apify account @${validation.user.username} connected securely.`,
        account: dto,
        budgetSummary,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to connect Apify account') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
