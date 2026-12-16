// Vendor accounts, pushing published skills to the vendors' APIs, and
// noticing drift: when what a vendor holds is no longer what end2end pushed.
//
// No database transaction is ever held open across a call to a vendor.
import type { Session } from './auth.js';
import { type Db, audit, withOrgJob, withSystem, withTenant } from './db.js';
import { open, seal, secretsAvailable } from './secrets.js';
import { InputError, RefusedError } from './skills.js';
import { VENDOR_NAME, type Vendor, type VendorClient, VendorError, type VendorFile, vendorClient } from './vendors.js';

const context = (orgId: string, vendor: Vendor) => `vendor-key:${orgId}:${vendor}`;

function requireSecrets() {
  if (!secretsAvailable()) throw new RefusedError('This server has no encryption key configured, so vendor API keys cannot be stored.');
}

// ------------------------------------------------------------- accounts

export async function listVendorAccounts(db: Db) {
  const r = await db.query(
    `select vendor, key_hint, auto_deploy, auto_test_new, tracked_models, judge_model, seen_models, last_checked_at, last_error, updated_at
       from vendor_accounts order by vendor`,
  );
  return r.rows;
}

/** Stores an API key after proving it works. The key is never returned or logged again. */
export async function connectVendor(session: Session, vendor: Vendor, apiKeyInput: unknown): Promise<string[]> {
  requireSecrets();
  const apiKey = typeof apiKeyInput === 'string' ? apiKeyInput.trim() : '';
  if (apiKey.length < 20 || apiKey.length > 400 || /\s/.test(apiKey)) throw new InputError('That does not look like an API key.');
  await withTenant(session.userId, session.orgId, async (_db, role) => {
    if (role !== 'admin') throw new RefusedError('Only an admin can connect a vendor account.');
  });

  let models: string[];
  try {
    models = await vendorClient(vendor, apiKey).listModels();
  } catch (err) {
    if (err instanceof VendorError) throw new InputError(err.message);
    throw err;
  }

  await withTenant(session.userId, session.orgId, async (db) => {
    await db.query(
      `insert into vendor_accounts (org_id, vendor, key_ciphertext, key_hint, seen_models)
       values ($1, $2, $3, $4, $5)
       on conflict (org_id, vendor) do update
         set key_ciphertext = excluded.key_ciphertext, key_hint = excluded.key_hint, last_error = null, updated_at = now(),
             seen_models = (select array(select distinct unnest(vendor_accounts.seen_models || excluded.seen_models)))`,
      [session.orgId, vendor, seal(apiKey, context(session.orgId, vendor)), apiKey.slice(-4), models],
    );
    await audit(db, {
      orgId: session.orgId,
      actorUserId: session.userId,
      action: 'vendor.connected',
      targetType: 'vendor',
      targetId: vendor,
      source: 'web',
      detail: { vendor: VENDOR_NAME[vendor], key_ending: apiKey.slice(-4) },
    });
  });
  return models.sort();
}

export async function disconnectVendor(session: Session, vendor: Vendor): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (role !== 'admin') throw new RefusedError('Only an admin can disconnect a vendor account.');
    const gone = await db.query('delete from vendor_accounts where vendor = $1', [vendor]);
    if (!gone.rowCount) return false;
    await audit(db, {
      orgId: session.orgId,
      actorUserId: session.userId,
      action: 'vendor.disconnected',
      targetType: 'vendor',
      targetId: vendor,
      source: 'web',
      detail: { vendor: VENDOR_NAME[vendor] },
    });
    return true;
  });
}

export interface VendorSettings {
  autoDeploy?: unknown;
  autoTestNew?: unknown;
  trackedModels?: unknown;
  judgeModel?: unknown;
}

export async function updateVendorSettings(session: Session, vendor: Vendor, input: VendorSettings): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (role !== 'admin') throw new RefusedError('Only an admin can change vendor settings.');
    const current = (await db.query<{ seen_models: string[] }>('select seen_models from vendor_accounts where vendor = $1 for update', [vendor])).rows[0];
    if (!current) return false;
    const sets: string[] = [];
    const values: unknown[] = [vendor];
    const set = (col: string, v: unknown) => {
      values.push(v);
      sets.push(`${col} = $${values.length}`);
    };
    for (const [key, col] of [['autoDeploy', 'auto_deploy'], ['autoTestNew', 'auto_test_new']] as const) {
      if (input[key] !== undefined) {
        if (typeof input[key] !== 'boolean') throw new InputError('Choose on or off.');
        set(col, input[key]);
      }
    }
    if (input.trackedModels !== undefined) {
      const models = input.trackedModels;
      if (!Array.isArray(models) || models.length > 12 || models.some((m) => typeof m !== 'string' || !current.seen_models.includes(m))) {
        throw new InputError('Choose up to 12 models from the list this vendor offers.');
      }
      set('tracked_models', [...new Set(models as string[])]);
    }
    if (input.judgeModel !== undefined) {
      const judge = input.judgeModel === '' ? null : input.judgeModel;
      if (judge !== null && (typeof judge !== 'string' || !current.seen_models.includes(judge))) throw new InputError('Choose a judge model from the list.');
      set('judge_model', judge);
    }
    if (sets.length === 0) return true;
    await db.query(`update vendor_accounts set ${sets.join(', ')}, updated_at = now() where vendor = $1`, values);
    await audit(db, {
      orgId: session.orgId,
      actorUserId: session.userId,
      action: 'vendor.settings_changed',
      targetType: 'vendor',
      targetId: vendor,
      source: 'web',
      detail: { vendor: VENDOR_NAME[vendor] },
    });
    return true;
  });
}

