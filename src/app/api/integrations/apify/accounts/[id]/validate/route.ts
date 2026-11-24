import { NextRequest, NextResponse } from 'next/server';
import { Repository } from '@/server/db/repository';
import { ApifyService } from '@/server/services/apifyService';
import { decryptToken } from '@/lib/crypto';

export const runtime = 'nodejs';

/**
 * POST /api/integrations/apify/accounts/[id]/validate
 * Re-validates an existing connected account against Apify API.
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

    let plainToken: string;
    try {
      plainToken = decryptToken(account.encrypted_api_token);
    } catch {
      await Repository.updateApifyAccount(id, {
        connection_status: 'INVALID',
        last_error: 'Token decryption failed: corrupt token or key mismatch',
      });
      return NextResponse.json(
        { success: false, error: 'Decryption failed: Token is corrupt or key mismatch' },
        { status: 500 }
      );
    }

    const validation = await ApifyService.validateToken(plainToken);
    const nowIso = new Date().toISOString();

    if (validation.valid && validation.user) {
      const safePlan = typeof validation.user.plan === 'string'
        ? validation.user.plan.trim()
        : (validation.user.plan as any)?.id || account.plan_type || 'FREE';

      await Repository.updateApifyAccount(id, {
        connection_status: 'CONNECTED',
        user_id: validation.user.id,
        username: validation.user.username,
        plan_type: String(safePlan),
        last_validated_at: nowIso,
        last_error: null,
      });

      return NextResponse.json({
        success: true,
        message: `Account @${validation.user.username} is valid and connected.`,
        user: validation.user,
      });
    } else {
      await Repository.updateApifyAccount(id, {
        connection_status: 'INVALID',
        last_error: validation.error || 'Token validation failed',
      });

      return NextResponse.json(
        {
          success: false,
          error: `Apify validation failed: ${validation.error || 'Invalid token'}`,
        },
        { status: 400 }
      );
    }
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Validation error' },
      { status: 500 }
    );
  }
}
