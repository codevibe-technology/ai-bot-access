// Certificate chain check: will browsers keep trusting this site's HTTPS certificate?
//
// From 15 March 2027 Chrome (Google, 3 December 2026), Microsoft Edge and WebView2, Firefox
// (Mozilla's intent to distrust, 10 December 2026) and
// Apple's root program stop trusting certificate authority (CA) keys that use ECDSA
// P-256; Windows does the same from 23 February 2027. A site is affected when any CA
// certificate in its chain (intermediate, cross-signed or root) has a P-256 key. The
// site's own key does not count.
//
// checkCertificateChain() opens one TLS connection, reads the chain the server sends,
// adds the root it chains to from Node's root store, and classifies every certificate.
// When Node cannot complete the chain, it fetches the missing issuer the way Chrome does
// (from the address in the certificate) and verifies again, so a CA that is newer than
// Node's root store is not reported as a broken chain.

import net from 'node:net';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { KNOWN_INTERMEDIATES } from './intermediates.js';

/** The dates the platforms stop trusting P-256 CA keys. */
export const P256_DEADLINES = [
  { platform: 'Windows', date: '2027-02-23' },
  { platform: 'Chrome', date: '2027-03-15' },
  { platform: 'Edge and WebView2', date: '2027-03-15' },
  { platform: 'Firefox', date: '2027-03-15' },
  { platform: 'Apple (Safari, iOS, macOS)', date: '2027-03-15' },
] as const;

export type CertRole = 'site' | 'intermediate' | 'root';

export interface CertInfo {
  role: CertRole;
  subject: string;
  issuer: string;
  /** e.g. "ECDSA P-256", "ECDSA P-384", "RSA 2048". */
  key: string;
  /** A CA certificate with a P-256 key: what Chrome, Edge, Firefox, Windows and Apple stop trusting. */
  p256Ca: boolean;
  validTo: string;
  /** Not sent by the server; added from the local root store (normal for roots). */
  fromStore?: boolean;
  /**
   * Not sent by the server; fetched from the issuer address in the certificate (as
   * Chrome does) or taken from the known cross-signed CAs, to complete the chain.
   */
  fetched?: boolean;
  fingerprint256: string;
}

export type CertStatus = 'safe' | 'affected' | 'invalid' | 'unreachable';

export interface CertReport {
  host: string;
  port: number;
  checkedAt: string;
  /**
   * safe        no CA key in the chain is P-256
   * affected    a CA certificate in the chain has a P-256 key
   * invalid     the certificate already fails today (expired, wrong name, incomplete chain...)
   * unreachable no TLS connection could be made
   */
  status: CertStatus;
  chain: CertInfo[];
  /** Organisation that issued the site's certificate. */
  issuerOrg?: string;
  /** Days until the site's certificate expires (negative when expired). */
  daysLeft?: number;
  /** What already fails, or why the site could not be reached. */
  problem?: string;
  /** Worth fixing, but browsers cope (for example a server that sends only its own certificate). */
  note?: string;
  /** For an affected chain: the CA certificates with a P-256 key. */
  p256Cas: string[];
}

export interface CertOptions {
  /** Default 443, or the port in the URL. */
  port?: number;
  /** Default 15000 ms. */
  timeoutMs?: number;
  /**
   * Fetch a missing issuer certificate from the address in the certificate (AIA), as
   * Chrome does, when Node cannot complete the chain. Default true.
   */
  fetchIssuers?: boolean;
}

const CURVES: Record<string, string> = {
  prime256v1: 'P-256',
  secp256r1: 'P-256',
  secp384r1: 'P-384',
  secp521r1: 'P-521',
};

let roots: X509Certificate[] | undefined;
function rootStore(): X509Certificate[] {
  if (!roots) {
    roots = [];
    for (const pem of tls.rootCertificates) {
      try {
        roots.push(new X509Certificate(pem));
      } catch {
        /* skip */
      }
    }
  }
  return roots;
}

