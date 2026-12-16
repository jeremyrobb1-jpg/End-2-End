// Telling people: when a job finishes, fails, or the health check finds
// something, this machine sends the message itself, through the company's own
// Teams and the company's own mail server. Nothing goes through end2end, which
// is told only that a message went out and to how many people.
import { statSync } from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import type { Job } from './jobs.js';
import { COMPUTER, HOME, Refused, readJson, writeJson } from './store.js';

export type NotifyEvent = 'success' | 'failure' | 'flag';
const EVENTS: NotifyEvent[] = ['success', 'failure', 'flag'];

export type Channel =
  /** The address of a Teams workflow is as good as a password to that channel, so the job names an environment variable that holds it. */
  | { kind: 'teams'; webhook_env: string; on?: NotifyEvent[] }
  | { kind: 'email'; to: string[]; attach?: boolean; on?: NotifyEvent[] };

export interface MailSettings {
  host: string;
  port: number;
  /** TLS from the first byte, as on port 465. Otherwise the connection is upgraded when the server offers it. */
  secure: boolean;
  from: string;
  user?: string;
  /** The name of an environment variable holding the password. The password itself is never written to a file. */
  password_env?: string;
}

export interface Message {
  event: NotifyEvent | 'cleared';
  title: string;
  facts: [string, string][];
  lines: string[];
  /** Full paths of finished files, for channels that attach them. */
  files: string[];
}

export interface Sent {
  kind: 'teams' | 'email';
  ok: boolean;
  /** How many people an email went to. */
  to?: number;
  attached?: number;
  /** Why it failed. Stays on this machine: it can hold an address or a host name. */
  error?: string;
}

const ENV_NAME = /^[A-Z][A-Z0-9_]{2,63}$/;
const ADDRESS = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const MAX_ATTACH = 20 * 1024 * 1024;

function events(input: unknown): NotifyEvent[] | undefined {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input) || input.length === 0 || input.some((e) => !EVENTS.includes(e))) throw new Refused('"on" lists when to send: any of success, failure, flag.');
  return [...new Set(input as NotifyEvent[])];
}

export function validateChannel(input: unknown): Channel {
  const o = (input ?? {}) as Record<string, unknown>;
  const on = events(o.on);
  if (o.kind === 'teams') {
    if (typeof o.webhook_env !== 'string' || !ENV_NAME.test(o.webhook_env)) {
      throw new Refused('A Teams channel needs webhook_env: the NAME of an environment variable on this machine that holds the workflow address, such as TEAMS_FINANCE. The address itself does not go in the job.');
    }
    return { kind: 'teams', webhook_env: o.webhook_env, ...(on ? { on } : {}) };
  }
  if (o.kind === 'email') {
    const to = Array.isArray(o.to) ? o.to.map((a) => String(a).trim()) : [];
    if (to.length === 0 || to.length > 20 || to.some((a) => !ADDRESS.test(a) || a.length > 200)) throw new Refused('An email channel needs "to": between 1 and 20 email addresses.');
    return { kind: 'email', to: [...new Set(to)], ...(o.attach === true ? { attach: true } : {}), ...(on ? { on } : {}) };
  }
  throw new Refused('Each entry in "notify" needs kind: teams or email.');
}

// ---------------------------------------------------------------- mail settings

const mailFile = () => path.join(HOME, 'mail.json');
export const mailSettings = () => readJson<MailSettings>(mailFile());

/** How this machine sends mail: the company's own server. Saved once, used by every job. */
export function saveMail(input: Record<string, unknown>): MailSettings {
  const host = String(input.host ?? '').trim();
  if (!/^[A-Za-z0-9.-]{1,253}$/.test(host)) throw new Refused('Give host: the name of your mail server, such as smtp.yourcompany.com.');
  const port = Number(input.port ?? 587);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Refused('port must be a number, usually 587, 465 or 25.');
  const from = String(input.from ?? '').trim();
  const bare = from.match(/<([^<>]+)>\s*$/)?.[1] ?? from;
  if (!ADDRESS.test(bare) || from.length > 200) throw new Refused('Give from: the address messages come from, such as reports@yourcompany.com.');
  const user = String(input.user ?? '').trim();
  const passwordEnv = String(input.password_env ?? '').trim();
  if ('password' in input) throw new Refused('Do not put the password in the file. Put it in an environment variable on this machine and give its name as password_env.');
  if (user && !ENV_NAME.test(passwordEnv)) throw new Refused('With a user, give password_env: the NAME of an environment variable on this machine that holds the password.');
  const settings: MailSettings = { host, port, secure: input.secure === true || port === 465, from, ...(user ? { user, password_env: passwordEnv } : {}) };
  writeJson(mailFile(), settings, 0o600);
  return settings;
}

