// Local browser check only: the built server, with the vendors replaced by the fake.
// Usage: DATABASE_URL=... SECRETS_KEY=... PORT=8787 npx tsx tests/dev-fake-server.ts
import { fakeVendorFetch } from './fake-vendors.js';

const { setVendorFetch } = await import('../dist/server/vendors.js');
setVendorFetch(fakeVendorFetch);
const { migrate } = await import('../dist/server/migrate.js');
await migrate();
await import('../dist/server/index.js');

// Levers for the browser check, since the fake lives inside this process:
//   SIGUSR1: the vendor "releases" claude-sonnet-6.   SIGUSR2: someone edits the first Claude skill by hand.
const { fake } = await import('./fake-vendors.js');
const byModel = (model: string) => (model === 'claude-haiku-5-5' ? 'The total is 41, before accruals.' : model === 'claude-sonnet-6' ? 'Total: forty-two.' : 'Total is 42.');
// Agents ask three kinds of thing; each gets a recognizable stand-in answer, after a short pause so the page can show it working.
fake.answer = (model, prompt) =>
  prompt.includes('Write your')
    ? 'Done\n- Flash report: revenue up 11% against budget.\n\nNext\n- Flash report (daily)\n\nBlocked\n- Nothing'
    : prompt.includes('Person:')
      ? 'I finished the flash report. Revenue is up 11% against budget; warranty cost is the item to watch.'
      : prompt.includes('Your task:')
        ? `Result for "${prompt.match(/Your task: (.*)/)?.[1] ?? 'the task'}": revenue is up 11% against budget.`
        : byModel(model);
fake.verdict = '{"verdict":"changed","differences":["The new answer gives 41 where the golden answer gives 42."]}';
process.on('SIGUSR1', () => fake.models.anthropic.push('claude-sonnet-6'));
process.on('SIGUSR2', () => [...fake.skills.anthropic.values()][0]?.versions.push({ id: 'edited-by-hand', files: [] }));
