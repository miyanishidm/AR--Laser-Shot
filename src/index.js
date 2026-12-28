import os from 'node:os';
import { WsServer } from './wsServer.js';
import { GameRoomManager } from './gameRoomManager.js';
import { createFirebaseTokenVerifier } from './firebaseAuth.js';

const PORT = Number(process.env.PORT || process.argv[2]) || 6060;
const HOST = process.env.HOST || '0.0.0.0';
const FIREBASE_PROJECT_ID = (process.env.FIREBASE_PROJECT_ID || '').trim();
const REQUIRE_AUTH =
  process.env.REQUIRE_AUTH === 'true' ||
  (process.env.REQUIRE_AUTH !== 'false' && FIREBASE_PROJECT_ID.length > 0);
const REQUIRE_EMAIL_VERIFIED = process.env.REQUIRE_EMAIL_VERIFIED === 'true';

const MAX_CONNECTIONS = Number(process.env.MAX_CONNECTIONS) || 200;
const MAX_CONNECTIONS_PER_IP = Number(process.env.MAX_CONNECTIONS_PER_IP) || 10;
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 50;

let authVerifier = null;
if (REQUIRE_AUTH) {
  if (!FIREBASE_PROJECT_ID) {
    console.error('ERRO: REQUIRE_AUTH=true exige definir FIREBASE_PROJECT_ID.');
    process.exit(1);
  }
  authVerifier = createFirebaseTokenVerifier({
    projectId: FIREBASE_PROJECT_ID,
    requireEmailVerified: REQUIRE_EMAIL_VERIFIED,
  });
}

function getLocalLanIps() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        ips.push(entry.address);
      }
    }
  }
  return ips;
}

const roomManager = new GameRoomManager({
  authVerifier,
  constants: { MAX_ROOMS },
});
const wsServer = new WsServer({
  authVerifier,
  maxConnections: MAX_CONNECTIONS,
  maxConnectionsPerIp: MAX_CONNECTIONS_PER_IP,
  statusProvider: () => roomManager.getStats(),
});

wsServer.on('connection', (client) => {
  roomManager.attachClient(client);
});

await wsServer.listen(PORT, HOST);

const lanIps = getLocalLanIps();
console.log('======================================================');
console.log('  AR LASER TAG — Multiplayer PvP WebSocket Server');
console.log('======================================================');
console.log(
  `  Auth:    ${
    authVerifier
      ? `Firebase Auth ATIVO (projeto: ${FIREBASE_PROJECT_ID})`
      : 'MODO LOCAL ABERTO (defina FIREBASE_PROJECT_ID para exigir login)'
  }`
);
console.log(`  Limits:  maxConns=${MAX_CONNECTIONS} | perIP=${MAX_CONNECTIONS_PER_IP} | maxRooms=${MAX_ROOMS}`);
console.log(`  Local:   ws://localhost:${PORT}`);
for (const ip of lanIps) {
  console.log(`  Wi-Fi:   ws://${ip}:${PORT}   <-- use no celular Android/iOS`);
}
console.log(`  Health:  http://localhost:${PORT}/health`);
console.log('======================================================');

process.on('SIGINT', async () => {
  console.log('\nEncerrando servidor...');
  roomManager.dispose();
  await wsServer.close();
  process.exit(0);
});
