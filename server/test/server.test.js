import test from 'node:test';
import assert from 'node:assert/strict';
import { WsServer } from '../src/wsServer.js';
import { GameRoomManager } from '../src/gameRoomManager.js';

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
