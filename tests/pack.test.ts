// A pack: one archive holding several skills. The browser splits it into one import per skill.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { splitPack } from '../src/web/upload.js';

const md = (name: string) => strToU8(`---\nname: ${name}\ndescription: Does ${name}.\n---\nBody.\n`);

test('a pack becomes one package per skill folder, and files outside every skill are left out and named', () => {
  const pack = zipSync({
    'skills/finding-writer/SKILL.md': md('finding-writer'),
    'skills/finding-writer/references/scale.md': strToU8('scale'),
    'skills/finding-writer/examples/nested/SKILL.md': strToU8('an example file, not a second skill'),
    'skills/board-translator/SKILL.md': md('board-translator'),
    'sample-reports/one.pdf': new Uint8Array([1, 2, 3]),
    'README.md': strToU8('read me'),
    '__MACOSX/skills/._junk': new Uint8Array([0]),
  });
  const out = splitPack({ label: 'pack.zip', archive: pack });
  assert.deepEqual(out.map((p) => p.label).sort(), ['pack.zip, board-translator', 'pack.zip, finding-writer']);
  const byName = Object.fromEntries(out.map((p) => [p.label.split(', ')[1], Object.keys(unzipSync(p.archive)).sort()]));
  assert.deepEqual(byName['finding-writer'], ['finding-writer/SKILL.md', 'finding-writer/examples/nested/SKILL.md', 'finding-writer/references/scale.md']);
  assert.deepEqual(byName['board-translator'], ['board-translator/SKILL.md']);
  assert.deepEqual(out.flatMap((p) => p.leftOut ?? []).sort(), ['README.md', 'sample-reports/one.pdf']);
});

test('a single skill, with or without a wrapping folder, is passed through untouched', () => {
  for (const tree of [{ 'SKILL.md': md('solo') }, { 'solo/SKILL.md': md('solo'), 'solo/scripts/run.py': strToU8('print(1)') }]) {
    const archive = zipSync(tree);
    const out = splitPack({ label: 'solo.zip', archive });
    assert.equal(out.length, 1);
    assert.equal(out[0]!.archive, archive);
  }
  const junk = new Uint8Array([1, 2, 3, 4]);
  assert.equal(splitPack({ label: 'junk.zip', archive: junk })[0]!.archive, junk, 'an unreadable file is left for the server to refuse');
});

test('front matter the chat apps accept is accepted here too: an unquoted description with a colon in it', async () => {
  const { readSkillMeta, ImportError } = await import('../src/server/archive.js');
  const skill = (front: string) => [{ path: 'SKILL.md', content: strToU8(`---\n${front}\n---\nBody.\n`) }];
  assert.deepEqual(readSkillMeta(skill('name: agent-check\ndescription: Assess an agent for assurance: inventory, approval and logging. Use when asked "is this safe".')), {
    name: 'agent-check',
    description: 'Assess an agent for assurance: inventory, approval and logging. Use when asked "is this safe".',
  });
  assert.deepEqual(readSkillMeta(skill('name: quoted\ndescription: "Strict YAML still works: like this."')), { name: 'quoted', description: 'Strict YAML still works: like this.' });
  assert.throws(() => readSkillMeta(skill('name: broken\ndescription: one: two\n  - and a list that makes no sense: here')), ImportError);
  assert.throws(() => readSkillMeta(skill('description: no name: at all')), /name in SKILL\.md/);
});
