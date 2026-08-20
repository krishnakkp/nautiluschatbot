import { NextRequest, NextResponse } from 'next/server';
import { API_BACKEND_URL } from '@/lib/api-config';
import {
  dismissQueryInDb,
  forwardQueryDismissToPhp,
  verifyAdminToken,
} from '@/lib/query-dismiss';
import { clearDismissedQuery, saveDismissedQuery } from '@/lib/query-dismiss-store';
import type { UnansweredQuery } from '@/lib/api';

export const dynamic = 'force-dynamic';

function jsonError(message: string, status: number) {
  return NextResponse.json({ success: false, message }, { status });
}

function snapshotFromBody(id: number, body: Partial<UnansweredQuery>): UnansweredQuery | null {
  if (!body.question) return null;
  return {
    id,
    question: String(body.question),
    admin_answer: body.admin_answer,
    status: 'dismissed',
    user_name: String(body.user_name || 'User'),
    user_email: String(body.user_email || ''),
    created_at: String(body.created_at || new Date().toISOString()),
  };
}

export async function POST(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const auth = req.headers.get('authorization') || '';
    const id = Number(params.id);
    const body = (await req.json().catch(() => ({}))) as Partial<UnansweredQuery>;

    if (!Number.isFinite(id) || id <= 0) {
      return jsonError('Invalid query id', 400);
    }

    const phpResult = await forwardQueryDismissToPhp(id, auth);
    if (phpResult?.ok) {
      clearDismissedQuery(id);
      return NextResponse.json(
        Object.keys(phpResult.payload || {}).length > 0
          ? phpResult.payload
          : { success: true, message: 'Query dismissed' },
        { status: phpResult.status || 200 }
      );
    }
    if (
      phpResult &&
      !phpResult.ok &&
      (phpResult.status === 401 || phpResult.status === 403)
    ) {
      const msg =
        typeof phpResult.payload?.message === 'string'
          ? phpResult.payload.message
          : 'Unauthorized';
      return jsonError(msg, phpResult.status);
    }

    const isAdmin = await verifyAdminToken(auth, API_BACKEND_URL);
    if (!isAdmin) {
      return jsonError('Unauthorized', 401);
    }

    try {
      const updated = await dismissQueryInDb(id);
      if (updated) {
        clearDismissedQuery(id);
        return NextResponse.json({ success: true, message: 'Query dismissed' });
      }
    } catch {
      // Live PHP/DB cannot dismiss yet — keep it in the admin overlay.
    }

    const snapshot = snapshotFromBody(id, body);
    if (!snapshot) {
      return jsonError('Query not found', 404);
    }

    saveDismissedQuery(snapshot);
    return NextResponse.json({ success: true, message: 'Query dismissed' });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to dismiss query';
    return jsonError(message, 500);
  }
}
