import os from 'node:os';
import { WsServer } from './wsServer.js';
import { GameRoomManager } from './gameRoomManager.js';

const PORT = Number(process.env.PORT || process.argv[2]) || 6060;
const HOST = process.env.HOST || '0.0.0.0';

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

const roomManager = new GameRoomManager();
const wsServer = new WsServer({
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
