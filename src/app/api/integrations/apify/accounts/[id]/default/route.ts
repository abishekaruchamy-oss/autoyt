import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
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

    await Repository.setDefaultApifyAccount(id);
    return NextResponse.json(
      {
        success: true,
        message: `Account '${account.account_name}' is now the default Apify account.`,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to set default account') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
