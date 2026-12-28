import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { WsServer } from '../src/wsServer.js';
import { GameRoomManager } from '../src/gameRoomManager.js';
import { createFirebaseTokenVerifier } from '../src/firebaseAuth.js';

function signMockFirebaseJwt(payload, privateKeyPem, kid = 'test-kid-1') {
  const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const header = b64url({ alg: 'RS256', typ: 'JWT', kid });
  const body = b64url(payload);
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${body}`);
  signer.end();
  const sig = signer.sign(privateKeyPem).toString('base64url');
  return `${header}.${body}.${sig}`;
}

test('Firebase RS256 token verifier accepts valid token and rejects tampered/expired tokens', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const projectId = 'ar-laser-tag-test';
  const nowSec = Math.floor(Date.now() / 1000);
  const mockFetch = async () => ({
    ok: true,
    headers: { get: () => 'public, max-age=3600' },
    json: async () => ({ 'test-kid-1': publicKey }),
  });

  const verify = createFirebaseTokenVerifier({ projectId, fetchImpl: mockFetch });

  const validToken = signMockFirebaseJwt(
    {
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'uid_abc123',
      email: 'jogador@exemplo.com',
      email_verified: true,
      iat: nowSec - 10,
      exp: nowSec + 3600,
    },
    privateKey
  );

  const user = await verify(validToken);
  assert.equal(user.uid, 'uid_abc123');
  assert.equal(user.email, 'jogador@exemplo.com');

  // Expired token rejected
  const expiredToken = signMockFirebaseJwt(
    {
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'uid_abc123',
      iat: nowSec - 7200,
      exp: nowSec - 60,
    },
    privateKey
  );
  await assert.rejects(() => verify(expiredToken), /expirada/i);

  // Wrong audience rejected
  const wrongAudToken = signMockFirebaseJwt(
    {
      aud: 'other-project',
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'uid_abc123',
      iat: nowSec - 10,
      exp: nowSec + 3600,
    },
    privateKey
  );
  await assert.rejects(() => verify(wrongAudToken), /projeto Firebase/i);

  // Tampered payload rejected
  const parts = validToken.split('.');
  const tamperedPayload = Buffer.from(
    JSON.stringify({
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'uid_hacker',
      iat: nowSec - 10,
      exp: nowSec + 3600,
    })
  ).toString('base64url');
  await assert.rejects(() => verify(`${parts[0]}.${tamperedPayload}.${parts[2]}`), /Assinatura/i);
});

function connectClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue = [];
    const waiters = [];

    ws.addEventListener('message', (event) => {
      const parsed = JSON.parse(String(event.data));
      if (waiters.length > 0) {
        const next = waiters.shift();
        next(parsed);
      } else {
        queue.push(parsed);
      }
    });

    const api = {
      ws,
      send(obj) {
        ws.send(JSON.stringify(obj));
      },
      nextMessage(predicate = () => true, timeoutMs = 3000) {
        const idx = queue.findIndex(predicate);
        if (idx >= 0) {
          return Promise.resolve(queue.splice(idx, 1)[0]);
        }
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error('Timeout waiting for WS message')), timeoutMs);
          const check = (msg) => {
            if (predicate(msg)) {
              clearTimeout(timer);
              res(msg);
            } else {
              waiters.push(check);
            }
          };
          waiters.push(check);
        });
      },
      close() {
        ws.close();
      },
    };

    ws.addEventListener('open', () => resolve(api));
    ws.addEventListener('error', (err) => reject(err));
  });
}

test('Full PvP Laser Tag flow: lobby, join by code, shots, headshot elimination, flashbang, respawn', async () => {
  const manager = new GameRoomManager({
    constants: {
      COUNTDOWN_SEC: 0,
      RESPAWN_DELAY_SEC: 1,
      MIN_SHOT_INTERVAL_MS: 10,
      DEFAULT_MATCH_DURATION_SEC: 60,
    },
  });

  const server = new WsServer({ statusProvider: () => manager.getStats() });
  server.on('connection', (c) => manager.attachClient(c));
  const addr = await server.listen(0, '127.0.0.1');
  const url = `ws://127.0.0.1:${addr.port}`;

  const p1 = await connectClient(url);
  const p2 = await connectClient(url);

  try {
    const w1 = await p1.nextMessage((m) => m.type === 'welcome');
    const w2 = await p2.nextMessage((m) => m.type === 'welcome');
    assert.ok(w1.playerId);
    assert.ok(w2.playerId);

    // 1. Host creates room
    p1.send({ type: 'create_room', playerName: 'Marcos', mode: 'ffa', shirtColor: 'green' });
    const roomCreated = await p1.nextMessage((m) => m.type === 'room_state');
    assert.equal(roomCreated.roomCode.length, 4);
    assert.equal(roomCreated.players.length, 1);
    assert.equal(roomCreated.players[0].hp, 125);

    // 2. Opponent joins by 4-letter code
    p2.send({
      type: 'join_room',
      roomCode: roomCreated.roomCode,
      playerName: 'Rival',
      shirtColor: 'black',
    });
    const joinedState = await p2.nextMessage((m) => m.type === 'room_state');
    assert.equal(joinedState.players.length, 2);

    // 3. Host starts match
    p1.send({ type: 'start_match' });
    const started = await p1.nextMessage((m) => m.type === 'match_started');
    assert.equal(started.durationSec, 60);

    // 4. Player 1 fires body shot (10 dmg) -> Rival goes from 125 to 115 HP
    p1.send({ type: 'fire_shot', hitDetected: true, targetShirtColor: 'black', isHeadshot: false });
    const shot1 = await p1.nextMessage((m) => m.type === 'shot_result');
    assert.equal(shot1.hit, true);
    assert.equal(shot1.targetId, w2.playerId);
    assert.equal(shot1.damage, 10);
    assert.equal(shot1.targetHp, 115);
    assert.equal(shot1.eliminated, false);

    // 5. Player 1 lands 2 headshots (65 dmg each) -> Eliminates Rival!
    await new Promise((r) => setTimeout(r, 20));
    p1.send({ type: 'fire_shot', hitDetected: true, targetShirtColor: 'black', isHeadshot: true });
    const shot2 = await p1.nextMessage((m) => m.type === 'shot_result');
    assert.equal(shot2.damage, 65);
    assert.equal(shot2.targetHp, 50);

    await new Promise((r) => setTimeout(r, 20));
    p1.send({ type: 'fire_shot', hitDetected: true, targetShirtColor: 'black', isHeadshot: true });
    const shot3 = await p1.nextMessage((m) => m.type === 'shot_result');
    assert.equal(shot3.targetHp, 0);
    assert.equal(shot3.eliminated, true);

    const elim = await p2.nextMessage((m) => m.type === 'player_eliminated');
    assert.equal(elim.killerId, w1.playerId);
    assert.equal(elim.victimId, w2.playerId);

    // 6. Wait for auto-respawn (1s)
    const respawn = await p2.nextMessage((m) => m.type === 'player_respawned', 2500);
    assert.equal(respawn.playerId, w2.playerId);
    assert.equal(respawn.hp, 125);

    // 7. Flashbang power-up
    p2.send({ type: 'use_powerup', powerup: 'flashbang' });
    const flash = await p1.nextMessage((m) => m.type === 'powerup_effect');
    assert.equal(flash.powerup, 'flashbang');
    assert.equal(flash.targetId, w1.playerId);
  } finally {
    p1.close();
    p2.close();
    manager.dispose();
    await server.close();
  }
});
