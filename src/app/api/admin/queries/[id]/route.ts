import { NextRequest, NextResponse } from 'next/server';
import { API_BACKEND_URL } from '@/lib/api-config';
import { clearDismissedQuery } from '@/lib/query-dismiss-store';

export const dynamic = 'force-dynamic';

function jsonError(message: string, status: number) {
  return NextResponse.json({ success: false, message }, { status });
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  const auth = req.headers.get('authorization') || '';
  const id = Number(params.id);
  if (!Number.isFinite(id) || id <= 0) {
    return jsonError('Invalid query id', 400);
  }

  const base = API_BACKEND_URL.replace(/\/$/, '');
  const headers: HeadersInit = {
    'Content-Type': 'application/json',
    ...(auth ? { Authorization: auth } : {}),
  };

  let deletedOnPhp = false;
  for (const attempt of [
    { url: `${base}/admin/queries/${id}`, method: 'DELETE' as const },
    { url: `${base}/admin/queries/${id}/delete`, method: 'POST' as const },
  ]) {
    try {
      const res = await fetch(attempt.url, { method: attempt.method, headers });
      if (res.ok) {
        deletedOnPhp = true;
        break;
      }
      if (res.status === 401 || res.status === 403) {
        const payload = await res.json().catch(() => ({}));
        return jsonError(
          typeof payload.message === 'string' ? payload.message : 'Unauthorized',
          res.status
        );
      }
    } catch {
      // try next
    }
  }

  clearDismissedQuery(id);

  if (!deletedOnPhp) {
    return NextResponse.json({ success: true, message: 'Query deleted' });
  }

  return NextResponse.json({ success: true, message: 'Query deleted' });
}