/** "ECDSA P-256", "RSA 2048"... and whether it is P-256. */
export function keyLabel(cert: X509Certificate): { label: string; p256: boolean } {
  const k = cert.publicKey;
  const d = (k.asymmetricKeyDetails ?? {}) as { namedCurve?: string; modulusLength?: number };
  if (k.asymmetricKeyType === 'ec') {
    const curve = CURVES[String(d.namedCurve)] ?? String(d.namedCurve ?? 'unknown curve');
    return { label: `ECDSA ${curve}`, p256: curve === 'P-256' };
  }
  if (k.asymmetricKeyType === 'rsa' || k.asymmetricKeyType === 'rsa-pss') {
    return { label: `RSA ${d.modulusLength ?? ''}`.trim(), p256: false };
  }
  return { label: String(k.asymmetricKeyType ?? 'unknown').toUpperCase(), p256: false };
}

function dnPart(dn: string, key: string): string | undefined {
  return dn
    .split('\n')
    .find((l) => l.startsWith(`${key}=`))
    ?.slice(key.length + 1);
}
const nameOf = (dn: string) => dnPart(dn, 'CN') || dnPart(dn, 'O') || dn.replace(/\n/g, ', ');

function selfSigned(x: X509Certificate): boolean {
  try {
    return x.subject === x.issuer && x.verify(x.publicKey);
  } catch {
    return false;
  }
}

function inRootStore(x: X509Certificate): boolean {
  return rootStore().some((r) => {
    try {
      return r.subject === x.subject && r.publicKey.equals(x.publicKey);
    } catch {
      return false;
    }
  });
}

function issuedBy(child: X509Certificate, issuer: X509Certificate): boolean {
  try {
    return child.checkIssued(issuer) && child.verify(issuer.publicKey);
  } catch {
    return false;
  }
}

let known: X509Certificate[] | undefined;
function knownIntermediates(): X509Certificate[] {
  if (!known) {
    known = [];
    for (const pem of KNOWN_INTERMEDIATES) {
      try {
        known.push(new X509Certificate(pem));
      } catch {
        /* skip */
      }
    }
  }
  return known;
}

/**
 * Add what the server did not send: CA certificates from `extra` (fetched or known
 * intermediates) and then the root the chain ends at, from Node's root store.
 * `fetched` counts the certificates added from `extra`; `added` counts every added one.
 */
export function completeChain(chain: X509Certificate[], extra: X509Certificate[] = []): { chain: X509Certificate[]; added: number; fetched: number } {
  const out = [...chain];
  let fetched = 0;
  for (let hops = 0; hops < 5; hops++) {
    const last = out[out.length - 1];
    if (!last || selfSigned(last)) break;
    const root = rootStore().find((r) => issuedBy(last, r));
    if (root) {
      out.push(root);
      break;
    }
    const next = extra.find((x) => !out.some((o) => o.fingerprint256 === x.fingerprint256) && issuedBy(last, x));
    if (!next) break;
    out.push(next);
    fetched++;
  }
  return { chain: out, added: out.length - chain.length, fetched };
}

/** Every link verifies, every certificate is in date, and the chain ends at a root in the store. */
function pathTrusted(chain: X509Certificate[]): boolean {
  const now = Date.now();
  const last = chain[chain.length - 1];
  if (!last || !inRootStore(last)) return false;
  return chain.every((x, i) => {
    const inDate = new Date(x.validFrom).getTime() <= now && now <= new Date(x.validTo).getTime();
    return inDate && (i === chain.length - 1 || issuedBy(x, chain[i + 1]));
  });
}

/** The "CA Issuers" addresses in a certificate's Authority Information Access extension. */
export function issuerUrls(cert: X509Certificate): string[] {
  return (cert.infoAccess ?? '')
    .split('\n')
    .map((l) => /^CA Issuers - URI:(\S+)/.exec(l.trim())?.[1])
    .filter((u): u is string => !!u && /^https?:\/\//i.test(u));
}

export type IssuerFetcher = (url: string) => Promise<X509Certificate | undefined>;

const MAX_ISSUER_BYTES = 64 * 1024;

/** Download a CA certificate (DER or PEM) from an AIA address. */
export const fetchIssuerCert: IssuerFetcher = async (url) => {
  try {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(5000) });
    if (!res.ok || !res.body) return undefined;
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_ISSUER_BYTES) {
        await reader.cancel();
        return undefined;
      }
      parts.push(value);
    }
    return new X509Certificate(Buffer.concat(parts));
  } catch {
    return undefined;
  }
};