// --------------------------------------------------------------------- sending

const wants = (c: Channel, event: Message['event']) => (c.on ?? EVENTS).includes(event === 'cleared' ? 'flag' : event);

async function toTeams(c: Extract<Channel, { kind: 'teams' }>, m: Message): Promise<Sent> {
  const address = (process.env[c.webhook_env] ?? '').trim();
  if (!address) return { kind: 'teams', ok: false, error: `The environment variable ${c.webhook_env} is not set on this machine.` };
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return { kind: 'teams', ok: false, error: `${c.webhook_env} does not hold a web address.` };
  }
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) return { kind: 'teams', ok: false, error: `${c.webhook_env} must hold an https address.` };
  // The shape Teams workflows accept: one message carrying one Adaptive Card.
  const card = {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body: [
            { type: 'TextBlock', text: m.title, weight: 'Bolder', size: 'Medium', wrap: true },
            { type: 'FactSet', facts: m.facts.map(([title, value]) => ({ title, value })) },
            ...m.lines.map((text) => ({ type: 'TextBlock', text, wrap: true })),
          ],
        },
      },
    ],
  };
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(card), signal: AbortSignal.timeout(15_000) });
    return res.ok ? { kind: 'teams', ok: true } : { kind: 'teams', ok: false, error: `Teams answered ${res.status}.` };
  } catch {
    return { kind: 'teams', ok: false, error: 'Teams could not be reached from this machine.' };
  }
}

async function toEmail(c: Extract<Channel, { kind: 'email' }>, m: Message): Promise<Sent> {
  const mail = mailSettings();
  if (!mail) return { kind: 'email', ok: false, to: c.to.length, error: 'This machine has no mail settings. Save them once with: set-mail mail.json' };
  const password = mail.password_env ? (process.env[mail.password_env] ?? '') : '';
  if (mail.user && !password) return { kind: 'email', ok: false, to: c.to.length, error: `The environment variable ${mail.password_env} is not set on this machine.` };
  // Attach the finished files only when asked, and only when they are a size mail servers accept.
  let files = c.attach ? m.files : [];
  let note = '';
  if (files.length) {
    const total = files.reduce((sum, f) => sum + statSync(f).size, 0);
    if (total > MAX_ATTACH) {
      files = [];
      note = '\n\nThe files are too large to attach. They are in the folder named above.';
    }
  }
  const text = [...m.facts.map(([k, v]) => `${k}: ${v}`), '', ...m.lines].join('\n').trimEnd() + note + '\n';
  try {
    const transport = nodemailer.createTransport({
      host: mail.host, port: mail.port, secure: mail.secure, ...(mail.user ? { auth: { user: mail.user, pass: password } } : {}),
      // A mail server on the usual submission port must offer encryption; an internal relay on port 25 may not.
      requireTLS: !mail.secure && mail.port === 587, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000,
    });
    await transport.sendMail({ from: mail.from, to: c.to, subject: `[end2end] ${m.title}`, text, attachments: files.map((f) => ({ filename: path.basename(f), path: f })) });
    return { kind: 'email', ok: true, to: c.to.length, attached: files.length };
  } catch (err) {
    return { kind: 'email', ok: false, to: c.to.length, error: `The mail server did not accept the message: ${String((err as Error).message).slice(0, 200)}` };
  }
}

/** Send one message through every channel of the job that wants this kind of news. Never throws. */
export async function notify(job: Pick<Job, 'notify' | 'notify_web'>, m: Message): Promise<Sent[]> {
  const out: Sent[] = [];
  for (const c of [...(job.notify ?? []), ...(job.notify_web ?? [])]) {
    if (!wants(c, m.event)) continue;
    out.push(c.kind === 'teams' ? await toTeams(c, m) : await toEmail(c, m).catch((err) => ({ kind: 'email' as const, ok: false, to: c.to.length, error: String((err as Error).message).slice(0, 200) })));
  }
  return out;
}

/** What end2end is told: that a message went out, by which road, to how many. No addresses, no reasons. */
export const forReport = (sent: Sent[]) => sent.map((s) => ({ kind: s.kind, ok: s.ok, ...(s.to !== undefined ? { to: s.to } : {}), ...(s.attached ? { attached: s.attached } : {}) }));

export const machine = (): [string, string] => ['Machine', COMPUTER];
