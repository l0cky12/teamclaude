// What may not leave a computer: planted credentials in the forms they turn up
// in, and anything about an excluded folder.

import assert from 'node:assert/strict';
import test from 'node:test';
import { createRedactor, secretsIn } from '../src/trace-redact.js';

// Built from parts, so a scan of this repository finds no credential in it.
const body = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6';
const join = (/** @type {string[]} */ ...parts) => parts.join('');
const PLANTED = {
  anthropic: join('sk-', 'ant-api03-', body),
  openai: join('sk-', 'proj-', body),
  github: join('gh', 'p_', body),
  'github fine-grained': join('github', '_pat_', body),
  aws: join('AK', 'IA', 'ABCDEFGHIJKLMNOP'),
  google: join('AI', 'za', body, 'xyz'),
  slack: join('xox', 'b-', '1234567890-', body),
  jwt: join('ey', 'JhbGciOiJIUzI1NiJ9', '.', 'ey', 'JzdWIiOiIxMjM0In0', '.', body),
  tailscale: join('ts', 'key-auth-', body),
};

test('planted credentials are removed wherever they stand in a record', () => {
  const { cleanLine } = createRedactor();
  for (const [kind, secret] of Object.entries(PLANTED)) {
    for (const record of [
      { message: { content: [{ type: 'text', text: `it is ${secret}, keep it` }] } },
      { toolUseResult: { stdout: `export X=${secret}\nnext line` } },
      { input: { nested: JSON.stringify({ value: secret }) } },
      { [secret]: 'as a name' },
    ]) {
      const { text, secrets } = cleanLine(JSON.stringify(record));
      assert.ok(!text.includes(secret), `${kind} survived`);
      assert.ok(!text.includes(body), `part of ${kind} survived`);
      assert.equal(secrets, 1, kind);
      JSON.parse(text);
    }
  }
});

test('credentials without a known shape are found by what they are called', () => {
  const { clean } = createRedactor();
  for (const text of [
    `Authorization: Bearer ${body}`,
    `authorization: Basic ${body}`,
    `Set-Cookie: sid=${body}; Path=/`,
    `postgres://me:${body}@db/x`,
    `https://host/x?access_token=${body}&page=2`,
    `mysql --password ${body}`,
    `DB_PASSWORD=${body}`,
    `"client_secret": "${body}"`,
    `{\\"api_key\\":\\"${body}\\"}`,
    `-----BEGIN OPENSSH ${'PRIVATE'} KEY-----\n${body}\n-----END OPENSSH ${'PRIVATE'} KEY-----`,
  ]) assert.ok(!clean(text).value.includes(body), text.replace(body, '…'));
  assert.equal(clean({ refresh_token: 'short1' }).value.refresh_token, '[REDACTED]');
});

test('a credential of several words is removed to its last one', () => {
  const { clean } = createRedactor();
  for (const [text, left] of [
    ['password="alpha beta gamma" next', 'password="[REDACTED]" next'],
    ["DB_PASSWORD='alpha beta gamma'; next", "DB_PASSWORD='[REDACTED]'; next"],
    ['{\\"password\\": \\"alpha beta gamma\\", \\"next\\": 1}', '{\\"password\\": \\"[REDACTED]\\", \\"next\\": 1}'],
    ['password="alpha \\"beta\\" gamma" next', 'password="[REDACTED]" next'],
    ['password="alpha beta gamma', 'password="[REDACTED]'],
    ['mysql --password "alpha beta gamma" next', 'mysql --password "[REDACTED]" next'],
    ['user: me\n  password: alpha beta gamma\nnext', 'user: me\n  password: [REDACTED]\nnext'],
    [`Authorization: token ${body}\nnext`, 'Authorization: [REDACTED]\nnext'],
    ['curl -H "Authorization: alpha beta gamma" next', 'curl -H "Authorization: [REDACTED]" next'],
    ['Authorization: Digest username="me", response="alpha"\nnext', 'Authorization: [REDACTED]\nnext'],
    ["curl -H 'X-Api-Key: alpha beta' next", "curl -H 'X-Api-Key: [REDACTED]' next"],
    ['curl -u me:alphabeta next', 'curl -u me:[REDACTED] next'],
    ["curl -u 'me:alpha beta gamma' next", "curl -u 'me:[REDACTED]' next"],
    ['curl --user="me:alpha \\"beta\\" gamma" next', 'curl --user="me:[REDACTED]" next'],
    ['{"cmd":"curl -u \\"me:alpha beta\\" next"}', '{"cmd":"curl -u \\"me:[REDACTED]\\" next"}'],
    ["curl -u'me:alpha beta' next", "curl -u'me:[REDACTED]' next"],
    ["curl -u 'me:alpha'\\''s beta' next", "curl -u 'me:[REDACTED]' next"],
    [`curl -u 'me:alpha'"'"'s beta' next`, "curl -u 'me:[REDACTED]' next"],
    ["mysql --password 'alpha'\\''s beta' next", "mysql --password '[REDACTED]' next"],
    ["curl -u 'me:alpha beta", "curl -u 'me:[REDACTED]"],
  ]) assert.equal(clean(text).value, left);
});