/**
 * The CA certificates missing above the last certificate the server sent: first from the
 * known cross-signed CAs, then from the issuer address in each certificate (up to 3
 * downloads). Self-signed certificates are never returned, so nothing here can become a
 * trust anchor: trust still has to end at a root in Node's root store.
 */
export async function findMissingIssuers(sent: X509Certificate[], fetcher: IssuerFetcher | false = fetchIssuerCert): Promise<X509Certificate[]> {
  const found: X509Certificate[] = [];
  let cur = sent[sent.length - 1];
  let downloads = 0;
  for (let hops = 0; cur && hops < 4; hops++) {
    if (selfSigned(cur) || rootStore().some((r) => issuedBy(cur, r))) break;
    let next = knownIntermediates().find((x) => issuedBy(cur, x));
    if (!next && fetcher) {
      for (const url of issuerUrls(cur)) {
        if (downloads >= 3) break;
        downloads++;
        const x = await fetcher(url);
        if (x && issuedBy(cur, x)) {
          next = x;
          break;
        }
      }
    }
    const add = next;
    if (!add || selfSigned(add) || [...sent, ...found].some((o) => o.fingerprint256 === add.fingerprint256)) break;
    found.push(add);
    cur = add;
  }
  return found;
}

/** Classify a chain, site certificate first. Pure: no network. */
export function describeChain(chain: X509Certificate[], sentCount = chain.length, fetchedCount = 0): CertInfo[] {
  return chain.map((x, i) => {
    const { label, p256 } = keyLabel(x);
    return {
      role: i === 0 ? 'site' : selfSigned(x) || inRootStore(x) ? 'root' : 'intermediate',
      subject: nameOf(x.subject),
      issuer: nameOf(x.issuer),
      key: label,
      p256Ca: i > 0 && p256,
      validTo: new Date(x.validTo).toISOString(),
      fingerprint256: x.fingerprint256,
      ...(i >= sentCount + fetchedCount ? { fromStore: true } : i >= sentCount ? { fetched: true } : {}),
    };
  });
}

/** "https://www.example.com:8443/x" -> { host: "www.example.com", port: 8443 }. */
export function parseTarget(target: string, port?: number): { host: string; port: number } {
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `https://${target}`);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new Error(`No host in "${target}"`);
  return { host, port: port ?? (url.port ? Number(url.port) : 443) };
}

const PROBLEMS: Record<string, string> = {
  CERT_HAS_EXPIRED: 'The certificate has expired.',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'The certificate is self-signed, so browsers do not trust it.',
  SELF_SIGNED_CERT_IN_CHAIN: 'The chain ends in a root browsers do not trust.',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'The chain is incomplete: the server does not send an intermediate certificate and it could not be fetched, so some browsers and apps cannot verify it.',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'The chain is incomplete: the server does not send an intermediate certificate and it could not be fetched, so some browsers and apps cannot verify it.',
  UNABLE_TO_GET_ISSUER_CERT: 'The chain does not lead to a root that browsers trust.',
  CERT_NOT_YET_VALID: 'The certificate is not valid yet (check the server clock).',
  CERT_REVOKED: 'The certificate has been revoked.',
};

/** Errors that only mean "Node could not find the issuer": worth completing the chain. */
const MISSING_ISSUER = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT']);

const isIpLike = (host: string) => net.isIP(host) !== 0;

interface Peer {
  certs: X509Certificate[];
  authorized: boolean;
  authError?: string;
  hostError?: string;
}

