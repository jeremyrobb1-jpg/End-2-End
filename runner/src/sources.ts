// Where a job's data comes from. Every source runs on this computer, as the
// signed-in user, and writes a file into the run folder. Queries are read-only.
import { spawn } from 'node:child_process';
import { closeSync, copyFileSync, createWriteStream, openSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { Refused, SLUG } from './store.js';

export type Source =
  | { name: string; kind: 'sqlserver'; server: string; database: string; query: string; trust_server_certificate?: boolean }
  | { name: string; kind: 'postgres'; host: string; port?: number; database: string; user: string; password_env?: string; ssl?: boolean; query: string }
  | { name: string; kind: 'file'; path: string };

export interface SourceResult {
  name: string;
  kind: string;
  file: string;
  rows: number | null;
  columns: string[];
}

const MAX_ROWS = 2_000_000;
const str = (v: unknown, label: string, max = 400) => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new Refused(`${label} is required.`);
  return v.trim();
};

// ------------------------------------------------------------ the query guard

/**
 * A source query may only read. This is a guard against mistakes and against a
 * model being talked into something, not a substitute for a read-only login,
 * which is what the setup notes tell people to use.
 */
export function checkQuery(query: string): string {
  const q = str(query, 'query', 20_000);
  const bare = q.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/'(?:[^']|'')*'/g, "''").trim().replace(/;\s*$/, '');
  if (!/^(select|with)\b/i.test(bare)) throw new Refused('A source query must start with SELECT or WITH. It can only read data.');
  if (bare.includes(';')) throw new Refused('A source query must be a single statement.');
  const bad = bare.match(/\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|exec|execute|call|into|backup|restore|shutdown|xp_\w+|sp_\w+)\b/i);
  if (bad) throw new Refused(`A source query can only read data; "${bad[0]}" is not allowed in it.`);
  return q.replace(/;\s*$/, '');
}

/** {{period_start}} and friends, filled from the run's period. Values are built here, never taken as text from a caller. */
export function fillPeriod(text: string, period: string | null): string {
  return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) => {
    if (!period) throw new Refused(`This job uses {{${key}}}, so start_run needs a period such as 2026-02.`);
    const [y, m] = period.split('-').map(Number) as [number, number];
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const mm = String(m).padStart(2, '0');
    const values: Record<string, string> = {
      period: `'${y}-${mm}'`, period_start: `'${y}-${mm}-01'`, period_end: `'${y}-${mm}-${String(last).padStart(2, '0')}'`,
      year_start: `'${y}-01-01'`, year: String(y), month: String(m),
    };
    if (!(key in values)) throw new Refused(`{{${key}}} is not a known placeholder. Use period, period_start, period_end, year_start, year or month.`);
    return values[key]!;
  });
}

const fillPath = (text: string, period: string | null) =>
  text.replace(/\{\{\s*(year|month|period)\s*\}\}/g, (_m, key: string) => {
    if (!period) throw new Refused(`This job's file path uses {{${key}}}, so start_run needs a period such as 2026-02.`);
    const [y, m] = period.split('-') as [string, string];
    return key === 'year' ? y : key === 'month' ? m : period;
  });

export function validateSource(input: unknown): Source {
  const s = (input ?? {}) as Record<string, unknown>;
  const name = str(s.name, 'Each source needs a name', 64);
  if (!SLUG.test(name)) throw new Refused(`Source name "${name}" must be lowercase letters, digits and hyphens. It becomes the file name.`);
  if (s.kind === 'sqlserver') {
    return { name, kind: 'sqlserver', server: str(s.server, 'server'), database: str(s.database, 'database'), query: checkQuery(String(s.query ?? '')),
             ...(s.trust_server_certificate === true ? { trust_server_certificate: true } : {}) };
  }
  if (s.kind === 'postgres') {
    const port = s.port === undefined ? undefined : Number(s.port);
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Refused('port is not valid.');
    if (s.password !== undefined) throw new Refused('Do not put a password in a job. Give password_env, the name of an environment variable on this computer that holds it.');
    const env = s.password_env === undefined ? undefined : str(s.password_env, 'password_env', 80);
    if (env && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(env)) throw new Refused('password_env must be the name of an environment variable.');
    return { name, kind: 'postgres', host: str(s.host, 'host'), ...(port ? { port } : {}), database: str(s.database, 'database'), user: str(s.user, 'user'),
             ...(env ? { password_env: env } : {}), ...(s.ssl === true ? { ssl: true } : {}), query: checkQuery(String(s.query ?? '')) };
  }
  if (s.kind === 'file') return { name, kind: 'file', path: str(s.path, 'path', 1000) };
  if (s.kind === 'powerbi') throw new Refused('Power BI semantic models are not supported by this version of the runner yet. Use a SQL Server source or a file export for now.');
  throw new Refused(`Unknown source kind "${String(s.kind)}". Use sqlserver, postgres or file.`);
}

