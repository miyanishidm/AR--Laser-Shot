import crypto from 'node:crypto';

export const GAME_CONSTANTS = {
  MAX_ROOMS: 50,
  MAX_PLAYERS_PER_ROOM: 6,
  MIN_PLAYERS_TO_START: 2,
  DEFAULT_MATCH_DURATION_SEC: 180,
  COUNTDOWN_SEC: 3,
  MAX_HP: 125,
  BODY_SHOT_DAMAGE: 10,
  HEADSHOT_DAMAGE: 65,
  RESPAWN_DELAY_SEC: 5,
  MIN_SHOT_INTERVAL_MS: 240,
  MAX_FAILED_JOIN_ATTEMPTS_PER_MIN: 8,
  FLASHBANG_DURATION_SEC: 2.5,
  FLASHBANG_COOLDOWN_MS: 18000,
  COOLDOWN_BOOST_COOLDOWN_MS: 15000,
  KILL_SCORE: 100,
  HEADSHOT_BONUS_SCORE: 50,
  HIT_SCORE: 15,
  MAX_GPS_ENGAGEMENT_METERS: 120,
  BASE_AIM_CONE_DEG: 28,
  MAX_GPS_ACCURACY_FOR_LOCK_METERS: 30,
};

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function toDeg(rad) {
  return (rad * 180) / Math.PI;
}

export function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function bearingDegrees(lat1, lon1, lat2, lon2) {
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLon = toRad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLon);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

export function shortestAngleDiffDeg(a, b) {
  return ((b - a + 540) % 360) - 180;
}

const VALID_SHIRT_COLORS = new Set(['red', 'blue', 'green', 'yellow', 'black', 'white']);
const VALID_MARKERS = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'];
const VALID_MARKER_SET = new Set(VALID_MARKERS);
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function sanitizeMarkerId(markerId) {
  const m = String(markerId || '').trim().toUpperCase();
  return VALID_MARKER_SET.has(m) ? m : '';
}

function pickAvailableMarker(room, requestedMarkerId, excludePlayerId = null) {
  const used = new Set();
  if (room && room.players) {
    for (const p of room.players.values()) {
      if (p.id === excludePlayerId) continue;
      if (p.markerId) used.add(p.markerId);
    }
  }
  const req = sanitizeMarkerId(requestedMarkerId);
  if (req && !used.has(req)) return req;
  for (const m of VALID_MARKERS) {
    if (!used.has(m)) return m;
  }
  return req || 'P1';
}

function generateRoomCode(existingRooms) {
  for (let attempt = 0; attempt < 50; attempt++) {
    let code = '';
    const bytes = crypto.randomBytes(4);
    for (let i = 0; i < 4; i++) {
      code += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
    }
    if (!existingRooms.has(code)) return code;
  }
  return `R${Date.now().toString().slice(-3)}`;
}

function sanitizeName(name, fallback) {
  const cleaned = String(name || '')
    .trim()
    .replace(/[^\p{L}\p{N}_\-\s]/gu, '')
    .slice(0, 18);
  return cleaned.length > 0 ? cleaned : fallback;
}

function sanitizeColor(color) {
  const c = String(color || '').toLowerCase();
  return VALID_SHIRT_COLORS.has(c) ? c : 'black';
}

export class GameRoomManager {
  constructor(options = {}) {
    this.rooms = new Map(); // roomCode -> Room
    this.clientToRoom = new Map(); // clientId -> roomCode
    this.clients = new Map(); // clientId -> WsClient
    this.failedJoinTracker = new Map(); // clientId -> { windowStartMs, count }
    this.authVerifier = options.authVerifier || null;
    this.constants = { ...GAME_CONSTANTS, ...(options.constants || {}) };
  }

  getStats() {
    return {
      activeRooms: this.rooms.size,
      activePlayers: this.clients.size,
    };
  }

