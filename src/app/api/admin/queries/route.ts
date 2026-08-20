import { NextRequest, NextResponse } from 'next/server';
import { API_BACKEND_URL } from '@/lib/api-config';
import { getDismissedQueries } from '@/lib/query-dismiss-store';
import type { UnansweredQuery } from '@/lib/api';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const auth = req.headers.get('authorization') || '';
  const status = req.nextUrl.searchParams.get('status') || 'open';
  const page = req.nextUrl.searchParams.get('page') || '1';

  const upstream = await fetch(
    `${API_BACKEND_URL.replace(/\/$/, '')}/admin/queries?status=${encodeURIComponent(status)}&page=${encodeURIComponent(page)}`,
    {
      headers: auth ? { Authorization: auth } : {},
      cache: 'no-store',
    }
  );

  const payload = (await upstream.json().catch(() => ({}))) as {
    success?: boolean;
    data?: UnansweredQuery[];
    meta?: { total: number; page: number; per_page: number; total_pages: number };
    message?: string;
  };

  if (!upstream.ok) {
    return NextResponse.json(payload, { status: upstream.status });
  }

  const overlay = getDismissedQueries();
  const overlayList = Object.values(overlay);
  const overlayIds = new Set(overlayList.map((q) => q.id));
  const rows = Array.isArray(payload.data) ? payload.data : [];
  const meta = payload.meta ?? { total: rows.length, page: Number(page), per_page: 20, total_pages: 1 };

  if (status === 'dismissed') {
    const existing = new Set(rows.map((q) => q.id));
    const extra = overlayList.filter((q) => !existing.has(q.id));
    return NextResponse.json({
      ...payload,
      data: [...extra, ...rows],
      meta: { ...meta, total: meta.total + extra.length },
    });
  }

  const data = rows.filter((q) => !overlayIds.has(q.id));
  return NextResponse.json({
    ...payload,
    data,
    meta: { ...meta, total: Math.max(0, meta.total - overlayIds.size) },
  });
}
