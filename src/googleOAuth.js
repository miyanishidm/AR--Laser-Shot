import crypto from 'node:crypto';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FIREBASE_IDP_URL = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp';

const SESSION_TTL_MS = 3 * 60 * 1000;
const MAX_PENDING_SESSIONS = 200;

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderResultHtml({ ok, title, subtitle }) {
  const accent = ok ? '#22c55e' : '#ef4444';
  const icon = ok ? '&#10004;' : '&#10006;';
  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)} — AR Laser Tag</title>
  <style>
    body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:#0b1220; color:#f8fafc;
           display:flex; align-items:center; justify-content:center; min-height:100vh; padding:24px; }
    .card { max-width:440px; width:100%; background:#111c30; border:1px solid #1e293b; border-radius:16px;
            padding:28px; text-align:center; box-shadow:0 20px 50px rgba(0,0,0,0.45); }
    .badge { width:64px; height:64px; border-radius:999px; background:${accent}22; color:${accent};
             display:flex; align-items:center; justify-content:center; font-size:32px; margin:0 auto 16px; }
    h1 { font-size:22px; margin:0 0 10px; }
    p { font-size:15px; color:#cbd5e1; line-height:1.5; margin:0; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">${icon}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(subtitle)}</p>
  </div>
</body>
</html>`;
}

function getBaseUrl(req, configuredBaseUrl) {
  if (configuredBaseUrl) return configuredBaseUrl.replace(/\/+$/, '');
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto = typeof protoHeader === 'string' ? protoHeader.split(',')[0].trim() : 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:6060';
  return `${proto}://${host}`;
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

/**
 * Zero-dependency Google OAuth 2.0 -> Firebase Auth (signInWithIdp) HTTP handler.
 * Lets Unity Android/iOS/Desktop clients sign in with Gmail via the system browser
 * without shipping GOOGLE_CLIENT_SECRET in the app or installing native SDKs.
 */
export function createGoogleOAuthHandler({
  googleClientId = '',
  googleClientSecret = '',
  firebaseWebApiKey = '',
  publicBaseUrl = '',
  fetchImpl = globalThis.fetch,
} = {}) {
  const clientId = String(googleClientId || '').trim();
  const clientSecret = String(googleClientSecret || '').trim();
  const apiKey = String(firebaseWebApiKey || '').trim();
  const baseOverride = String(publicBaseUrl || '').trim();

  const isConfigured = Boolean(clientId && clientSecret && apiKey);
  const sessions = new Map(); // state -> { pollToken, status, createdAtMs, authData, error }

  function cleanupExpired() {
    const now = Date.now();
    for (const [state, sess] of sessions.entries()) {
      if (now - sess.createdAtMs > SESSION_TTL_MS) {
        sessions.delete(state);
      }
    }
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    if (!pathname.startsWith('/auth/google/')) {
      return false;
    }

    cleanupExpired();

    // 1. POST /auth/google/init -> creates one-time state + secret pollToken
    if (pathname === '/auth/google/init' && req.method === 'POST') {
      if (!isConfigured) {
        sendJson(res, 503, {
          ok: false,
          error:
            'Login com Google ainda não configurado no servidor (defina GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET e FIREBASE_WEB_API_KEY no Render).',
        });
        return true;
      }

      if (sessions.size >= MAX_PENDING_SESSIONS) {
        sendJson(res, 429, {
          ok: false,
          error: 'Muitos logins simultâneos. Tente novamente em instantes.',
        });
        return true;
      }

      const state = crypto.randomBytes(24).toString('hex');
      const pollToken = crypto.randomBytes(24).toString('hex');
      sessions.set(state, {
        pollToken,
        status: 'pending',
        createdAtMs: Date.now(),
        authData: null,
        error: '',
      });

      const baseUrl = getBaseUrl(req, baseOverride);
      sendJson(res, 200, {
        ok: true,
        state,
        pollToken,
        authUrl: `${baseUrl}/auth/google/start?state=${encodeURIComponent(state)}`,
      });
      return true;
    }

    // 2. GET /auth/google/start?state=... -> redirects browser to Google Accounts
    if (pathname === '/auth/google/start' && req.method === 'GET') {
      const state = url.searchParams.get('state') || '';
      const session = sessions.get(state);
      if (!isConfigured || !session || session.status !== 'pending') {
        sendHtml(
          res,
          400,
          renderResultHtml({
            ok: false,
            title: 'Link de login expirado',
            subtitle: 'Volte ao jogo AR Laser Tag e toque em "Entrar com Google" novamente.',
          })
        );
        return true;
      }

      const baseUrl = getBaseUrl(req, baseOverride);
      const redirectUri = `${baseUrl}/auth/google/callback`;
      const googleUrl = new URL(GOOGLE_AUTH_URL);
      googleUrl.searchParams.set('client_id', clientId);
      googleUrl.searchParams.set('redirect_uri', redirectUri);
      googleUrl.searchParams.set('response_type', 'code');
      googleUrl.searchParams.set('scope', 'openid email profile');
      googleUrl.searchParams.set('state', state);
      googleUrl.searchParams.set('prompt', 'select_account');

      res.writeHead(302, {
        Location: googleUrl.toString(),
        'Cache-Control': 'no-store',
      });
      res.end();
      return true;
    }

    // 3. GET /auth/google/callback?code=...&state=... -> exchanges Google code -> Firebase ID token
    if (pathname === '/auth/google/callback' && req.method === 'GET') {
      const state = url.searchParams.get('state') || '';
      const code = url.searchParams.get('code') || '';
      const oauthError = url.searchParams.get('error') || '';
      const session = sessions.get(state);

      if (!session) {
        sendHtml(
          res,
          400,
          renderResultHtml({
            ok: false,
            title: 'Sessão de login expirada',
            subtitle: 'Volte ao app AR Laser Tag e tente novamente.',
          })
        );
        return true;
      }

      if (oauthError || !code) {
        session.status = 'error';
        session.error = oauthError === 'access_denied' ? 'Login com Google cancelado.' : `Erro Google: ${oauthError || 'código ausente'}`;
        sendHtml(
          res,
          400,
          renderResultHtml({
            ok: false,
            title: 'Login cancelado',
            subtitle: 'Você pode fechar esta aba e voltar para o AR Laser Tag.',
          })
        );
        return true;
      }

      try {
        const baseUrl = getBaseUrl(req, baseOverride);
        const redirectUri = `${baseUrl}/auth/google/callback`;

        // Exchange authorization code for Google id_token
        const tokenForm = new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        });

        const googleRes = await fetchImpl(GOOGLE_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: tokenForm.toString(),
        });
        const googleJson = await googleRes.json();
        if (!googleRes.ok || !googleJson.id_token) {
          throw new Error(googleJson.error_description || googleJson.error || 'Falha ao trocar código com o Google.');
        }

        // Exchange Google id_token for Firebase Auth session (creates/signs in user in Firebase Auth)
        const fbRes = await fetchImpl(`${FIREBASE_IDP_URL}?key=${encodeURIComponent(apiKey)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            postBody: `id_token=${encodeURIComponent(googleJson.id_token)}&providerId=google.com`,
            requestUri: redirectUri,
            returnIdpCredential: true,
            returnSecureToken: true,
          }),
        });
        const fbJson = await fbRes.json();
        if (!fbRes.ok || !fbJson.idToken) {
          throw new Error(fbJson?.error?.message || 'Falha ao autenticar conta Google no Firebase.');
        }

        session.status = 'completed';
        session.authData = {
          idToken: fbJson.idToken,
          refreshToken: fbJson.refreshToken || '',
          expiresIn: String(fbJson.expiresIn || '3600'),
          localId: fbJson.localId || '',
          email: fbJson.email || '',
          displayName: fbJson.displayName || fbJson.fullName || '',
        };

        sendHtml(
          res,
          200,
          renderResultHtml({
            ok: true,
            title: 'Login com Google concluído!',
            subtitle: `Conectado como ${session.authData.email}. Agora volte para o aplicativo AR Laser Tag para jogar!`,
          })
        );
      } catch (err) {
        session.status = 'error';
        session.error = err?.message || 'Falha ao autenticar com o Google.';
        sendHtml(
          res,
          500,
          renderResultHtml({
            ok: false,
            title: 'Erro no login com Google',
            subtitle: `${session.error} Volte ao app e tente novamente.`,
          })
        );
      }
      return true;
    }

    // 4. GET /auth/google/poll?state=... (requires X-Poll-Token header) -> returns one-time Firebase session
    if (pathname === '/auth/google/poll' && req.method === 'GET') {
      const state = url.searchParams.get('state') || '';
      const pollToken = String(req.headers['x-poll-token'] || '');
      const session = sessions.get(state);

      if (!session) {
        sendJson(res, 404, { status: 'expired', error: 'Sessão expirada.' });
        return true;
      }

      const tokenMatches =
        pollToken.length === session.pollToken.length &&
        crypto.timingSafeEqual(Buffer.from(pollToken), Buffer.from(session.pollToken));
      if (!tokenMatches) {
        sendJson(res, 403, { status: 'forbidden', error: 'Token de verificação inválido.' });
        return true;
      }

      if (session.status === 'pending') {
        sendJson(res, 200, { status: 'pending' });
        return true;
      }

      sessions.delete(state); // One-time read

      if (session.status === 'completed' && session.authData) {
        sendJson(res, 200, {
          status: 'completed',
          ...session.authData,
        });
        return true;
      }

      sendJson(res, 200, {
        status: 'error',
        error: session.error || 'Falha no login com Google.',
      });
      return true;
    }

    return false;
  }

  return {
    isConfigured,
    handleRequest,
  };
}
