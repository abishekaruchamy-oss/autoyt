import { NextRequest, NextResponse } from 'next/server';
import { Repository } from '@/server/db/repository';

export const runtime = 'nodejs';

/**
 * DELETE /api/integrations/apify/accounts/[id]
 * Disconnects and deletes an Apify account.
 */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const account = await Repository.getApifyAccount(id);
    if (!account) {
      return NextResponse.json(
        { success: false, error: 'Apify account not found.' },
        { status: 404 }
      );
    }

    await Repository.deleteApifyAccount(id);
    return NextResponse.json({
      success: true,
      message: `Apify account '${account.account_name}' disconnected.`,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Failed to disconnect account' },
      { status: 500 }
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
  try {
    const { id } = await params;
    const body: any = await req.json();
    const account = await Repository.getApifyAccount(id);
    if (!account) {
      return NextResponse.json(
        { success: false, error: 'Apify account not found.' },
        { status: 404 }
      );
    }

    const updates: any = {};
    if (body.accountName) updates.account_name = body.accountName.trim();
    if (body.monthlyBudgetUsd !== undefined) updates.monthly_budget_usd = Number(body.monthlyBudgetUsd);
    if (body.isActive !== undefined) updates.is_active = Boolean(body.isActive);

    await Repository.updateApifyAccount(id, updates);
    return NextResponse.json({
      success: true,
      message: 'Account settings updated.',
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Failed to update account' },
      { status: 500 }
    );
  }
}
