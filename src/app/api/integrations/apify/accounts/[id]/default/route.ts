import { NextRequest, NextResponse } from 'next/server';
import { Repository } from '@/server/db/repository';

export const runtime = 'nodejs';

/**
 * POST /api/integrations/apify/accounts/[id]/default
 * Sets the specified Apify account as the system default.
 */
export async function POST(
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

    await Repository.setDefaultApifyAccount(id);
    return NextResponse.json({
      success: true,
      message: `Account '${account.account_name}' is now the default Apify account.`,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Failed to set default account' },
      { status: 500 }
    );
  }
}
