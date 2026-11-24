import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { Repository } from '@/server/db/repository';
import { ApifyService } from '@/server/services/apifyService';
import { encryptToken, maskToken } from '@/lib/crypto';
import { ApifyAccount, ApifyAccountPublicDto } from '@/types';

export const runtime = 'nodejs';

/**
 * GET /api/integrations/apify/accounts
 * Lists all connected Apify accounts with masked token previews.
 */
export async function GET() {
  try {
    const accounts = await Repository.listApifyAccounts();

    const dtos: ApifyAccountPublicDto[] = accounts.map((acc) => ({
      id: acc.id,
      account_name: acc.account_name,
      user_id: acc.user_id,
      username: acc.username,
      token_preview: ApifyService.maskApifyToken(acc.encrypted_api_token),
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
    }));

    return NextResponse.json({ success: true, accounts: dtos });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Failed to list Apify accounts' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/integrations/apify/accounts
 * Connects, validates, encrypts, and registers a new Apify account.
 */
export async function POST(req: NextRequest) {
  try {
    const body: any = await req.json();
    const { accountName, apiToken, monthlyBudgetUsd = 5.0, isDefault = false } = body;

    if (!apiToken || typeof apiToken !== 'string' || apiToken.trim().length === 0) {
      return NextResponse.json(
        { success: false, error: 'Apify API token is required.' },
        { status: 400 }
      );
    }

    const cleanToken = apiToken.trim();
    const cleanName = (accountName || 'Apify Account').trim();

    // 1. Live Validation against Apify API
    const validation = await ApifyService.validateToken(cleanToken);
    if (!validation.valid || !validation.user) {
      return NextResponse.json(
        {
          success: false,
          error: `Apify validation failed: ${validation.error || 'Invalid token'}`,
        },
        { status: 400 }
      );
    }

    // 2. Encrypt token using AES-256-GCM
    const encryptedToken = encryptToken(cleanToken);
    const nowIso = new Date().toISOString();

    // Check if this is the first account, making it default automatically
    const existingAccounts = await Repository.listApifyAccounts();
    const makeDefault = isDefault || existingAccounts.length === 0;

    const newAccount: ApifyAccount = {
      id: `apify_${randomUUID()}`,
      account_name: cleanName,
      user_id: validation.user.id,
      username: validation.user.username,
      encrypted_api_token: encryptedToken,
      plan_type: validation.user.plan || 'FREE',
      monthly_budget_usd: Number(monthlyBudgetUsd) || 5.0,
      current_month_usage_usd: 0.0,
      is_default: makeDefault,
      is_active: true,
      connection_status: 'CONNECTED',
      last_validated_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso,
    };

    await Repository.addApifyAccount(newAccount);

    const dto: ApifyAccountPublicDto = {
      id: newAccount.id,
      account_name: newAccount.account_name,
      user_id: newAccount.user_id,
      username: newAccount.username,
      token_preview: ApifyService.maskApifyToken(cleanToken),
      plan_type: newAccount.plan_type,
      monthly_budget_usd: newAccount.monthly_budget_usd,
      current_month_usage_usd: newAccount.current_month_usage_usd,
      is_default: newAccount.is_default,
      is_active: newAccount.is_active,
      connection_status: newAccount.connection_status,
      last_validated_at: newAccount.last_validated_at,
      created_at: newAccount.created_at,
      updated_at: newAccount.updated_at,
    };

    return NextResponse.json({
      success: true,
      message: `Apify account @${validation.user.username} connected successfully.`,
      account: dto,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Failed to connect Apify account' },
      { status: 500 }
    );
  }
}
