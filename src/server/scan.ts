// Secret scan on upload. Detection rules come from secretlint's maintained
// recommended preset; the only local addition is a check for PEM private keys.
// Findings never include the secret itself.
import { lintSource } from '@secretlint/core';
import { creator as recommended } from '@secretlint/secretlint-rule-preset-recommend';
import type { SkillFile } from './archive.js';

export interface Finding {
  path: string;
  line: number | null;
  rule: string;
  message: string;
}

const MAX_SCAN_BYTES = 1024 * 1024;

const RULE_TEXT: Record<string, string> = {
  AWSSecretAccessKey: 'AWS secret access key',
  AWSAccessKeyID: 'AWS access key ID',
  AWSAccountID: 'AWS account ID',
  GITHUB_TOKEN: 'GitHub token',
  SLACK_TOKEN: 'Slack token',
  ANTHROPIC_API_KEY: 'Anthropic API key',
  OPENAI_API_KEY: 'OpenAI API key',
  SENDGRID_KEY: 'SendGrid key',
  BasicAuth: 'Username and password inside a URL',
  PostgreSQLConnection: 'Database connection string with a password',
  MySQLConnection: 'Database connection string with a password',
  MongoDBConnection: 'Database connection string with a password',
  PrivateKey: 'Private key',
};

function isText(content: Uint8Array): boolean {
  const head = content.subarray(0, 8000);
  return !head.includes(0);
}

export async function scanFiles(files: SkillFile[]): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.content.byteLength > MAX_SCAN_BYTES || !isText(file.content)) continue;
    const content = new TextDecoder('utf-8').decode(file.content);
    const dot = file.path.lastIndexOf('.');
    const result = await lintSource({
      source: { filePath: file.path, content, ext: dot >= 0 ? file.path.slice(dot) : '', contentType: 'text' },
      options: { config: { rules: [{ id: 'recommended', rule: recommended }] }, maskSecrets: true },
    });
    const seen = new Set<string>();
    for (const m of result.messages) {
      const rule = m.messageId ?? 'secret';
      const line = m.loc?.start?.line ?? null;
      seen.add(`${rule}:${line}`);
      findings.push({ path: file.path, line, rule, message: RULE_TEXT[rule] ?? 'Possible secret' });
    }
    const pem = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g;
    for (let m = pem.exec(content); m; m = pem.exec(content)) {
      const line = content.slice(0, m.index).split('\n').length;
      if (!seen.has(`PrivateKey:${line}`)) {
        findings.push({ path: file.path, line, rule: 'PrivateKey', message: RULE_TEXT.PrivateKey! });
      }
    }
  }
  return findings;
}
