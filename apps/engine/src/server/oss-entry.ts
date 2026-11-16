import QRCode from 'qrcode';
import { StandaloneServer } from './standalone';
import { detectLocalNetworkHost } from '../utils/pairing-helper';

const DEFAULT_OSS_PORT = 4100;
const DEFAULT_OSS_ORIGINS = [
  'https://employee-agents.com',
  'https://www.employee-agents.com',
  'https://app.employee-agents.com',
  'http://localhost:3000',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5173'
].join(',');

if (!process.env.CORS_ALLOWED_ORIGINS?.trim()) {
  process.env.CORS_ALLOWED_ORIGINS = DEFAULT_OSS_ORIGINS;
}

const port = Number.parseInt(process.env.PORT || String(DEFAULT_OSS_PORT), 10);
const host = process.env.HOST || '0.0.0.0';

const server = new StandaloneServer({
  port: Number.isFinite(port) ? port : DEFAULT_OSS_PORT,
  host,
  edition: 'oss'
});

server
  .start()
  .then(async (addr) => {
    const displayHost = host === '0.0.0.0' ? 'localhost' : host;
    const localUrl = `http://${displayHost}:${addr.port}`;
    const lanHost = detectLocalNetworkHost();
    const publicOrLanUrl =
      process.env.PUBLIC_URL?.trim().replace(/\/+$/, '') ||
      (lanHost ? `http://${lanHost}:${addr.port}` : localUrl);
    const encodeConnectToken = (url: string) => Buffer.from(url, 'utf8').toString('base64url');
    const webConnectUrl = `https://employee-agents.com/connect?t=${encodeConnectToken(localUrl)}`;
    const qrTargetUrl = `https://employee-agents.com/connect?t=${encodeConnectToken(publicOrLanUrl)}`;

    console.log('');
    console.log('==============================================================');
    console.log('  Employee Agents Open-Source Engine (AGPL-3.0)');
    console.log('==============================================================');
    console.log(`  Local URL   : ${localUrl}`);
    if (publicOrLanUrl !== localUrl) {
      console.log(`  Network URL : ${publicOrLanUrl}`);
    }
    console.log(`  User Admin  : ${localUrl}/admin`);
    console.log(`  Health      : ${localUrl}/api/health`);
    console.log(`  Meta        : ${localUrl}/api/meta`);
    console.log('');
    console.log('  Connect from Official Frontend (Web / Mobile):');
    console.log(`  1-Click Web : ${webConnectUrl}`);
    console.log('  Scan QR below with your phone to connect:');
    console.log('');
    try {
      const qr = await QRCode.toString(qrTargetUrl, { type: 'terminal', small: true });
      console.log(qr);
    } catch {
      console.log(`  QR URL      : ${qrTargetUrl}`);
    }
    console.log('==============================================================');
    console.log('');
  })
  .catch((err) => {
    console.error('[engine] Fatal start error:', err);
    process.exit(1);
  });

const shutdown = async () => {
  console.log('[engine] Shutting down gracefully...');
  await server.stop();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
