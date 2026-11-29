import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { Repository } from '@/server/db/repository';
import { validateApifyMonthlyBudget } from '@/server/services/apifyService';

export const runtime = 'nodejs';

/**
 * DELETE /api/integrations/apify/accounts/[id]
 * Disconnects and deletes an Apify account.
 */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const { id } = await params;
    const account = await Repository.getApifyAccount(id);
    if (!account) {
      return NextResponse.json(
        { success: false, error: 'Apify account not found.' },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    await Repository.deleteApifyAccount(id);
    return NextResponse.json(
      {
        success: true,
        message: `Apify account '${account.account_name}' disconnected.`,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to disconnect account') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

/**
 * PATCH /api/integrations/apify/accounts/[id]
 * Updates account settings (name, monthly budget, active flag).
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const { id } = await params;
    const body: any = await req.json();
    const account = await Repository.getApifyAccount(id);
    if (!account) {
      return NextResponse.json(
        { success: false, error: 'Apify account not found.' },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    const updates: any = {};
    if (body.accountName) updates.account_name = body.accountName.trim();
    if (body.monthlyBudgetUsd !== undefined) {
      const budgetCheck = validateApifyMonthlyBudget(body.monthlyBudgetUsd, account.monthly_budget_usd || 5.0);
      if (!budgetCheck.ok) {
        return NextResponse.json(
          { success: false, error: budgetCheck.error },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      updates.monthly_budget_usd = budgetCheck.value;
    }
    if (body.isActive !== undefined) updates.is_active = Boolean(body.isActive);

    await Repository.updateApifyAccount(id, updates);
    return NextResponse.json(
      {
        success: true,
        message: 'Account settings updated.',
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to update account') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