function handshake(host: string, port: number, timeoutMs: number, extraCas: X509Certificate[] = []): Promise<Peer> {
  return new Promise((resolve, reject) => {
    // Extra CA certificates are intermediates, never self-signed: without partial-chain
    // verification (Node's default) they only help build a path to a root in the store.
    const ca = extraCas.length ? [...tls.rootCertificates, ...extraCas.map((x) => x.toString())] : undefined;
    const socket = tls.connect({ host, port, servername: isIpLike(host) ? undefined : host, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'], ...(ca ? { ca } : {}) });
    const fail = (msg: string) => {
      socket.destroy();
      reject(new Error(msg));
    };
    socket.setTimeout(timeoutMs, () => fail(`timed out after ${timeoutMs} ms`));
    socket.once('error', (e: NodeJS.ErrnoException) => fail(e.code || e.message));
    socket.once('secureConnect', () => {
      try {
        const peer = socket.getPeerCertificate(true);
        if (!peer || !peer.raw) return fail('the server sent no certificate');
        const certs: X509Certificate[] = [];
        const seen = new Set<string>();
        let c: tls.DetailedPeerCertificate | undefined = peer;
        while (c && c.raw && !seen.has(c.fingerprint256)) {
          seen.add(c.fingerprint256);
          certs.push(new X509Certificate(c.raw));
          if (c.issuerCertificate === c) break;
          c = c.issuerCertificate;
        }
        const hostErr = tls.checkServerIdentity(host, peer);
        resolve({
          certs,
          authorized: socket.authorized,
          authError: socket.authorizationError ? String(socket.authorizationError) : undefined,
          hostError: hostErr ? hostErr.message : undefined,
        });
      } catch (e) {
        fail((e as Error).message);
      } finally {
        socket.end();
      }
    });
  });
}

/** Check a site's certificate chain for P-256 CA keys and for problems that already fail. */
export async function checkCertificateChain(target: string, options: CertOptions = {}): Promise<CertReport> {
  const { host, port } = parseTarget(target, options.port);
  const base = { host, port, checkedAt: new Date().toISOString(), chain: [] as CertInfo[], p256Cas: [] as string[] };
  let peer: Peer;
  try {
    peer = await handshake(host, port, options.timeoutMs ?? 15000);
  } catch (e) {
    return { ...base, status: 'unreachable', problem: `No TLS connection to ${host}:${port}: ${(e as Error).message}.` };
  }
  let extra: X509Certificate[] = [];
  if (!peer.authorized && peer.authError && MISSING_ISSUER.has(peer.authError)) {
    // Node's root store may simply be older than the CA, or the server left out an
    // intermediate that browsers fetch themselves. Complete the chain, then verify again.
    extra = await findMissingIssuers(peer.certs, options.fetchIssuers === false ? false : fetchIssuerCert);
    if (extra.length) {
      try {
        const again = await handshake(host, port, options.timeoutMs ?? 15000, extra);
        peer = { ...peer, authorized: again.authorized, authError: again.authError };
      } catch {
        // The second connection failed (network). Accept the chain only if every link
        // verifies, every certificate is in date and it ends at a root in the store.
        if (pathTrusted(completeChain(peer.certs, extra).chain)) peer = { ...peer, authorized: true, authError: undefined };
      }
    }
  }
  const sent = peer.certs.length;
  const { chain: full, fetched } = completeChain(peer.certs, extra);
  const chain = describeChain(full, sent, fetched);
  const leaf = full[0];
  const problem = peer.hostError
    ? `The certificate is not issued for ${host}.`
    : !peer.authorized && peer.authError
      ? PROBLEMS[peer.authError] ?? `Browsers would reject this certificate today (${peer.authError}).`
      : undefined;
  const p256Cas = chain.filter((c) => c.p256Ca).map((c) => c.subject);
  // Only the site certificate was sent and an intermediate had to be fetched: browsers
  // cope, but many apps, API clients and older devices do not fetch missing certificates.
  const note =
    !problem && sent === 1 && fetched > 0
      ? 'The server sends only its own certificate, not the intermediate. Browsers fetch it themselves, but some apps, API clients and older devices cannot. Install the full chain (certificate plus intermediate) on the server.'
      : undefined;
  return {
    ...base,
    status: problem ? 'invalid' : p256Cas.length ? 'affected' : 'safe',
    chain,
    issuerOrg: dnPart(leaf.issuer, 'O') || nameOf(leaf.issuer),
    daysLeft: Math.floor((new Date(leaf.validTo).getTime() - Date.now()) / 86400000),
    p256Cas,
    ...(problem ? { problem } : {}),
    ...(note ? { note } : {}),
  };
}
