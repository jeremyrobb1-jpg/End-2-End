// Local browser check only: a stand-in Teams channel and a stand-in company mail
// server, so the real runner can send real messages that go nowhere.
// Usage: TEAMS_PORT=8798 SMTP_PORT=8797 MAIL_PASSWORD=... npx tsx tests/dev-fake-channels.ts
// Read back what arrived: GET http://127.0.0.1:8798/__teams and /__mail
import http from 'node:http';
import { SMTPServer } from 'smtp-server';

const posts: unknown[] = [];
const messages: { from: string; to: string[]; raw: string }[] = [];
const password = process.env.MAIL_PASSWORD ?? '';

http
  .createServer((req, res) => {
    const json = (body: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/__teams') return void json(posts);
    if (req.url === '/__mail') return void json(messages);
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      posts.push(JSON.parse(raw || '{}'));
      res.writeHead(202).end();
    });
  })
  .listen(Number(process.env.TEAMS_PORT || 8798), '127.0.0.1');

new SMTPServer({
  disabledCommands: ['STARTTLS'], allowInsecureAuth: true, authOptional: false, logger: false,
  onAuth: (a, _s, done) => (a.username === 'reports' && a.password === password ? done(null, { user: 'reports' }) : done(new Error('Invalid login'))),
  onData(stream, session, done) {
    let raw = '';
    stream.on('data', (d) => (raw += d));
    stream.on('end', () => {
      messages.push({ from: (session.envelope.mailFrom as { address: string }).address, to: session.envelope.rcptTo.map((r) => r.address), raw });
      done();
    });
  },
}).listen(Number(process.env.SMTP_PORT || 8797), '127.0.0.1', () => console.log('stand-in Teams channel and mail server are up'));
