// Local browser check only: stand-ins for Microsoft's identity service and for
// Claude, on one port, with Claude scripted to work through the month-end skill.
// Usage: FAKE_PORT=8799 FAKE_MAP=map.json FAKE_COMMENTARY=commentary.json npx tsx tests/dev-fake-outside.ts
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { outside, startOutside } from './fake-keyless.js';

const map = JSON.parse(readFileSync(process.env.FAKE_MAP!, 'utf8'));
const commentary = readFileSync(process.env.FAKE_COMMENTARY!, 'utf8');
const repoint = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll('02 2026 financials.xlsx', 'statements.xlsx').replaceAll('2026 budget.xlsx', 'plan.xlsx'));
const newMap = {
  ...repoint(map),
  actual: { file: 'actuals.csv', key_col: 'A', name_col: 'B', value_col: 'C', ytd_col: 'D' },
  budget: { file: 'budget.csv', key_col: 'A', name_col: 'B', value_col: 'C', ytd_col: 'D' },
};

outside.script = (turn, body) => {
  const period = String(body.messages[0].content).match(/Period: (\d{4}-\d{2})/)?.[1] ?? 'period';
  const deck = `${period} month-end review.pptx`;
  const steps = [
    { text: 'Looking at the layout of the pulled data.', tools: [{ name: 'run_script', input: { script: 'scripts/read_workbook.py', args: ['actuals.csv'] } }] },
    { tools: [{ name: 'write_run_file', input: { file: 'map.json', content: JSON.stringify(newMap, null, 1) } }] },
    { tools: [{ name: 'run_script', input: { script: 'scripts/analyze.py', args: ['map.json', '--out', 'analysis.json'] } }] },
    { tools: [{ name: 'read_run_file', input: { file: 'analysis.json' } }] },
    { tools: [{ name: 'write_run_file', input: { file: 'commentary.json', content: commentary } }] },
    { tools: [{ name: 'run_script', input: { script: 'scripts/build_deck.py', args: ['analysis.json', 'commentary.json', '--out', deck] } }] },
    { tools: [{ name: 'finish_run', input: { status: 'succeeded', outputs: [deck], save: ['map.json'] } }] },
  ];
  return steps[Math.min(turn, steps.length - 1)]!;
};

// startOutside picks its own port; put a fixed one in front so the check knows where to point.
const inner = await startOutside();
const port = Number(process.env.FAKE_PORT || 8799);
http
  .createServer((req, res) => {
    // What Claude was sent so far, for the check to read.
    if (req.url === '/__sent') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(outside.calls.map((c) => c.body)));
    const forward = http.request(inner.url + req.url, { method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    req.pipe(forward);
  })
  .listen(port, '127.0.0.1', () => console.log(`stand-ins for Microsoft and Claude on http://127.0.0.1:${port}`));
