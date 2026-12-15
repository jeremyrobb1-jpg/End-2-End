// A stand-in for the Anthropic and OpenAI APIs, used by the automated tests and by
// the local browser check. Nothing here is part of the deployed service.
import { unzipSync } from 'fflate';

interface FakeSkill {
  id: string;
  versions: { id: string; files: string[] }[];
}
export const fake = {
  keys: { anthropic: 'sk-ant-test-0000000000000000AAAA', openai: 'sk-test-0000000000000000000000BBBB' },
  models: { anthropic: ['claude-sonnet-5-5', 'claude-haiku-5-5'], openai: ['gpt-5.2', 'gpt-image-2'] },
  skills: { anthropic: new Map<string, FakeSkill>(), openai: new Map<string, FakeSkill>() },
  calls: [] as string[],
  answer: (_model: string, _prompt: string): string => 'Total is 42.',
  verdict: '{"verdict":"same","differences":[]}',
  down: false,
  systems: [] as string[],
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function uploaded(vendor: 'anthropic' | 'openai', init: RequestInit): Promise<string[]> {
  const form = init.body as FormData;
  if (vendor === 'anthropic') return (form.getAll('files[]') as File[]).map((f) => f.name).sort();
  const zip = form.get('files') as File;
  return Object.keys(unzipSync(new Uint8Array(await zip.arrayBuffer()))).sort();
}

export const fakeVendorFetch: typeof fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const vendor = url.hostname === 'api.anthropic.com' ? 'anthropic' : 'openai';
  const headers = new Headers(init.headers);
  const key = vendor === 'anthropic' ? headers.get('x-api-key') : headers.get('authorization')?.replace('Bearer ', '');
  const method = init.method ?? 'GET';
  const path = url.pathname.replace('/v1', '');
  fake.calls.push(`${vendor} ${method} ${path}`);
  if (fake.down) return json(503, { error: { message: 'overloaded' } });
  if (key !== fake.keys[vendor]) return json(401, { error: { message: 'invalid key' } });
  const skills = fake.skills[vendor];

  if (path === '/models') return json(200, { data: fake.models[vendor].map((id) => ({ id })) });
  if (path === '/skills' && method === 'POST') {
    const id = `skill_${vendor}_${skills.size + 1}`;
    skills.set(id, { id, versions: [{ id: 'v1', files: await uploaded(vendor, init) }] });
    return json(200, vendor === 'anthropic' ? { id, latest_version_id: 'v1' } : { id, latest_version: 'v1', default_version: 'v1' });
  }
  const one = path.match(/^\/skills\/([^/]+)(\/versions)?$/);
  if (one) {
    const skill = skills.get(one[1]!);
    if (!skill) return json(404, { error: { message: 'not found' } });
    if (one[2] && method === 'POST') {
      const v = `v${skill.versions.length + 1}`;
      skill.versions.push({ id: v, files: await uploaded(vendor, init) });
      return json(200, vendor === 'anthropic' ? { id: v, skill_id: skill.id, type: 'skill_version' } : { id: `sv_${v}`, version: v, skill_id: skill.id });
    }
    if (method === 'POST') return json(200, { id: skill.id });
    const latest = skill.versions.at(-1)!.id;
    return json(200, vendor === 'anthropic' ? { id: skill.id, latest_version_id: latest } : { id: skill.id, latest_version: latest });
  }
  if (path === '/messages' || path === '/responses') {
    const sent = JSON.parse(String(init.body)) as { model: string; system?: string; instructions?: string; messages?: { content: string }[]; input?: string };
    const system = sent.system ?? sent.instructions ?? '';
    const prompt = sent.messages?.[0]?.content ?? sent.input ?? '';
    if (!fake.models[vendor].includes(sent.model)) return json(404, { error: { message: 'no such model' } });
    fake.systems.push(system);
    const text = system.startsWith('You compare two answers') ? fake.verdict : fake.answer(sent.model, prompt);
    return json(200, vendor === 'anthropic' ? { content: [{ type: 'text', text }] } : { output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });
  }
  return json(404, { error: { message: `unhandled ${path}` } });
};

