// The background checker: every few hours, for every organization with a
// vendor account, look for drift and for newly released models. Runs inside
// the web service, which is why that service must be always-on.
import { agentTick } from './agents.js';
import { checkDrift, orgsWithVendors } from './deploy.js';
import { checkForNewModels } from './evals.js';

const EVERY_MS = 6 * 60 * 60 * 1000;
const FIRST_MS = 2 * 60 * 1000;

let running = false;

export async function runChecksOnce(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const accounts = await orgsWithVendors();
    const orgs = [...new Set(accounts.map((a) => a.org_id))];
    for (const orgId of orgs) {
      await checkDrift(orgId).catch((err) => console.error('drift check failed', err));
    }
    for (const a of accounts) {
      await checkForNewModels(a.org_id, a.vendor).catch((err) => console.error('model check failed', err));
    }
  } catch (err) {
    console.error('background check failed', err);
  } finally {
    running = false;
  }
}

export function startScheduler(): void {
  setTimeout(() => void runChecksOnce(), FIRST_MS).unref();
  setInterval(() => void runChecksOnce(), EVERY_MS).unref();
  // Agents: once a minute, run the tasks that are due and write the standups that have come due.
  setInterval(() => void agentTick(), 60 * 1000).unref();
}