// -------------------------------------------------------------------- running

const csvCell = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  const s = v instanceof Date ? v.toISOString().replace(/T00:00:00\.000Z$/, '') : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function runPostgres(s: Extract<Source, { kind: 'postgres' }>, query: string, out: string): Promise<{ rows: number; columns: string[] }> {
  const { Client } = await import('pg');
  const password = s.password_env ? process.env[s.password_env] : undefined;
  if (s.password_env && !password) throw new Refused(`The environment variable ${s.password_env} is not set on this computer, so ${s.name} cannot sign in to the database.`);
  // Every value is written exactly as the database prints it. Left to itself the driver turns a date into a
  // moment in this computer's time zone, which can move it to the day before.
  const asPrinted = { getTypeParser: (oid: number) => (oid === 16 ? (v: string) => (v === 't' ? 'true' : 'false') : (v: string) => v) };
  const client = new Client({ host: s.host, port: s.port ?? 5432, database: s.database, user: s.user, password, ssl: s.ssl ? { rejectUnauthorized: true } : undefined,
                              statement_timeout: 300_000, connectionTimeoutMillis: 15_000, application_name: 'end2end local runner', types: asPrinted as never });
  try {
    await client.connect();
    await client.query('begin transaction read only');
    const res = await client.query({ text: query, rowMode: 'array' });
    if (res.rows.length > MAX_ROWS) throw new Refused(`${s.name} returned more than ${MAX_ROWS.toLocaleString('en-US')} rows. Narrow the query.`);
    const columns = res.fields.map((f) => f.name);
    const stream = createWriteStream(out, { encoding: 'utf8' });
    stream.write(columns.map(csvCell).join(',') + '\n');
    for (const row of res.rows as unknown[][]) stream.write(row.map(csvCell).join(',') + '\n');
    await new Promise<void>((resolve, reject) => stream.end(() => resolve()).on('error', reject));
    return { rows: res.rows.length, columns };
  } catch (err) {
    if (err instanceof Refused) throw err;
    const code = typeof (err as { code?: unknown }).code === 'string' ? ` (code ${(err as { code: string }).code})` : '';
    throw new Refused(
      `${s.name}: the database refused the query or the connection: ${(err as Error).message}`,
      `${s.name}: the database refused the query or the connection${code}. The database's own message is kept on the machine that ran it.`,
    );
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * SQL Server through Windows PowerShell and the .NET client every Windows PC already has.
 * It connects as the signed-in Windows user (integrated security), so there is no password
 * to store. Server, database, query and output path travel in environment variables, never
 * spliced into the script text. The query runs inside a transaction that is always rolled
 * back, so even a statement that slipped past the read-only check changes nothing.
 *
 * The script holds no double quotes on purpose: it is passed to PowerShell as one argument,
 * and that keeps Windows command-line quoting out of the picture.
 */
export const SQLSERVER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$inv = [System.Globalization.CultureInfo]::InvariantCulture
$q = [string][char]34
function Format-Cell($v) {
  if ($null -eq $v -or $v -is [System.DBNull]) { return '' }
  if ($v -is [datetime]) {
    if ($v.TimeOfDay.Ticks -eq 0) { $s = $v.ToString('yyyy-MM-dd', $inv) } else { $s = $v.ToString('yyyy-MM-ddTHH:mm:ss', $inv) }
  }
  elseif ($v -is [bool]) { if ($v) { $s = 'true' } else { $s = 'false' } }
  elseif ($v -is [byte[]]) { $s = [System.BitConverter]::ToString($v).Replace('-', '') }
  elseif ($v -is [System.IFormattable]) { $s = $v.ToString($null, $inv) }
  else { $s = [string]$v }
  if ($s -match '[\x22,\r\n]' -or $s -match '^\s' -or $s -match '\s$') { return $q + $s.Replace($q, $q + $q) + $q }
  return $s
}
$b = New-Object System.Data.SqlClient.SqlConnectionStringBuilder
$b['Data Source'] = $env:E2E_SERVER
$b['Initial Catalog'] = $env:E2E_DATABASE
$b['Integrated Security'] = $true
$b['Encrypt'] = $true
$b['TrustServerCertificate'] = ($env:E2E_TRUST -eq '1')
$b['Application Name'] = 'end2end local runner'
$b['Connect Timeout'] = 15
$max = [int]$env:E2E_MAX
$conn = New-Object System.Data.SqlClient.SqlConnection($b.ConnectionString)
$conn.Open()
try {
  $tx = $conn.BeginTransaction()
  try {
    $cmd = $conn.CreateCommand()
    $cmd.Transaction = $tx
    $cmd.CommandText = $env:E2E_QUERY
    $cmd.CommandTimeout = 300
    $reader = $cmd.ExecuteReader()
    try {
      $writer = New-Object System.IO.StreamWriter($env:E2E_OUT, $false, (New-Object System.Text.UTF8Encoding($false)))
      try {
        $count = $reader.FieldCount
        $cells = New-Object string[] $count
        for ($i = 0; $i -lt $count; $i++) { $cells[$i] = Format-Cell ($reader.GetName($i)) }
        $writer.WriteLine([string]::Join(',', $cells))
        $values = New-Object object[] $count
        $rows = 0
        while ($reader.Read()) {
          $rows++
          if ($rows -gt $max) { throw ('The query returned more than ' + $max + ' rows. Narrow it.') }
          [void]$reader.GetValues($values)
          for ($i = 0; $i -lt $count; $i++) { $cells[$i] = Format-Cell ($values[$i]) }
          $writer.WriteLine([string]::Join(',', $cells))
        }
      } finally { $writer.Dispose() }
    } finally { $reader.Dispose() }
  } finally { $tx.Rollback() }
  Write-Output ('E2E_ROWS=' + $rows)
} finally { $conn.Dispose() }
`;

function runSqlServer(s: Extract<Source, { kind: 'sqlserver' }>, query: string, out: string): Promise<{ rows: number; columns: string[] }> {
  if (process.platform !== 'win32') return Promise.reject(new Refused(`${s.name}: SQL Server sources run on Windows, where they sign in as the Windows user. This computer is not Windows.`));
  return new Promise((resolve, reject) => {
    // Windows PowerShell by its full path, so nothing else named powershell on the PATH can stand in for it.
    const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', SQLSERVER_SCRIPT], {
      env: { ...process.env, E2E_SERVER: s.server, E2E_DATABASE: s.database, E2E_QUERY: query, E2E_OUT: out, E2E_MAX: String(MAX_ROWS), E2E_TRUST: s.trust_server_certificate ? '1' : '0' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => reject(new Refused(`${s.name}: could not start Windows PowerShell: ${err.message}`)));
    child.on('close', (code) => {
      const m = stdout.match(/E2E_ROWS=(\d+)/);
      if (code !== 0 || !m) {
        const why = stderr.replace(/\s+/g, ' ').trim().slice(0, 600) || `PowerShell ended with code ${code}`;
        const hint = /certificate|trust/i.test(why) ? ' If this server uses a self-signed certificate, save the source again with trust_server_certificate set to true.' : '';
        return reject(new Refused(`${s.name}: SQL Server refused the query or the connection: ${why}.${hint}`, `${s.name}: SQL Server refused the query or the connection. Its own message is kept on the machine that ran it.`));
      }
      resolve({ rows: Number(m[1]), columns: headerOf(out) });
    });
  });
}

function headerOf(file: string): string[] {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(16_384);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const line = buf.subarray(0, n).toString('utf8').split(/\r?\n/)[0] ?? '';
    return (line.match(/("(?:[^"]|"")*"|[^,]*)(,|$)/g) ?? []).map((c) => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"')).filter((c, i, a) => i < a.length - 1 || c !== '');
  } finally {
    closeSync(fd);
  }
}

/** Run one source into the run folder. */
export async function runSource(s: Source, period: string | null, runDir: string): Promise<SourceResult> {
  if (s.kind === 'file') {
    const from = fillPath(s.path, period);
    let size: number;
    try {
      size = statSync(from).size;
    } catch {
      throw new Refused(`${s.name}: there is no file at ${from}.`, `${s.name}: the file ${path.basename(from)} was not found in the folder the job points to.`);
    }
    if (size > 200 * 1024 * 1024) throw new Refused(`${s.name}: ${from} is larger than 200 MB.`, `${s.name}: the file ${path.basename(from)} is larger than 200 MB.`);
    const file = `${s.name}${path.extname(from).toLowerCase()}`;
    copyFileSync(from, path.join(runDir, file));
    const isCsv = file.endsWith('.csv');
    return { name: s.name, kind: s.kind, file, rows: null, columns: isCsv ? headerOf(path.join(runDir, file)) : [] };
  }
  const file = `${s.name}.csv`;
  const query = fillPeriod(s.query, period);
  const out = path.join(runDir, file);
  const { rows, columns } = s.kind === 'postgres' ? await runPostgres(s, query, out) : await runSqlServer(s, query, out);
  return { name: s.name, kind: s.kind, file, rows, columns };
}
