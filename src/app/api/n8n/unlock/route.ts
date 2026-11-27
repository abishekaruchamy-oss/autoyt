import { NextRequest, NextResponse } from 'next/server';
import { requireWebhookOrAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { Repository } from '@/server/db/repository';

export async function POST(request: NextRequest) {
  const authError = requireWebhookOrAdminApi(request);
  if (authError) return authError;

  try {
    let success = true;
    try {
      const body = (await request.json()) as { success?: boolean };
      if (typeof body.success === 'boolean') {
        success = body.success;
      }
    } catch {
      // Optional body
    }

    const recovery = await Repository.recoverAbandonedLocksSafely({ success });
    if (recovery.blocked) {
      return NextResponse.json(
        {
          success: false,
          blocked: true,
          error: recovery.reason,
          recovery,
        },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        message: 'Abandoned locks safely inspected and released.',
        recovery,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to release execution lock.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