  attachClient(client) {
    this.clients.set(client.id, client);

    client.sendJson({
      type: 'welcome',
      playerId: client.id,
      serverTime: Date.now(),
      authRequired: Boolean(this.authVerifier),
      authenticated: Boolean(client.authenticated),
      email: client.user?.email || '',
    });

    if (client.authenticated && client.user) {
      client.sendJson({
        type: 'auth_ok',
        uid: client.user.uid,
        email: client.user.email,
      });
    }

    client.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        this._sendError(client, 'INVALID_JSON', 'Payload must be valid JSON.');
        return;
      }
      void this._handleMessage(client, msg);
    });

    client.on('close', () => {
      this._handleDisconnect(client.id);
      this.failedJoinTracker.delete(client.id);
      this.clients.delete(client.id);
    });
  }

  dispose() {
    for (const room of this.rooms.values()) {
      this._clearRoomTimers(room);
    }
    this.rooms.clear();
    this.clientToRoom.clear();
  }

  _sendError(client, code, message) {
    client.sendJson({ type: 'error', code, message });
  }

  async _handleMessage(client, msg) {
    if (!msg || typeof msg.type !== 'string') {
      this._sendError(client, 'INVALID_MESSAGE', 'Missing message type.');
      return;
    }

    if (msg.type === 'ping') {
      client.sendJson({
        type: 'pong',
        clientTime: msg.clientTime || 0,
        serverTime: Date.now(),
      });
      return;
    }

    if (msg.type === 'auth') {
      await this._authenticateClient(client, msg);
      return;
    }

    if (this.authVerifier && !client.authenticated) {
      this._sendError(client, 'AUTH_REQUIRED', 'Faça login com e-mail antes de jogar.');
      return;
    }

    switch (msg.type) {
      case 'create_room':
        this._createRoom(client, msg);
        break;
      case 'join_room':
        this._joinRoom(client, msg);
        break;
      case 'set_ready':
        this._setReady(client, msg);
        break;
      case 'start_match':
        this._startMatch(client);
        break;
      case 'fire_shot':
        this._fireShot(client, msg);
        break;
      case 'use_powerup':
        this._usePowerup(client, msg);
        break;
      case 'pose_update':
        this._updatePose(client, msg);
        break;
      case 'leave_room':
        this._handleDisconnect(client.id);
        break;
      default:
        this._sendError(client, 'UNKNOWN_TYPE', `Unknown message type: ${msg.type}`);
    }
  }

  async _authenticateClient(client, msg) {
    if (!this.authVerifier) {
      client.authenticated = true;
      client.sendJson({ type: 'auth_ok', uid: client.id, email: '' });
      return;
    }

    try {
      const user = await this.authVerifier(msg.idToken);
      client.user = user;
      client.authenticated = true;
      client.sendJson({
        type: 'auth_ok',
        uid: user.uid,
        email: user.email,
      });
    } catch (err) {
      this._sendError(client, 'AUTH_FAILED', err?.message || 'Token de login inválido.');
      client.close(4003, 'Authentication failed');
    }
  }

  _createRoom(client, msg) {
    // Leave existing room if any
    this._handleDisconnect(client.id);

    if (this.rooms.size >= this.constants.MAX_ROOMS) {
      this._sendError(client, 'SERVER_FULL', 'Limite máximo de salas ativas atingido.');
      return;
    }

    const roomCode = generateRoomCode(this.rooms);
    const mode = msg.mode === 'teams' ? 'teams' : 'ffa';
    const duration = Number(msg.matchDurationSec) || this.constants.DEFAULT_MATCH_DURATION_SEC;
    const clampedDuration = Math.max(30, Math.min(900, Math.floor(duration)));

    const player = this._makePlayer(client.id, {
      name: sanitizeName(msg.playerName, 'Host'),
      team: mode === 'teams' ? 'alpha' : 'none',
      shirtColor: sanitizeColor(msg.shirtColor),
      markerId: sanitizeMarkerId(msg.markerId) || 'P1',
      ready: true,
    });

    const room = {
      code: roomCode,
      hostId: client.id,
      mode,
      state: 'lobby', // lobby | countdown | playing | ended
      matchDurationSec: clampedDuration,
      remainingSec: clampedDuration,
      alphaScore: 0,
      bravoScore: 0,
      players: new Map([[client.id, player]]),
      timers: new Set(),
      tickInterval: null,
    };

    this.rooms.set(roomCode, room);
    this.clientToRoom.set(client.id, roomCode);
    this._broadcastRoomState(room);
  }

  _joinRoom(client, msg) {
    const now = Date.now();
    let tracker = this.failedJoinTracker.get(client.id);
    if (!tracker || now - tracker.windowStartMs > 60_000) {
      tracker = { windowStartMs: now, count: 0 };
      this.failedJoinTracker.set(client.id, tracker);
    }
    if (tracker.count >= this.constants.MAX_FAILED_JOIN_ATTEMPTS_PER_MIN) {
      this._sendError(client, 'TOO_MANY_ATTEMPTS', 'Muitas tentativas inválidas. Aguarde 1 minuto.');
      return;
    }

    const code = String(msg.roomCode || '').trim().toUpperCase();
    const room = this.rooms.get(code);
    if (!room) {
      tracker.count += 1;
      this._sendError(client, 'ROOM_NOT_FOUND', `Sala "${code}" não encontrada.`);
      return;
    }
    if (room.players.size >= this.constants.MAX_PLAYERS_PER_ROOM) {
      this._sendError(client, 'ROOM_FULL', 'Sala cheia (máximo 6 jogadores).');
      return;
    }
    if (room.state !== 'lobby') {
      this._sendError(client, 'MATCH_IN_PROGRESS', 'A partida já começou.');
      return;
    }

    this._handleDisconnect(client.id);

    let team = 'none';
    if (room.mode === 'teams') {
      if (msg.team === 'alpha' || msg.team === 'bravo') {
        team = msg.team;
      } else {
        // Auto-balance team
        let alphaCount = 0;
        let bravoCount = 0;
        for (const p of room.players.values()) {
          if (p.team === 'alpha') alphaCount++;
          else if (p.team === 'bravo') bravoCount++;
        }
        team = alphaCount <= bravoCount ? 'alpha' : 'bravo';
      }
    }

    const assignedMarker = pickAvailableMarker(room, msg.markerId);
    const player = this._makePlayer(client.id, {
      name: sanitizeName(msg.playerName, `Player ${room.players.size + 1}`),
      team,
      shirtColor: sanitizeColor(msg.shirtColor),
      markerId: assignedMarker,
      ready: false,
    });

    room.players.set(client.id, player);
    this.clientToRoom.set(client.id, code);
    this._broadcastRoomState(room);
  }

  _setReady(client, msg) {
    const room = this._getRoomForClient(client.id);
    if (!room || room.state !== 'lobby') return;

    const player = room.players.get(client.id);
    if (!player) return;

    if (typeof msg.ready === 'boolean') player.ready = msg.ready;
    if (msg.shirtColor) player.shirtColor = sanitizeColor(msg.shirtColor);
    if (msg.markerId) {
      const requested = sanitizeMarkerId(msg.markerId);
      if (requested) {
        const takenBy = Array.from(room.players.values()).find(
          (p) => p.id !== client.id && p.markerId === requested
        );
        if (takenBy) {
          this._sendError(client, 'MARKER_IN_USE', `Crachá ${requested} já está sendo usado por ${takenBy.name}.`);
        } else {
          player.markerId = requested;
        }
      }
    }
    if (room.mode === 'teams' && (msg.team === 'alpha' || msg.team === 'bravo')) {
      player.team = msg.team;
    }
    this._broadcastRoomState(room);
  }

  _startMatch(client) {
    const room = this._getRoomForClient(client.id);
    if (!room) {
      this._sendError(client, 'NOT_IN_ROOM', 'Você não está em uma sala.');
      return;
    }
    if (room.hostId !== client.id) {
      this._sendError(client, 'NOT_HOST', 'Apenas o host pode iniciar a partida.');
      return;
    }
    if (room.state !== 'lobby' && room.state !== 'ended') {
      this._sendError(client, 'INVALID_STATE', 'Partida já em andamento.');
      return;
    }
    if (room.players.size < this.constants.MIN_PLAYERS_TO_START) {
      this._sendError(
        client,
        'NOT_ENOUGH_PLAYERS',
        `São necessários pelo menos ${this.constants.MIN_PLAYERS_TO_START} jogadores para iniciar.`
      );
      return;
    }

    this._clearRoomTimers(room);
    room.state = 'countdown';
    room.remainingSec = room.matchDurationSec;
    room.alphaScore = 0;
    room.bravoScore = 0;

    for (const p of room.players.values()) {
      p.hp = this.constants.MAX_HP;
      p.maxHp = this.constants.MAX_HP;
      p.kills = 0;
      p.deaths = 0;
      p.score = 0;
      p.alive = true;
      p.respawnSec = 0;
      p.lastShotAtMs = 0;
      p.flashedUntilMs = 0;
      p.lastFlashbangAtMs = 0;
      p.lastCooldownBoostAtMs = 0;
    }

    this._broadcastRoomState(room);

    let secondsLeft = this.constants.COUNTDOWN_SEC;
    if (secondsLeft <= 0) {
      this._beginPlaying(room);
      return;
    }

    this._broadcast(room, { type: 'countdown', secondsLeft });

    const countdownInterval = setInterval(() => {
      secondsLeft -= 1;
      if (secondsLeft > 0) {
        this._broadcast(room, { type: 'countdown', secondsLeft });
      } else {
        clearInterval(countdownInterval);
        room.timers.delete(countdownInterval);
        this._beginPlaying(room);
      }
    }, 1000);
    room.timers.add(countdownInterval);
  }

  _beginPlaying(room) {
    if (!this.rooms.has(room.code)) return;
    room.state = 'playing';
    room.remainingSec = room.matchDurationSec;

    this._broadcast(room, {
      type: 'match_started',
      durationSec: room.matchDurationSec,
      startedAtMs: Date.now(),
    });
    this._broadcastRoomState(room);

    room.tickInterval = setInterval(() => {
      if (room.state !== 'playing') return;
      room.remainingSec = Math.max(0, room.remainingSec - 1);

      // Update respawn countdowns
      for (const p of room.players.values()) {
        if (!p.alive && p.respawnSec > 0) {
          p.respawnSec -= 1;
          if (p.respawnSec <= 0) {
            p.alive = true;
            p.hp = p.maxHp;
            p.respawnSec = 0;
            this._broadcast(room, {
              type: 'player_respawned',
              playerId: p.id,
              hp: p.hp,
            });
          }
        }
      }

      if (room.remainingSec <= 0) {
        this._endMatch(room, 'time_up');
      } else {
        this._broadcastRoomState(room);
      }
    }, 1000);
    room.timers.add(room.tickInterval);
  }

  _fireShot(client, msg) {
    const room = this._getRoomForClient(client.id);
    if (!room || room.state !== 'playing') return;

    const shooter = room.players.get(client.id);
    if (!shooter || !shooter.alive) return;

    const now = Date.now();
    if (now - shooter.lastShotAtMs < this.constants.MIN_SHOT_INTERVAL_MS) {
      return; // Fire rate cap
    }
    shooter.lastShotAtMs = now;

    // Resolve target if client detected a human candidate under the crosshair
    const hitDetected = Boolean(msg.hitDetected || msg.targetPlayerId);
    const target = hitDetected ? this._resolveTarget(room, shooter, msg) : null;

    if (!target) {
      this._broadcast(room, {
        type: 'shot_result',
        shooterId: shooter.id,
        shooterName: shooter.name,
        targetId: '',
        targetName: '',
        hit: false,
        damage: 0,
        isHeadshot: false,
        targetHp: 0,
        eliminated: false,
      });
      return;
    }

    const isHeadshot = Boolean(msg.isHeadshot);
    const damage = isHeadshot ? this.constants.HEADSHOT_DAMAGE : this.constants.BODY_SHOT_DAMAGE;
    target.hp = Math.max(0, target.hp - damage);
    shooter.score += this.constants.HIT_SCORE;

    let eliminated = false;
    if (target.hp <= 0) {
      eliminated = true;
      target.alive = false;
      target.respawnSec = this.constants.RESPAWN_DELAY_SEC;
      target.deaths += 1;
      shooter.kills += 1;
      shooter.score +=
        this.constants.KILL_SCORE + (isHeadshot ? this.constants.HEADSHOT_BONUS_SCORE : 0);

      if (room.mode === 'teams') {
        if (shooter.team === 'alpha') room.alphaScore += 1;
        else if (shooter.team === 'bravo') room.bravoScore += 1;
      }
    }

    this._broadcast(room, {
      type: 'shot_result',
      shooterId: shooter.id,
      shooterName: shooter.name,
      targetId: target.id,
      targetName: target.name,
      hit: true,
      damage,
      isHeadshot,
      targetHp: target.hp,
      eliminated,
    });

    if (eliminated) {
      this._broadcast(room, {
        type: 'player_eliminated',
        killerId: shooter.id,
        killerName: shooter.name,
        victimId: target.id,
        victimName: target.name,
        respawnSec: target.respawnSec,
        isHeadshot,
      });
    }

    this._broadcastRoomState(room);
  }

  _updatePose(client, msg) {
    const room = this._getRoomForClient(client.id);
    if (!room) return;
    const player = room.players.get(client.id);
    if (!player) return;

    const hasGps = Boolean(msg.hasGps);
    const lat = Number(msg.lat);
    const lon = Number(msg.lon);
    const accuracy = Number(msg.accuracy);
    const headingDeg = Number(msg.headingDeg);

    if (hasGps && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      player.hasGps = true;
      player.lat = lat;
      player.lon = lon;
      player.accuracy = Number.isFinite(accuracy) && accuracy >= 0 ? Math.min(accuracy, 500) : 15;
    } else if (!hasGps) {
      player.hasGps = false;
    }

    if (Number.isFinite(headingDeg)) {
      player.headingDeg = ((headingDeg % 360) + 360) % 360;
    }
    player.poseUpdatedAtMs = Date.now();

    // Throttle broadcast of live positions per room (~3 Hz max)
    const now = Date.now();
    if (!room.lastPoseBroadcastMs || now - room.lastPoseBroadcastMs >= 320) {
      room.lastPoseBroadcastMs = now;
      this._broadcastPositions(room);
    }
  }

  _broadcastPositions(room) {
    this._broadcast(room, {
      type: 'positions_update',
      players: Array.from(room.players.values()).map((p) => ({
        id: p.id,
        name: p.name,
        team: p.team,
        alive: p.alive,
        hasGps: p.hasGps,
        lat: p.lat,
        lon: p.lon,
        accuracy: p.accuracy,
        headingDeg: p.headingDeg,
      })),
    });
  }

  /**
   * Strictly resolves which opponent was hit by the AR camera crosshair:
   * 1. Explicit targetPlayerId (verified against alive opponents; never hits allies or self)
   * 2. Exact AR Marker ID (P1..P6) if provided
   * 3. Exact shirtColor sampled inside YOLOv8n-pose torso box (blocks allies, ignores bystanders)
   * Zero blind 1v1 auto-hit!
   */
  _resolveTarget(room, shooter, msg) {
    const aliveOpponents = [];
    const aliveAllies = [];
    for (const p of room.players.values()) {
      if (p.id === shooter.id) continue;
      if (!p.alive) continue;
      if (room.mode === 'teams' && p.team === shooter.team) {
        aliveAllies.push(p);
        continue;
      }
      aliveOpponents.push(p);
    }

    if (aliveOpponents.length === 0) return null;

    if (msg.targetPlayerId) {
      const exact = aliveOpponents.find((p) => p.id === msg.targetPlayerId);
      return exact || null;
    }

    const markerId = sanitizeMarkerId(msg.targetMarkerId);
    if (markerId) {
      if (aliveAllies.some((p) => p.markerId === markerId)) return null;
      const byMarker = aliveOpponents.find((p) => p.markerId === markerId);
      return byMarker || null;
    }

    if (msg.targetShirtColor) {
      const color = String(msg.targetShirtColor).toLowerCase().trim();
      const byShirt = aliveOpponents.find((p) => p.shirtColor === color);
      if (byShirt) return byShirt;
      if (aliveAllies.some((p) => p.shirtColor === color)) return null;
    }

    return null;
  }

  _hasReliableGps(player) {
    if (!player || !player.hasGps) return false;
    if (typeof player.lat !== 'number' || typeof player.lon !== 'number') return false;
    if (player.lat === 0 && player.lon === 0) return false;
    return (player.accuracy ?? 999) <= this.constants.MAX_GPS_ACCURACY_FOR_LOCK_METERS;
  }

  _findBestSpatialTargetInCone(shooter, aliveOpponents, aliveAllies) {
    let best = null;
    const candidates = [
      ...aliveOpponents.map((p) => ({ player: p, isAlly: false })),
      ...aliveAllies.map((p) => ({ player: p, isAlly: true })),
    ];

    for (const item of candidates) {
      const target = item.player;
      if (!this._hasReliableGps(target)) continue;

      const dist = haversineMeters(shooter.lat, shooter.lon, target.lat, target.lon);
      if (dist > this.constants.MAX_GPS_ENGAGEMENT_METERS) continue;

      const combinedAcc = (shooter.accuracy || 5) + (target.accuracy || 5);
      // Skip strict angular filtering when phones are closer than their overlapping GPS error circles
      if (dist <= combinedAcc * 0.9) continue;

      const bearing = bearingDegrees(shooter.lat, shooter.lon, target.lat, target.lon);
      const angleDiff = Math.abs(shortestAngleDiffDeg(shooter.headingDeg, bearing));
      const coneDeg = Math.min(65, this.constants.BASE_AIM_CONE_DEG + toDeg(Math.atan2(combinedAcc, dist)));

      if (angleDiff > coneDeg) continue;

      // Score favors smallest angular error first, then closer player (an ally standing right in front blocks!)
      const score = angleDiff * 2.0 + dist * 0.35;
      if (!best || score < best.score) {
        best = { ...item, dist, angleDiff, score };
      }
    }

    return best;
  }

  _usePowerup(client, msg) {
    const room = this._getRoomForClient(client.id);
    if (!room || room.state !== 'playing') return;

    const player = room.players.get(client.id);
    if (!player || !player.alive) return;

    const now = Date.now();
    const powerup = String(msg.powerup || '').toLowerCase();

    if (powerup === 'flashbang') {
      if (now - player.lastFlashbangAtMs < this.constants.FLASHBANG_COOLDOWN_MS) {
        this._sendError(client, 'POWERUP_COOLDOWN', 'Flashbang em recarga.');
        return;
      }
      player.lastFlashbangAtMs = now;

      const target = this._resolveTarget(room, player, msg);
      const targetId = target ? target.id : 'all_opponents';
      const durationSec = this.constants.FLASHBANG_DURATION_SEC;

      for (const p of room.players.values()) {
        if (p.id === player.id) continue;
        if (room.mode === 'teams' && p.team === player.team) continue;
        if (!target || p.id === target.id) {
          p.flashedUntilMs = now + durationSec * 1000;
        }
      }

      this._broadcast(room, {
        type: 'powerup_effect',
        sourceId: player.id,
        sourceName: player.name,
        powerup: 'flashbang',
        targetId,
        durationSec,
      });
      this._broadcastRoomState(room);
    } else if (powerup === 'cooldown') {
      if (now - player.lastCooldownBoostAtMs < this.constants.COOLDOWN_BOOST_COOLDOWN_MS) {
        this._sendError(client, 'POWERUP_COOLDOWN', 'Resfriamento em recarga.');
        return;
      }
      player.lastCooldownBoostAtMs = now;

      this._broadcast(room, {
        type: 'powerup_effect',
        sourceId: player.id,
        sourceName: player.name,
        powerup: 'cooldown',
        targetId: player.id,
        durationSec: 0,
      });
    }
  }

  _endMatch(room, reason) {
    this._clearRoomTimers(room);
    room.state = 'ended';

    const ranked = Array.from(room.players.values()).sort(
      (a, b) => b.score - a.score || b.kills - a.kills || a.deaths - b.deaths
    );

    let winnerName = ranked[0]?.name || 'Empate';
    let winnerTeam = 'none';

    if (room.mode === 'teams') {
      if (room.alphaScore > room.bravoScore) {
        winnerTeam = 'alpha';
        winnerName = 'Time Alpha';
      } else if (room.bravoScore > room.alphaScore) {
        winnerTeam = 'bravo';
        winnerName = 'Time Bravo';
      } else {
        winnerTeam = 'draw';
        winnerName = 'Empate';
      }
    }

    this._broadcast(room, {
      type: 'match_ended',
      winnerName,
      winnerTeam,
      reason,
      players: ranked.map((p) => this._serializePlayer(p)),
    });
    this._broadcastRoomState(room);
  }

  _handleDisconnect(clientId) {
    const code = this.clientToRoom.get(clientId);
    if (!code) return;
    this.clientToRoom.delete(clientId);

    const room = this.rooms.get(code);
    if (!room) return;

    room.players.delete(clientId);
    if (room.players.size === 0) {
      this._clearRoomTimers(room);
      this.rooms.delete(code);
      return;
    }

    if (room.hostId === clientId) {
      const nextHost = room.players.keys().next().value;
      room.hostId = nextHost;
    }

    if (room.state === 'playing' && room.players.size < this.constants.MIN_PLAYERS_TO_START) {
      this._endMatch(room, 'opponent_left');
      return;
    }

    this._broadcastRoomState(room);
  }

  _getRoomForClient(clientId) {
    const code = this.clientToRoom.get(clientId);
    return code ? this.rooms.get(code) : null;
  }

  _makePlayer(id, { name, team, shirtColor, markerId, ready }) {
    return {
      id,
      name,
      team,
      shirtColor,
      markerId: sanitizeMarkerId(markerId) || 'P1',
      ready,
      hp: this.constants.MAX_HP,
      maxHp: this.constants.MAX_HP,
      kills: 0,
      deaths: 0,
      score: 0,
      alive: true,
      respawnSec: 0,
      lastShotAtMs: 0,
      flashedUntilMs: 0,
      lastFlashbangAtMs: 0,
      lastCooldownBoostAtMs: 0,
      hasGps: false,
      lat: 0,
      lon: 0,
      accuracy: 999,
      headingDeg: 0,
      poseUpdatedAtMs: 0,
    };
  }

  _serializePlayer(p) {
    return {
      id: p.id,
      name: p.name,
      team: p.team,
      shirtColor: p.shirtColor,
      markerId: p.markerId,
      ready: p.ready,
      hp: p.hp,
      maxHp: p.maxHp,
      kills: p.kills,
      deaths: p.deaths,
      score: p.score,
      alive: p.alive,
      respawnSec: p.respawnSec,
      flashedUntilMs: p.flashedUntilMs,
      hasGps: p.hasGps,
      lat: p.lat,
      lon: p.lon,
      accuracy: p.accuracy,
      headingDeg: p.headingDeg,
    };
  }

  _broadcastRoomState(room) {
    this._broadcast(room, {
      type: 'room_state',
      roomCode: room.code,
      hostId: room.hostId,
      mode: room.mode,
      state: room.state,
      remainingSec: room.remainingSec,
      matchDurationSec: room.matchDurationSec,
      alphaScore: room.alphaScore,
      bravoScore: room.bravoScore,
      players: Array.from(room.players.values()).map((p) => this._serializePlayer(p)),
    });
  }

  _broadcast(room, payload) {
    const text = JSON.stringify(payload);
    for (const playerId of room.players.keys()) {
      const client = this.clients.get(playerId);
      if (client) client.sendText(text);
    }
  }

  _clearRoomTimers(room) {
    for (const timer of room.timers) {
      clearInterval(timer);
      clearTimeout(timer);
    }
    room.timers.clear();
    room.tickInterval = null;
  }
}