/** For background work and request handlers alike: a ready client for one org's account, or null. */
export async function clientFor(orgId: string, vendor: Vendor): Promise<{ client: VendorClient; account: VendorAccount } | null> {
  if (!secretsAvailable()) return null;
  const account = await withOrgJob(orgId, async (db) => {
    const r = await db.query<VendorAccount & { key_ciphertext: string }>(
      'select vendor, key_ciphertext, auto_deploy, auto_test_new, tracked_models, judge_model, seen_models from vendor_accounts where vendor = $1',
      [vendor],
    );
    return r.rows[0];
  });
  if (!account) return null;
  const { key_ciphertext, ...rest } = account;
  return { client: vendorClient(vendor, open(key_ciphertext, context(orgId, vendor))), account: rest };
}

export interface VendorAccount {
  vendor: Vendor;
  auto_deploy: boolean;
  auto_test_new: boolean;
  tracked_models: string[];
  judge_model: string | null;
  seen_models: string[];
}

// ------------------------------------------------------------ deploying

interface Published {
  name: string;
  version: number;
  files: VendorFile[];
  existing: { vendor_skill_id: string } | undefined;
}

async function loadPublished(db: Db, skillId: string, vendor: Vendor): Promise<Published | null | 'unpublished'> {
  const skill = (await db.query<{ name: string; published_version: number | null }>('select name, published_version from skills where id = $1', [skillId])).rows[0];
  if (!skill) return null;
  if (!skill.published_version) return 'unpublished';
  const files = await db.query<{ path: string; content: Buffer }>(
    `select f.path, b.content
       from versions v
       join version_files f on f.version_id = v.id
       join blobs b on b.org_id = f.org_id and b.sha256 = f.sha256
      where v.skill_id = $1 and v.number = $2 order by f.path`,
    [skillId, skill.published_version],
  );
  const existing = (await db.query<{ vendor_skill_id: string }>('select vendor_skill_id from deployments where skill_id = $1 and vendor = $2', [skillId, vendor]))
    .rows[0];
  return {
    name: skill.name,
    version: skill.published_version,
    files: files.rows.map((f) => ({ path: f.path, content: new Uint8Array(f.content) })),
    existing,
  };
}

/**
 * Push a skill's published version to one vendor. `actor` is the person who
 * clicked Deploy, or null when it follows an approval automatically.
 */
export async function deploySkill(orgId: string, actor: string | null, skillId: string, vendor: Vendor): Promise<{ version: number } | null> {
  const ready = await clientFor(orgId, vendor);
  if (!ready) throw new RefusedError(`Connect ${VENDOR_NAME[vendor]} on the Vendors page first.`);
  const published = await withOrgJob(orgId, (db) => loadPublished(db, skillId, vendor));
  if (published === null) return null;
  if (published === 'unpublished') throw new RefusedError('Nothing is published for this skill yet. Approve a version first.');
  // A copy at the vendor is open to everyone in that workspace, where end2end cannot check who runs it.
  const limited = await withOrgJob(orgId, async (db) => (await db.query<{ name: string }>(`select name from skills where id = $1 and run_access = 'restricted'`, [skillId])).rows[0]);
  if (limited) throw new RefusedError(`${limited.name} is limited to chosen groups and people. A copy deployed to ${VENDOR_NAME[vendor]} would be open to everyone in that workspace. Use the live link instead: it checks each person.`);

  let vendorSkillId = published.existing?.vendor_skill_id;
  let vendorVersion: string;
  try {
    if (vendorSkillId) {
      try {
        vendorVersion = (await ready.client.createVersion(vendorSkillId, published.name, published.files)).version;
      } catch (err) {
        // Deleted at the vendor since we last pushed: start again as a new skill there.
        if (!(err instanceof VendorError) || err.status !== 404) throw err;
        const made = await ready.client.createSkill(published.name, published.files);
        vendorSkillId = made.skillId;
        vendorVersion = made.version;
      }
    } else {
      const made = await ready.client.createSkill(published.name, published.files);
      vendorSkillId = made.skillId;
      vendorVersion = made.version;
    }
  } catch (err) {
    const message = err instanceof VendorError ? err.message : 'The deploy failed unexpectedly.';
    if (!(err instanceof VendorError)) console.error(err);
    await withOrgJob(orgId, async (db) => {
      await db.query("update deployments set state = 'error', detail = $3, checked_at = now() where skill_id = $1 and vendor = $2", [skillId, vendor, message]);
      await audit(db, {
        orgId,
        actorUserId: actor,
        action: 'skill.deploy_failed',
        targetType: 'skill',
        targetId: skillId,
        source: actor ? 'web' : 'system',
        detail: { skill: published.name, vendor: VENDOR_NAME[vendor], reason: message },
      });
    });
    throw new RefusedError(message);
  }

  await withOrgJob(orgId, async (db) => {
    await db.query(
      `insert into deployments (org_id, skill_id, vendor, vendor_skill_id, deployed_version, vendor_version, state, detail, deployed_at, checked_at)
       values ($1, $2, $3, $4, $5, $6, 'in_sync', '', now(), now())
       on conflict (skill_id, vendor) do update
         set vendor_skill_id = excluded.vendor_skill_id, deployed_version = excluded.deployed_version, vendor_version = excluded.vendor_version,
             state = 'in_sync', detail = '', deployed_at = now(), checked_at = now()`,
      [orgId, skillId, vendor, vendorSkillId, published.version, vendorVersion],
    );
    await audit(db, {
      orgId,
      actorUserId: actor,
      action: 'skill.deployed',
      targetType: 'skill',
      targetId: skillId,
      source: actor ? 'web' : 'system',
      detail: { skill: published.name, version: published.version, vendor: VENDOR_NAME[vendor] },
    });
  });
  return { version: published.version };
}

