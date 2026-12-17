import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { completeChain, describeChain, findMissingIssuers, issuerUrls, keyLabel, parseTarget } from '../src/cert.js';
import { formatCert } from '../src/format.js';

// Real chains captured on 13 December 2026 (public certificates).
function load(name: string): X509Certificate[] {
  const pem = readFileSync(`test/fixtures/${name}.chain.pem`, 'utf8');
  return (pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []).map((p) => new X509Certificate(p));
}

test('flags a P-256 intermediate (Google Trust Services WE1)', () => {
  const chain = describeChain(load('npmjs.com'));
  const we1 = chain.find((c) => c.subject === 'WE1');
  assert.ok(we1);
  assert.equal(we1.key, 'ECDSA P-256');
  assert.equal(we1.p256Ca, true);
  assert.equal(chain[0].role, 'site');
});

test('does not flag the site certificate, even when its own key is P-256', () => {
  const chain = describeChain(load('codevibe.in'));
  assert.equal(chain[0].key, 'ECDSA P-256');
  assert.equal(chain[0].p256Ca, false);
  assert.equal(chain.filter((c) => c.p256Ca).length, 0);
  assert.ok(chain.slice(1).every((c) => /P-384|RSA/.test(c.key)));
});

test('labels keys', () => {
  const [, ye2] = load('codevibe.in');
  assert.deepEqual(keyLabel(ye2), { label: 'ECDSA P-384', p256: false });
});

test('completes a chain from the root store and marks the added root', () => {
  const sent = load('npmjs.com');
  const { chain, added } = completeChain(sent);
  const info = describeChain(chain, sent.length);
  assert.equal(chain.length, sent.length + added);
  if (added) assert.equal(info[info.length - 1].fromStore, true);
});

test('parses targets', () => {
  assert.deepEqual(parseTarget('example.com'), { host: 'example.com', port: 443 });
  assert.deepEqual(parseTarget('https://shop.example.com:8443/cart'), { host: 'shop.example.com', port: 8443 });
  assert.deepEqual(parseTarget('example.com', 8443), { host: 'example.com', port: 8443 });
});

test('formats an affected report', () => {
  const sent = load('npmjs.com');
  const chain = describeChain(sent);
  const text = formatCert(
    { host: 'npmjs.com', port: 443, checkedAt: '', status: 'affected', chain, p256Cas: ['WE1'], issuerOrg: 'Google Trust Services', daysLeft: 55 },
    { color: false },
  );
  assert.match(text, /WE1 has a P-256 key/);
  assert.match(text, /15 March 2027/);
  assert.match(text, /chrome-certificate-checker/);
});

// tec.gov.in (captured 17 December 2026) sends its certificate and Let's Encrypt YR1, which
// chains to Root YR. Node 22's root store does not have Root YR yet, so Node alone cannot
// complete the chain; browsers trust it through the Root YR cross-sign by ISRG Root X1.
test('completes a chain whose CA is newer than the root store (Let\'s Encrypt YR1)', async () => {
  const sent = load('tec.gov.in');
  assert.equal(completeChain(sent).added, 0);
  const missing = await findMissingIssuers(sent, false);
  assert.equal(missing.length, 1);
  assert.match(missing[0].subject, /CN=Root YR/);
  assert.match(missing[0].issuer, /CN=ISRG Root X1/);
  const { chain, fetched } = completeChain(sent, missing);
  assert.equal(fetched, 1);
  const info = describeChain(chain, sent.length, fetched);
  assert.deepEqual(
    info.map((c) => [c.role, c.subject, c.fetched ?? false, c.fromStore ?? false]),
    [
      ['site', 'www.tec.gov.in', false, false],
      ['intermediate', 'YR1', false, false],
      ['intermediate', 'Root YR', true, false],
      ['root', 'ISRG Root X1', false, true],
    ],
  );
  assert.equal(info.some((c) => c.p256Ca), false);
});

test('fetches a missing intermediate from the address in the certificate', async () => {
  const [leaf, we1] = load('npmjs.com');
  const urls = issuerUrls(leaf);
  assert.ok(urls.length > 0);
  const asked: string[] = [];
  const missing = await findMissingIssuers([leaf], async (url) => {
    asked.push(url);
    return url === urls[0] ? we1 : undefined;
  });
  assert.deepEqual(asked, [urls[0]]);
  assert.equal(missing[0].fingerprint256, we1.fingerprint256);
  const { chain, fetched } = completeChain([leaf], missing);
  const info = describeChain(chain, 1, fetched);
  assert.equal(info[1].fetched, true);
  assert.equal(info[1].p256Ca, true);
});

test('ignores a fetched certificate that did not issue the chain', async () => {
  const [leaf] = load('npmjs.com');
  const [, , unrelated] = [...load('codevibe.in'), ...load('codevibe.in')];
  const missing = await findMissingIssuers([leaf], async () => unrelated);
  assert.equal(missing.length, 0);
});
