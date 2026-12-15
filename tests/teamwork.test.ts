// Joining and leaving, teams, several organizations, connections, and auditor exports.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { freshDatabase } from './helpers.js';

const pool = await freshDatabase();
const { createApp } = await import('../src/server/app.js');
const { resetThrottleForTests } = await import('../src/server/auth.js');
const app = createApp();
after(() => pool.end());

const pw = () => randomBytes(12).toString('base64url');
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
const send = (who: string, method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { cookie: who, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const get = (who: string, path: string) => send(who, 'GET', path);
const body = async (res: Response) => res.json();
const importSkill = (who: string, name: string, extra: Record<string, Uint8Array> = {}) =>
  app.request('/api/skills/import', {
    method: 'POST',
    headers: { cookie: who, 'content-type': 'application/zip' },
    body: zipSync({ 'SKILL.md': strToU8(`---\nname: ${name}\ndescription: Does ${name}.\n---\nBody.\n`), ...extra }),
  });

const adminPw = pw();
let admin = '';
let adminId = '';

test('setup', async () => {
  admin = cookieOf(await send('', 'POST', '/api/auth/setup', { orgName: 'Acme', name: 'Ada Admin', email: 'ada@acme.test', password: adminPw }));
  adminId = (await body(await get(admin, '/api/me'))).user.id;
  resetThrottleForTests();
});

// ---------------------------------------------------- joining and leaving

let financeTeam = '';
let rae = '';
let raeId = '';
const raeStart = pw();
const raeOwn = pw();

test('an admin creates teams; names must be unique', async () => {
  financeTeam = (await body(await send(admin, 'POST', '/api/teams', { name: 'Finance' }))).id;
  assert.equal((await send(admin, 'POST', '/api/teams', { name: 'finance' })).status, 403);
  assert.equal((await send(admin, 'POST', '/api/teams', { name: '  ' })).status, 400);
  const { teams } = await body(await get(admin, '/api/teams'));
  assert.deepEqual(teams.map((t: { name: string }) => t.name), ['Finance']);
});

test('a new member is placed in their teams and must replace the starting password before anything else', async () => {
  const added = await send(admin, 'POST', '/api/members', { name: 'Rae Reviewer', email: 'rae@acme.test', role: 'maintainer', password: raeStart, teamIds: [financeTeam] });
  assert.equal(added.status, 201);
  const info = await body(added);
  assert.equal(info.existingAccount, false);
  raeId = info.id;

  rae = cookieOf(await send('', 'POST', '/api/auth/login', { email: 'rae@acme.test', password: raeStart }));
  assert.equal((await body(await get(rae, '/api/auth/state'))).mustChangePassword, true);
  for (const path of ['/api/skills', '/api/members', '/api/activity', '/api/reviews']) {
    const res = await get(rae, path);
    assert.equal(res.status, 403, path);
    assert.equal((await body(res)).code, 'password_change_required');
  }
  assert.equal((await importSkill(rae, 'sneaky')).status, 403);

  assert.equal((await send(rae, 'POST', '/api/auth/password', { current: 'wrong-guess-123', next: raeOwn })).status, 401);
  assert.equal((await send(rae, 'POST', '/api/auth/password', { current: raeStart, next: 'short' })).status, 400);
  assert.equal((await send(rae, 'POST', '/api/auth/password', { current: raeStart, next: raeStart })).status, 400);
  assert.equal((await send(rae, 'POST', '/api/auth/password', { current: raeStart, next: raeOwn })).status, 200);

  assert.equal((await body(await get(rae, '/api/auth/state'))).mustChangePassword, false);
  assert.equal((await get(rae, '/api/skills')).status, 200);
  assert.equal((await send('', 'POST', '/api/auth/login', { email: 'rae@acme.test', password: raeStart })).status, 401);
  const { members } = await body(await get(admin, '/api/members'));
  assert.deepEqual(members.find((m: { id: string }) => m.id === raeId).team_ids, [financeTeam]);
});

test('changing a password signs out the person\'s other devices', async () => {
  const other = cookieOf(await send('', 'POST', '/api/auth/login', { email: 'rae@acme.test', password: raeOwn }));
  const newer = pw();
  assert.equal((await send(rae, 'POST', '/api/auth/password', { current: raeOwn, next: newer })).status, 200);
  assert.equal((await get(other, '/api/me')).status, 401);
  assert.equal((await get(rae, '/api/me')).status, 200);
});

test('team membership can be changed, only with people in the organization', async () => {
  assert.equal((await send(admin, 'PATCH', `/api/teams/${financeTeam}`, { memberIds: [raeId, adminId], name: 'Finance Ops' })).status, 200);
  assert.equal((await send(admin, 'PATCH', `/api/teams/${financeTeam}`, { memberIds: ['00000000-0000-4000-8000-000000000000'] })).status, 400);
  assert.equal((await send(rae, 'PATCH', `/api/teams/${financeTeam}`, { name: 'Mine' })).status, 403);
  const team = (await body(await get(admin, '/api/teams'))).teams[0];
  assert.equal(team.name, 'Finance Ops');
  assert.deepEqual([...team.member_ids].sort(), [raeId, adminId].sort());
});

let closeSkill = '';

test('when someone leaves, their skills pass to a named owner and they are out of every team', async () => {
  closeSkill = (await body(await importSkill(rae, 'month-end-close'))).skillId;
  await importSkill(rae, 'variance-notes');
  let { members } = await body(await get(admin, '/api/members'));
  assert.equal(members.find((m: { id: string }) => m.id === raeId).owned_skills, 2);

  assert.equal((await send(admin, 'DELETE', `/api/members/${raeId}`, { transferTo: raeId })).status, 400);
  assert.equal((await send(admin, 'DELETE', `/api/members/${raeId}`, { transferTo: '00000000-0000-4000-8000-000000000000' })).status, 400);
  assert.equal((await send(admin, 'DELETE', `/api/members/${raeId}`, { transferTo: adminId })).status, 200);

  assert.equal((await get(rae, '/api/me')).status, 401);
  ({ members } = await body(await get(admin, '/api/members')));
  assert.equal(members.length, 1);
  assert.equal(members[0].owned_skills, 2);
  const { skills } = await body(await get(admin, '/api/skills'));
  assert.ok(skills.every((s: { owner: string }) => s.owner === 'Ada Admin'));
  assert.deepEqual((await body(await get(admin, '/api/teams'))).teams[0].member_ids, [adminId]);
  const { events } = await body(await get(admin, '/api/activity?q=member.removed'));
  assert.equal(events[0].detail.skills_owned, 2);
  assert.equal(events[0].detail.new_owner, 'Ada Admin');
});

// ------------------------------------------------- several organizations

let clientOrg = '';
let acmeOrg = '';

test('a person can start a second organization and is switched into it, with nothing carried over', async () => {
  acmeOrg = (await body(await get(admin, '/api/me'))).org.id;
  const created = await send(admin, 'POST', '/api/orgs', { name: 'Client: Birch Co' });
  assert.equal(created.status, 201);
  clientOrg = (await body(created)).id;

  const me = await body(await get(admin, '/api/me'));
  assert.equal(me.org.id, clientOrg);
  assert.equal(me.org.name, 'Client: Birch Co');
  assert.equal(me.role, 'admin');
  assert.deepEqual((await body(await get(admin, '/api/skills'))).skills, []);
  assert.deepEqual((await body(await get(admin, '/api/teams'))).teams, []);
  assert.equal((await body(await get(admin, '/api/members'))).members.length, 1);
  assert.equal((await get(admin, `/api/skills/${closeSkill}`)).status, 404);

  const { orgs, current } = await body(await get(admin, '/api/orgs'));
  assert.deepEqual(orgs.map((o: { name: string }) => o.name), ['Acme', 'Client: Birch Co']);
  assert.equal(current, clientOrg);
});

test('switching organizations changes what every request sees, and is refused for non-members', async () => {
  await importSkill(admin, 'birch-reporting');
  assert.equal((await send(admin, 'POST', '/api/orgs/switch', { orgId: acmeOrg })).status, 200);
  const names = (await body(await get(admin, '/api/skills'))).skills.map((s: { name: string }) => s.name);
  assert.deepEqual(names, ['month-end-close', 'variance-notes']);
  assert.equal((await send(admin, 'POST', '/api/orgs/switch', { orgId: '00000000-0000-4000-8000-000000000000' })).status, 403);
  assert.equal((await body(await get(admin, '/api/me'))).org.id, acmeOrg);
});

test('sign-in returns to the organization last used', async () => {
  await send(admin, 'POST', '/api/orgs/switch', { orgId: clientOrg });
  const again = cookieOf(await send('', 'POST', '/api/auth/login', { email: 'ada@acme.test', password: adminPw }));
  assert.equal((await body(await get(again, '/api/me'))).org.id, clientOrg);
  await send(admin, 'POST', '/api/orgs/switch', { orgId: acmeOrg });
});

test('someone with an existing account joins a second organization without a new password', async () => {
  // Cal is a consultant created in the client org, then added to Acme.
  await send(admin, 'POST', '/api/orgs/switch', { orgId: clientOrg });
  const calStart = pw();
  const calOwn = pw();
  await send(admin, 'POST', '/api/members', { name: 'Cal Consultant', email: 'cal@firm.test', role: 'contributor', password: calStart });
  const cal = cookieOf(await send('', 'POST', '/api/auth/login', { email: 'cal@firm.test', password: calStart }));
  await send(cal, 'POST', '/api/auth/password', { current: calStart, next: calOwn });

  await send(admin, 'POST', '/api/orgs/switch', { orgId: acmeOrg });
  const joined = await send(admin, 'POST', '/api/members', { name: 'Ignored', email: 'cal@firm.test', role: 'viewer' });
  assert.equal(joined.status, 201);
  assert.equal((await body(joined)).existingAccount, true);
  assert.equal((await send(admin, 'POST', '/api/members', { name: 'Again', email: 'cal@firm.test', role: 'viewer' })).status, 403);

  assert.equal((await send('', 'POST', '/api/auth/login', { email: 'cal@firm.test', password: calOwn })).status, 200); // password untouched
  assert.equal((await body(await get(cal, '/api/orgs'))).orgs.length, 2);
  assert.equal((await body(await get(cal, '/api/me'))).role, 'contributor');
  await send(cal, 'POST', '/api/orgs/switch', { orgId: acmeOrg });
  assert.equal((await body(await get(cal, '/api/me'))).role, 'viewer'); // a different role in each organization
  assert.equal((await importSkill(cal, 'not-allowed-here')).status, 403);

  // Removing Cal from Acme leaves the client organization and the account intact.
  const calId = (await body(await get(cal, '/api/me'))).user.id;
  assert.equal((await send(admin, 'DELETE', `/api/members/${calId}`, {})).status, 200);
  assert.equal((await get(cal, '/api/me')).status, 401); // that session was pointed at Acme
  const back = cookieOf(await send('', 'POST', '/api/auth/login', { email: 'cal@firm.test', password: calOwn }));
  assert.equal((await body(await get(back, '/api/me'))).org.id, clientOrg);
});

// ---------------------------------------------------------- connections

test('connections are described once and attached to the skills that need them', async () => {
  const erp = (await body(await send(admin, 'POST', '/api/catalog/connections', { name: 'ERP', address: 'https://erp.example.com/mcp', notes: 'Read-only role.' }))).id;
  const wh = (await body(await send(admin, 'POST', '/api/catalog/connections', { name: 'Warehouse', notes: 'Ask data team for access.' }))).id;
  assert.equal((await send(admin, 'POST', '/api/catalog/connections', { name: 'erp' })).status, 403);
  assert.equal((await send(admin, 'POST', '/api/catalog/connections', { name: 'Bad', address: 'http://plain.example.com' })).status, 400);
  assert.equal((await send(admin, 'POST', '/api/catalog/connections', { name: '' })).status, 400);

  assert.equal((await send(admin, 'PUT', `/api/skills/${closeSkill}/connections`, { connectionIds: [erp, wh] })).status, 200);
  assert.equal((await send(admin, 'PUT', `/api/skills/${closeSkill}/connections`, { connectionIds: ['00000000-0000-4000-8000-000000000000'] })).status, 400);
  const detail = await body(await get(admin, `/api/skills/${closeSkill}`));
  assert.deepEqual(detail.connections.map((c: { name: string }) => c.name), ['ERP', 'Warehouse']);
  assert.equal(detail.connections[0].address, 'https://erp.example.com/mcp');

  assert.equal((await send(admin, 'PATCH', `/api/catalog/connections/${erp}`, { notes: 'Read-only role. Ask IT.' })).status, 200);
  const catalog = (await body(await get(admin, '/api/catalog/connections'))).connections;
  assert.deepEqual(catalog.map((c: { name: string; skills: number }) => [c.name, c.skills]), [['ERP', 1], ['Warehouse', 0 + 1]]);

  assert.equal((await send(admin, 'DELETE', `/api/catalog/connections/${wh}`, {})).status, 200);
  assert.deepEqual((await body(await get(admin, `/api/skills/${closeSkill}`))).connections.map((c: { name: string }) => c.name), ['ERP']);

  // Not visible from the other organization.
  await send(admin, 'POST', '/api/orgs/switch', { orgId: clientOrg });
  assert.deepEqual((await body(await get(admin, '/api/catalog/connections'))).connections, []);
  assert.equal((await send(admin, 'PATCH', `/api/catalog/connections/${erp}`, { name: 'Hijack' })).status, 404);
  await send(admin, 'POST', '/api/orgs/switch', { orgId: acmeOrg });
});

// ----------------------------------------------------- auditor evidence

function parseCsv(textIn: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let quoted = false;
  const s = textIn.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\r') { /* skip */ }
    else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += ch;
  }
  return rows;
}

test('the activity log filters by text, source and date', async () => {
  const all = (await body(await get(admin, '/api/activity?limit=500'))).events;
  assert.ok(all.length > 10);
  const imports = (await body(await get(admin, '/api/activity?q=skill.imported'))).events;
  assert.ok(imports.length >= 2 && imports.every((e: { action: string }) => e.action === 'skill.imported'));
  assert.equal((await body(await get(admin, '/api/activity?source=mcp'))).events.length, 0);
  assert.equal((await body(await get(admin, '/api/activity?to=2000-01-01'))).events.length, 0);
  const today = new Date().toISOString().slice(0, 10);
  assert.equal((await body(await get(admin, `/api/activity?from=${today}&to=${today}&limit=500`))).events.length, all.length);
});

test('an admin exports the activity log as CSV; cells that look like formulas are defused', async () => {
  await send(admin, 'POST', '/api/teams', { name: '=HYPERLINK("http://evil.test","x")' });
  const res = await get(admin, '/api/activity/export');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type')!, /text\/csv/);
  assert.match(res.headers.get('content-disposition')!, /end2end-activity\.csv/);
  const rows = parseCsv(await res.text());
  assert.deepEqual(rows[0], ['Event', 'When (UTC)', 'Who', 'Action', 'Through', 'Target type', 'Target id', 'Detail']);
  assert.ok(rows.length > 10);
  assert.ok(rows.every((r) => r.length === 8));
  assert.ok(rows.flat().every((c) => !/^[=+\-@]/.test(c)), 'no cell may start with a formula character');
  assert.ok(rows.some((r) => r[7]!.includes('HYPERLINK')));

  const { events } = await body(await get(admin, '/api/activity?q=audit.exported'));
  assert.equal(events.length, 1);
});

test('only an admin can export, and another organization\'s export holds none of this', async () => {
  const start = pw();
  await send(admin, 'POST', '/api/members', { name: 'Mo Maintainer', email: 'mo@acme.test', role: 'maintainer', password: start });
  const mo = cookieOf(await send('', 'POST', '/api/auth/login', { email: 'mo@acme.test', password: start }));
  await send(mo, 'POST', '/api/auth/password', { current: start, next: pw() });
  assert.equal((await get(mo, '/api/activity/export')).status, 403);

  await send(admin, 'POST', '/api/orgs/switch', { orgId: clientOrg });
  const other = await (await get(admin, '/api/activity/export')).text();
  assert.ok(!other.includes('month-end-close'));
  assert.ok(other.includes('birch-reporting'));
  await send(admin, 'POST', '/api/orgs/switch', { orgId: acmeOrg });
});

test('a skill\'s review trail ties each decision to a fingerprint of the exact files', async () => {
  await send(admin, 'PATCH', '/api/org', { requireSecondApprover: false });
  await send(admin, 'POST', `/api/skills/${closeSkill}/versions/1/approve`, { note: 'Checked against policy.' });
  await importSkill(admin, 'month-end-close', { 'scripts/a.py': strToU8('print(1)\n') });
  await send(admin, 'POST', `/api/skills/${closeSkill}/versions/2/reject`, { note: 'Not needed.' });

  const res = await get(admin, `/api/skills/${closeSkill}/trail`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition')!, /month-end-close-review-trail\.csv/);
  const rows = parseCsv(await res.text());
  assert.equal(rows.length, 3);
  const col = (name: string) => rows[0]!.indexOf(name);
  const v1 = rows[1]!;
  const v2 = rows[2]!;
  assert.equal(v1[col('State')], 'published');
  assert.equal(v1[col('Proposed by')], ''); // Rae left the organization
  assert.equal(v1[col('Reviewed by')], 'Ada Admin');
  assert.equal(v1[col('Review note')], 'Checked against policy.');
  assert.equal(v2[col('State')], 'rejected');
  assert.equal(v2[col('Review note')], 'Not needed.');

  // The fingerprint is reproducible from the files alone.
  const skillMd = strToU8('---\nname: month-end-close\ndescription: Does month-end-close.\n---\nBody.\n');
  const expected = createHash('sha256').update(`SKILL.md\0${createHash('sha256').update(skillMd).digest('hex')}\n`).digest('hex');
  assert.equal(v1[col('Content fingerprint (SHA-256)')], expected);
  assert.notEqual(v2[col('Content fingerprint (SHA-256)')], expected);
  assert.equal((await get(admin, '/api/skills/00000000-0000-4000-8000-000000000000/trail')).status, 404);
});
