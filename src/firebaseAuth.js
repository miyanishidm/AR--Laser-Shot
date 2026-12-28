import crypto from 'node:crypto';

const DEFAULT_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

function decodeBase64UrlJson(segment) {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  const raw = Buffer.from(normalized + pad, 'base64').toString('utf8');
  return JSON.parse(raw);
}

function decodeBase64UrlBuffer(segment) {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

function parseMaxAgeSeconds(cacheControlHeader) {
  if (!cacheControlHeader) return 3600;
  const match = String(cacheControlHeader).match(/max-age=(\d+)/i);
  if (!match) return 3600;
  const secs = Number(match[1]);
  return Number.isFinite(secs) && secs > 60 ? secs : 3600;
}

/**
 * Zero-dependency cryptographic verifier for Firebase Auth ID Tokens (RS256 JWT).
 * Verifies Google's rotating X.509 public certificates, signature, issuer, audience,
 * expiration, and subject using Node's native crypto and fetch.
 */
export function createFirebaseTokenVerifier({
  projectId,
  certsUrl = DEFAULT_CERTS_URL,
  fetchImpl = globalThis.fetch,
  requireEmailVerified = false,
  clockSkewSec = 300,
} = {}) {
  if (!projectId || typeof projectId !== 'string') {
    throw new Error('FIREBASE_PROJECT_ID is required to create Firebase token verifier.');
  }

  const expectedIssuer = `https://securetoken.google.com/${projectId}`;
  let cachedCerts = null;
  let cacheExpiresAtMs = 0;

  async function getCerts(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cachedCerts && now < cacheExpiresAtMs) {
      return cachedCerts;
    }

    const res = await fetchImpl(certsUrl);
    if (!res.ok) {
      throw new Error(`Failed to fetch Firebase public certificates (HTTP ${res.status}).`);
    }

    const certs = await res.json();
    const maxAgeSec = parseMaxAgeSeconds(res.headers?.get?.('cache-control'));
    cachedCerts = certs;
    cacheExpiresAtMs = now + maxAgeSec * 1000;
    return certs;
  }

  return async function verifyIdToken(idToken) {
    if (!idToken || typeof idToken !== 'string') {
      throw new Error('Token ausente.');
    }

    const trimmed = idToken.trim();
    const parts = trimmed.split('.');
    if (parts.length !== 3) {
      throw new Error('Token JWT malformado.');
    }

    const [headerB64, payloadB64, signatureB64] = parts;
    let header;
    let payload;
    try {
      header = decodeBase64UrlJson(headerB64);
      payload = decodeBase64UrlJson(payloadB64);
    } catch {
      throw new Error('Token JWT inválido.');
    }

    if (header.alg !== 'RS256' || !header.kid) {
      throw new Error('Algoritmo ou kid inválido no token.');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec - 5) {
      throw new Error('Sessão expirada. Faça login novamente.');
    }
    if (typeof payload.iat !== 'number' || payload.iat > nowSec + clockSkewSec) {
      throw new Error('Token emitido no futuro.');
    }
    if (payload.aud !== projectId) {
      throw new Error('Token não pertence a este projeto Firebase.');
    }
    if (payload.iss !== expectedIssuer) {
      throw new Error('Emissor do token inválido.');
    }
    if (!payload.sub || typeof payload.sub !== 'string' || payload.sub.length > 128) {
      throw new Error('Usuário inválido no token.');
    }
    if (requireEmailVerified && payload.email_verified !== true) {
      throw new Error('Verifique seu e-mail antes de jogar.');
    }

    let certs = await getCerts(false);
    let certPem = certs[header.kid];
    if (!certPem) {
      certs = await getCerts(true);
      certPem = certs[header.kid];
    }
    if (!certPem) {
      throw new Error('Chave pública do Firebase não encontrada para este token.');
    }

    const signature = decodeBase64UrlBuffer(signatureB64);
    const signedData = `${headerB64}.${payloadB64}`;
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(signedData);
    verifier.end();

    const valid = verifier.verify(certPem, signature);
    if (!valid) {
      throw new Error('Assinatura do token inválida.');
    }

    return {
      uid: payload.sub,
      email: typeof payload.email === 'string' ? payload.email : '',
      emailVerified: Boolean(payload.email_verified),
      name: typeof payload.name === 'string' ? payload.name : '',
    };
  };
}