/** After an approval: push to every vendor this org has set to deploy automatically. Never throws. */
export async function deployAfterApproval(orgId: string, skillId: string): Promise<void> {
  try {
    const vendors = await withOrgJob(orgId, async (db) =>
      (await db.query<{ vendor: Vendor }>('select vendor from vendor_accounts where auto_deploy')).rows.map((r) => r.vendor),
    );
    for (const vendor of vendors) {
      await deploySkill(orgId, null, skillId, vendor).catch(() => {});
    }
  } catch (err) {
    console.error(err);
  }
}

export async function deploymentsForSkill(db: Db, skillId: string) {
  const r = await db.query(
    `select d.vendor, d.deployed_version, d.state, d.detail, d.deployed_at, d.checked_at,
            (select published_version from skills s where s.id = d.skill_id) as published_version
       from deployments d where d.skill_id = $1 order by d.vendor`,
    [skillId],
  );
  return r.rows;
}

/** Deployments that need a person: changed or deleted at the vendor, failed, or behind the published version. */
export async function deploymentsNeedingAttention(db: Db) {
  const r = await db.query(
    `select d.skill_id, s.name, d.vendor, d.state, d.detail, d.deployed_version, s.published_version, d.checked_at
       from deployments d join skills s on s.id = d.skill_id
      where d.state <> 'in_sync' or d.deployed_version <> s.published_version
      order by s.name, d.vendor`,
  );
  return r.rows;
}

// ---------------------------------------------------------------- drift

/** Compare every deployment of one org with what the vendor holds now. Returns how many changed state. */
export async function checkDrift(orgId: string): Promise<number> {
  const deployments = await withOrgJob(orgId, async (db) =>
    (
      await db.query<{ skill_id: string; vendor: Vendor; vendor_skill_id: string; vendor_version: string; state: string; name: string }>(
        `select d.skill_id, d.vendor, d.vendor_skill_id, d.vendor_version, d.state, s.name
           from deployments d join skills s on s.id = d.skill_id`,
      )
    ).rows,
  );
  let changed = 0;
  const clients = new Map<Vendor, VendorClient | null>();
  for (const d of deployments) {
    if (!clients.has(d.vendor)) clients.set(d.vendor, (await clientFor(orgId, d.vendor))?.client ?? null);
    const client = clients.get(d.vendor);
    if (!client) continue;
    let state: string;
    let detail = '';
    try {
      const latest = await client.latestVersion(d.vendor_skill_id);
      if (latest === null) {
        state = 'missing';
        detail = `This skill was deleted at ${VENDOR_NAME[d.vendor]}.`;
      } else if (latest !== d.vendor_version) {
        state = 'drifted';
        detail = `Someone changed this skill at ${VENDOR_NAME[d.vendor]} outside end2end. What is there now was not reviewed here.`;
      } else {
        state = 'in_sync';
      }
    } catch (err) {
      // A vendor outage is not drift. Leave the state alone and try again next time.
      if (!(err instanceof VendorError)) console.error(err);
      continue;
    }
    await withOrgJob(orgId, async (db) => {
      await db.query('update deployments set state = $3, detail = $4, checked_at = now() where skill_id = $1 and vendor = $2', [d.skill_id, d.vendor, state, detail]);
      if (state !== d.state && state !== 'in_sync') {
        changed += 1;
        await audit(db, {
          orgId,
          actorUserId: null,
          action: 'skill.drift_detected',
          targetType: 'skill',
          targetId: d.skill_id,
          source: 'system',
          detail: { skill: d.name, vendor: VENDOR_NAME[d.vendor], state },
        });
      }
    });
  }
  return changed;
}

/** Every org that has at least one vendor account, for the background checker. */
export async function orgsWithVendors(): Promise<{ org_id: string; vendor: Vendor }[]> {
  return withSystem(async (db) => (await db.query<{ org_id: string; vendor: Vendor }>('select org_id, vendor from vendor_accounts')).rows);
}