test('reading a long line stays fast', () => {
  const { clean } = createRedactor();
  for (const piece of ['password="', 'authorization: ', 'password ', 'x-token', '--secret "', '\\"', '-----BEGIN PRIVATE', " -u 'me:", " -u 'a:b'\\''", '\\u0063']) clean(piece.repeat(200_000));
});

test('the credentials TeamClaude holds are found in any spelling', () => {
  const plain = 'nothing-about-it-looks-secret';
  const secrets = secretsIn({ proxy: { apiKey: plain }, accounts: [{ name: 'a@example.com', refreshToken: `${plain}-2` }] });
  assert.deepEqual(secrets, [plain, `${plain}-2`]);
  assert.equal(createRedactor({ secrets }).clean(`see ${plain}-2 and ${plain}`).value, 'see [REDACTED] and [REDACTED]');
});

test('ordinary text and the ids a conversation is built from stay as they are', () => {
  const { cleanLine } = createRedactor();
  const line = JSON.stringify({ sessionId: '0b0f7a30-6a55-4a8e-9a4a-2f5f7f0f2f11', usage: { input_tokens: 12345, output_tokens: 7 }, id: 'toolu_01ABCdefGHIjklMNOpqr',
    text: 'const token = await getToken(); // tokens: 200, password is required, maxTokens=4096' });
  assert.deepEqual(cleanLine(line), { text: line, secrets: 0, withheld: 0 });
});

test('a text that names an excluded folder is withheld as a whole', () => {
  const r = createRedactor({ exclude: ['Client-Work'] });
  const { value, withheld } = r.clean({ a: 'ls ~/client-work\nreport.txt', b: 'other' });
  assert.deepEqual(value, { a: '[WITHHELD: excluded folder]', b: 'other' });
  assert.equal(withheld, 1);
  assert.equal(r.touches({ cwd: '/home/me/CLIENT-WORK/x' }), true);
  assert.equal(r.touches({ cwd: '/home/me/work' }), false);
});

test('an excluded path is found in JSON within JSON, however that writes it', () => {
  const r = createRedactor({ exclude: ['Übung/private', 'work\\client'] });
  for (const cwd of ['/home/übung/private/x', 'C:\\Work\\client\\x']) {
    let text = cwd;
    for (let depth = 0; depth < 3; depth++) {
      assert.equal(r.touches(text), true, text);
      assert.equal(r.clean(text).withheld, 1);
      const ascii = text.replace(/[^\x00-\x7f]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).replaceAll('/', '\\/');
      if (depth) assert.equal(r.touches(ascii), true, ascii);
      text = JSON.stringify({ arguments: text });
    }
  }
  assert.equal(r.touches('/home/work/other'), false);
});

test('an excluded path is found when JSON writes plain letters as escapes', () => {
  const r = createRedactor({ exclude: ['work/client'] });
  for (const text of ['{"cwd":"/work\\u002f\\u0063lient"}', '{"cwd":"/\\u0057ork/cli\\u0065nt"}', JSON.stringify({ arguments: '{"path":"/work/\\u0063lient"}' })]) {
    assert.equal(r.touches(text), true, text);
    assert.equal(r.cleanLine(text).withheld, 1, text);
  }
});

test('an excluded path with a backslash is found in a line and in a value', () => {
  const r = createRedactor({ exclude: ['work\\client'] });
  assert.equal(r.touches(JSON.stringify({ cwd: 'C:\\work\\client\\x' })), true);
  assert.equal(r.clean('C:\\work\\client').withheld, 1);
});

test('a change of the excluded folders is visible, and one that matches everything is refused', () => {
  assert.notEqual(createRedactor({ exclude: ['one'] }).rules, createRedactor({ exclude: ['one', 'two'] }).rules);
  assert.equal(createRedactor({ exclude: ['two', 'one'] }).rules, createRedactor({ exclude: ['one', 'two'] }).rules);
  assert.throws(() => createRedactor({ exclude: ['a'] }), /too short/);
});
