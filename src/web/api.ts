import { useEffect, useState } from 'react';

export interface Me {
  user: { id: string; email: string; display_name: string };
  org: { id: string; name: string; slug: string };
  role: string;
  authMode: string;
}

export interface Member {
  id: string;
  display_name: string;
  email: string;
  role: string;
  created_at: string;
}

export interface Team {
  id: string;
  name: string;
  created_at: string;
}

export interface AuditEvent {
  id: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  source: string;
  detail: Record<string, unknown>;
  created_at: string;
  actor: string | null;
}

export interface Health {
  ok: boolean;
  database: string;
  isolation?: { roleIsSafe: boolean; unprotectedTables: string[] };
}

export type Loaded<T> = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; data: T };

/** Fetch JSON once on mount. `acceptStatus` lets a page read a non-2xx body (the health check returns 503 with details). */
export function useJson<T>(url: string, acceptStatus: number[] = []): Loaded<T> {
  const [result, setResult] = useState<Loaded<T>>({ state: 'loading' });
  useEffect(() => {
    let cancelled = false;
    fetch(url)
      .then(async (res) => {
        if (!res.ok && !acceptStatus.includes(res.status)) throw new Error(`The server answered ${res.status}.`);
        return (await res.json()) as T;
      })
      .then((data) => !cancelled && setResult({ state: 'ready', data }))
      .catch((err: Error) => !cancelled && setResult({ state: 'error', message: err.message }));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);
  return result;
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export const formatWhen = (iso: string) => dateTime.format(new Date(iso));
