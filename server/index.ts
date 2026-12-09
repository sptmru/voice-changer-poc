import { loadEnvFile } from 'node:process';
import { createApp } from './http.js';
import { providerEnv } from './providers.js';

try { loadEnvFile(); } catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

const env = process.env;
const host = env.HOST || '127.0.0.1';
const port = Number(env.PORT || 5231);
const cartesiaPrice = Number(env.CARTESIA_USD_PER_MILLION || 65);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535');
if (!Number.isFinite(cartesiaPrice) || cartesiaPrice < 0) throw new Error('Invalid CARTESIA_USD_PER_MILLION');

const server = createApp({
  env: providerEnv(env), cartesiaPrice, origin: env.ALLOWED_ORIGIN || undefined,
  development: process.argv.includes('--dev'),
});
server.app.listen(port, host, () => process.stdout.write(`Voice Lab backend listening on ${host}:${port}\n`));
process.once('SIGINT', server.dispose);
process.once('SIGTERM', server.dispose);
