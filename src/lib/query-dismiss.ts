import mysql from 'mysql2/promise';
import { API_BACKEND_URL } from '@/lib/api-config';
import { getDbConfig, verifyAdminToken } from '@/lib/document-db-update';

export async function forwardQueryDismissToPhp(
  id: number,
  auth: string
): Promise<{ ok: true; status: number; payload: Record<string, unknown> } | { ok: false; status: number; payload: Record<string, unknown> } | null> {
  const headers: HeadersInit = {
    'Content-Type': 'application/json',
    ...(auth ? { Authorization: auth } : {}),
  };
  const base = API_BACKEND_URL.replace(/\/$/, '');
  const root = base.replace(/\/api\/v1$/, '').replace(/\/v1$/, '');

  const attempts = [
    `${base}/admin/queries/${id}/dismiss`,
    `${base}/query-dismiss.php?id=${id}`,
    `${base.replace(/\/v1$/, '')}/query-dismiss.php?id=${id}`,
    `${root}/query-dismiss.php?id=${id}`,
  ];

  let lastFailure: { status: number; payload: Record<string, unknown> } | null = null;

  for (const url of attempts) {
    try {
      const res = await fetch(url, { method: 'POST', headers, body: '{}' });
      if (res.status === 404 || res.status === 405) {
        continue;
      }

      const raw = await res.text();
      let payload: Record<string, unknown> = {};
      if (raw.trim()) {
        try {
          payload = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          payload = { message: raw.slice(0, 200) };
        }
      }

      if (res.ok) {
        return { ok: true, status: res.status, payload };
      }

      if (res.status === 401 || res.status === 403) {
        return { ok: false, status: res.status, payload };
      }

      lastFailure = { status: res.status, payload };
    } catch {
      // try next endpoint
    }
  }

  if (lastFailure) {
    return { ok: false, status: lastFailure.status, payload: lastFailure.payload };
  }

  return null;
}

export async function dismissQueryInDb(id: number): Promise<boolean> {
  const cfg = getDbConfig();
  if (!cfg) {
    throw new Error('DB_NOT_CONFIGURED');
  }

  const conn = await mysql.createConnection({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
  });

  try {
    const [rows] = await conn.execute(
      'SELECT id FROM unanswered_queries WHERE id = ? LIMIT 1',
      [id]
    );
    const found = Array.isArray(rows) && rows.length > 0;
    if (!found) return false;

    await conn.execute(
      "UPDATE unanswered_queries SET status='dismissed', updated_at=NOW() WHERE id=?",
      [id]
    );
    return true;
  } finally {
    await conn.end();
  }
}

export { verifyAdminToken };
