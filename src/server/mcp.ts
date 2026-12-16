// The tools an assistant gets once a person has connected it. Each call runs
// as that person inside their org, under the same row-level security and the
// same role rules as the web app. Nothing here can publish.
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { connectionsForSkill } from './connections.js';
import { withTenant } from './db.js';
import { InputError, RefusedError, getFile, getSkill, listSkills, proposeEdit, recordRead, skillIdByName } from './skills.js';

const json = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
const failed = (message: string): CallToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

/** Expected refusals become readable tool errors; anything else is logged and kept vague. */
async function guarded(run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof InputError || err instanceof RefusedError) return failed(err.message);
    console.error(err);
    return failed('Something went wrong on the server.');
  }
}

const skillName = z.string().describe('The skill name, for example "month-end-close".');
const versionArg = z.number().int().positive().optional().describe('A version number. Leave out for the published version.');
import { canRead, canRun, recordRefusal, refusal } from './access.js';

export function buildMcpServer(auth: AuthInfo, publicUrl: string): McpServer {
  const userId = String(auth.extra?.userId);
  const orgId = String(auth.extra?.orgId);
  const ctx = { orgId, userId, source: 'mcp' as const, via: String(auth.extra?.clientName ?? 'An assistant') };

  const server = new McpServer(
    { name: 'end2end', version: '0.1.0' },
    {
      instructions:
        'end2end is this organization\'s library of AI skills. Use list_skills to find a skill, get_skill to read its instructions, ' +
        'and read_file for its other files. propose_change never publishes: it stores a new version that a person must review and approve in end2end.',
    },
  );

  server.registerTool(
    'list_skills',
    {
      title: 'List skills',
      description: 'List the skills in the library with their description, status, tags, owner, published version, and whether this person is allowed to run each one. Optionally filter.',
      inputSchema: {
        query: z.string().optional().describe('Words to look for in the name, description, tags or owner.'),
        status: z.enum(['active', 'draft', 'deprecated']).optional(),
        tag: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    ({ query, status, tag }) =>
      guarded(async () => {
        const all = await withTenant(userId, orgId, (db) => listSkills(db));
        const words = (query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
        const skills = all
          .filter((s) => (!status || s.status === status) && (!tag || s.tags.includes(tag)))
          .filter((s) => {
            const hay = `${s.name} ${s.description} ${s.tags.join(' ')} ${s.owner ?? ''}`.toLowerCase();
            return words.every((w) => hay.includes(w));
          })
          .map((s) => ({
            name: s.name,
            description: s.description,
            status: s.status,
            tags: s.tags,
            owner: s.owner,
            published_version: s.published_version,
            versions_awaiting_review: s.pending,
            you_can_run: s.can_run,
            limited_to: s.run_access === 'restricted' ? [...s.run_teams.map((t: string) => `${t} (group)`), ...(s.run_people ? [`${s.run_people} named ${s.run_people === 1 ? 'person' : 'people'}`] : [])] : null,
          }));
        return json({ skills });
      }),
  );

  server.registerTool(
    'get_skill',
    {
      title: 'Read a skill',
      description: 'Read one skill: its details, the list of files in it, and the full text of its SKILL.md.',
      inputSchema: { name: skillName, version: versionArg },
      annotations: { readOnlyHint: true },
    },
    ({ name, version }) =>
      guarded(() =>
        withTenant(userId, orgId, async (db) => {
          const id = await skillIdByName(db, name);
          const detail = id ? await getSkill(db, id, version) : null;
          if (!id || !detail) return failed(`There is no skill named ${name}${version ? ` with a version ${version}` : ''}.`);
          if (!(await canRun(db, id, userId))) {
            await recordRefusal(db, ctx, 'mcp', { id, name }, ctx.via);
            return failed(await refusal(db, id, name));
          }
          const skillMd = await getFile(db, id, detail.shownVersion, 'SKILL.md');
          await recordRead(db, ctx, id, name, detail.shownVersion);
          return json({
            name: detail.skill.name,
            description: detail.skill.description,
            status: detail.skill.status,
            tags: detail.skill.tags,
            owner: detail.skill.owner,
            team: detail.skill.team,
            published_version: detail.skill.published_version,
            showing_version: detail.shownVersion,
            files: detail.files.map((f) => ({ path: f.path, size: f.size })),
            requires_connections: (await connectionsForSkill(db, id)).map((c) => ({ name: c.name, address: c.address || null, notes: c.notes || null })),
            skill_md: skillMd?.text ?? null,
          });
        }),
      ),
  );

  server.registerTool(
    'read_file',
    {
      title: 'Read a file in a skill',
      description: 'Read the text of one file inside a skill, such as a script or a reference document. Binary files cannot be read this way.',
      inputSchema: { name: skillName, path: z.string().describe('The file path inside the skill, for example "scripts/close.py".'), version: versionArg },
      annotations: { readOnlyHint: true },
    },
    ({ name, path, version }) =>
      guarded(() =>
        withTenant(userId, orgId, async (db) => {
          const id = await skillIdByName(db, name);
          const detail = id ? await getSkill(db, id, version) : null;
          if (!id || !detail) return failed(`There is no skill named ${name}${version ? ` with a version ${version}` : ''}.`);
          if (!(await canRun(db, id, userId))) {
            await recordRefusal(db, ctx, 'mcp', { id, name }, ctx.via);
            return failed(await refusal(db, id, name));
          }
          const file = await getFile(db, id, detail.shownVersion, path);
          if (!file) return failed(`There is no file at ${path} in version ${detail.shownVersion} of ${name}.`);
          await recordRead(db, ctx, id, name, detail.shownVersion, path);
          if (file.binary) return failed(`${path} is a binary file (${file.size} bytes) and cannot be read as text.`);
          return json({ path: file.path, version: detail.shownVersion, size: file.size, truncated: file.truncated, text: file.text });
        }),
      ),
  );

  server.registerTool(
    'skill_history',
    {
      title: 'Show a skill\'s history',
      description: 'List every version of a skill: who proposed it, its state (published, awaiting review, rejected, superseded), and any review note.',
      inputSchema: { name: skillName },
      annotations: { readOnlyHint: true },
    },
    ({ name }) =>
      guarded(() =>
        withTenant(userId, orgId, async (db) => {
          const id = await skillIdByName(db, name);
          const detail = id ? await getSkill(db, id) : null;
          if (!detail) return failed(`There is no skill named ${name}.`);
          const published = detail.skill.published_version;
          return json({
            name,
            published_version: published,
            versions: detail.versions.map((v) => ({
              version: v.number,
              state: v.number === published ? 'published' : v.status === 'pending' ? 'awaiting review' : v.status,
              message: v.message,
              proposed_by: v.author,
              proposed_at: v.created_at,
              reviewed_by: v.reviewer,
              review_note: v.review_note || null,
              files: v.file_count,
            })),
          });
        }),
      ),
  );

  server.registerTool(
    'propose_change',
    {
      title: 'Propose a change to a skill',
      description:
        'Propose an edit to a skill, or a brand-new skill. Give the complete new text of each file to add or replace, and any paths to delete; ' +
        'files you do not mention stay as they are in the published version. This does NOT publish anything: it stores a new version that a person ' +
        'must review and approve in end2end. To create a new skill, include a SKILL.md whose front matter has the same name and a description.',
      inputSchema: {
        name: skillName,
        message: z.string().min(1).max(500).describe('One or two sentences on what this change does and why. Reviewers read this first.'),
        files: z
          .array(z.object({ path: z.string(), content: z.string().describe('The complete new text of the file.') }))
          .max(50)
          .default([])
          .describe('Text files to add or replace.'),
        delete_paths: z.array(z.string()).max(50).default([]).describe('Paths of files to remove.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ name, message, files, delete_paths }) =>
      guarded(async () => {
        // Changing a skill starts from its current files, so it needs the same permission as reading them.
        const blocked = await withTenant(userId, orgId, async (db, role) => {
          const id = await skillIdByName(db, name);
          if (!id || (await canRead(db, role, id, userId))) return null;
          await recordRefusal(db, ctx, 'mcp', { id, name }, ctx.via);
          return refusal(db, id, name);
        });
        if (blocked) return failed(blocked);
        const result = await withTenant(userId, orgId, (db, role) => proposeEdit(db, ctx, role, name, { files, deletePaths: delete_paths, message }));
        if (result.version === null) {
          return json({ stored: false, reason: 'These files are identical to the current version, so nothing was stored.' });
        }
        return json({
          stored: true,
          skill: result.name,
          version: result.version,
          state: 'awaiting review',
          based_on_version: result.basedOn,
          changed_paths: result.changedPaths,
          review_url: `${publicUrl}/skills/${result.skillId}?tab=changes&from=${result.basedOn ?? 0}&to=${result.version}`,
          next_step: 'An admin or maintainer must approve this version in end2end before it becomes the published version.',
        });
      }),
  );

  return server;
}
