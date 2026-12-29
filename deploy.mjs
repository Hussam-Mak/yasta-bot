// Puts the server on Railway. Safe to run again: finished steps are skipped, settings and code are updated.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';

const SERVICE = 'x-inbox';
const PORT = '8787';
const BASHA_PORT = '8788';
const BASHA_NAME = 'bashabot'; // becomes https://bashabot.up.railway.app
const STATE = '.railway-deploy.json';
const REQUIRED = ['APP_SECRET', 'ADMIN_SECRET', 'BOT_HANDLE', 'X_CLIENT_ID', 'X_CLIENT_SECRET', 'X_BEARER_TOKEN', 'GEMINI_API_KEY'];

const manifest = createRequire(import.meta.url).resolve('@railway/cli/package.json');
const { bin } = JSON.parse(readFileSync(manifest, 'utf8'));
const cli = join(dirname(manifest), typeof bin === 'string' ? bin : bin.railway);

/** Values go through stdin, so keys never appear in a command line or in the output. */
function railway(args, { input, show = false } = {}) {
  const run = spawnSync(process.execPath, [cli, ...args], { input: input ?? '', encoding: 'utf8', stdio: ['pipe', show ? 'inherit' : 'pipe', show ? 'inherit' : 'pipe'] });
  if (run.status !== 0) throw new Error(`"railway ${args.join(' ')}" failed:\n${run.stderr ?? ''}${run.stdout ?? ''}`);
  return run.stdout ?? '';
}

async function bashaHandle(token) {
  const res = await fetch(`https://api.telegram.org/bot${token}/getMe`).catch(() => { throw new Error('Telegram could not be reached.'); });
  const me = await res.json();
  if (!me.ok) throw new Error('Telegram does not accept BASHA_TELEGRAM_TOKEN. Copy it again from BotFather.');
  return me.result.username;
}

async function main() {
  const env = parseEnv(readFileSync('.env', 'utf8'));
  const missing = REQUIRED.filter((k) => !env[k]?.trim() || (k === 'BOT_HANDLE' && env[k] === 'yourbot'));
  const reserveOnly = process.argv.includes('--reserve'); // gets the address X asks for, before the keys exist
  if (missing.length && !reserveOnly) throw new Error(`Fill these in in .env first: ${missing.join(', ')}`);
  const bashaToken = env.BASHA_TELEGRAM_TOKEN?.trim(); // Basha is only touched once this is filled in
  const basha = bashaToken && !reserveOnly ? await bashaHandle(bashaToken) : undefined;
  if (process.argv.includes('--check')) return console.log(`.env is complete. ${basha ? `Basha is @${basha} on Telegram.` : 'Basha is off: BASHA_TELEGRAM_TOKEN is empty.'}`);
  try { railway(['whoami']); } catch { throw new Error('Sign in to Railway first:  npx railway login'); }

  let state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {};
  const step = (name, work) => {
    if (state[name]) return;
    console.log(`- ${name}`);
    state = { ...state, [name]: work() ?? true };
    writeFileSync(STATE, JSON.stringify(state, null, 2));
  };
  step('project', () => { railway(['init', '--name', SERVICE, '--json']); });
  step('service', () => { railway(['add', '--service', SERVICE, '--json']); });
  step('disk', () => {
    // Railway's tool crashes here unless the service is linked and given by id.
    const project = JSON.parse(railway(['status', '--json']));
    const environment = project.environments.edges[0].node.id;
    const service = project.services.edges.find((e) => e.node.name === SERVICE).node.id;
    railway(['link', '--project', project.id, '--environment', environment, '--service', service]);
    railway(['volume', '--service', service, '--environment', environment, 'add', '--mount-path', '/data', '--json']);
  });
  step('address', () => {
    const host = railway(['domain', '--service', SERVICE, '--port', PORT, '--json']).match(/[a-z0-9-]+\.up\.railway\.app/)?.[0];
    if (!host) throw new Error('Railway did not return an address.');
    return `https://${host}`;
  });

  // A second bot in the same service, because the free plan has one disk. It has its own address and database.
  if (basha) step('bashaAddress', () => {
    const host = railway(['domain', '--service', SERVICE, '--port', BASHA_PORT, '--json']).match(/[a-z0-9-]+\.up\.railway\.app/)?.[0];
    if (!host) throw new Error('Railway did not return an address for Basha.');
    try {
      railway(['domain', 'update', host, '--service', SERVICE, '--domain', BASHA_NAME, '--port', BASHA_PORT, '--json']);
      return `https://${BASHA_NAME}.up.railway.app`;
    } catch {
      console.warn(`  "${BASHA_NAME}" is not available, so keeping ${host}`);
      return `https://${host}`;
    }
  });

  if (reserveOnly) return console.log(`Reserved ${state.address}\nCallback address for the X app: ${state.address}/admin/callback`);

  console.log('- settings');
  const settings = { ...env, PUBLIC_URL: state.address, PORT, DB_PATH: '/data/inbox.db',
    ...(basha && { BASHA_PUBLIC_URL: state.bashaAddress, BASHA_PORT, BASHA_DB_PATH: '/data/basha.db', BASHA_BOT_HANDLE: basha }) };
  for (const [key, value] of Object.entries(settings)) {
    if (value.trim()) railway(['variable', 'set', key, '--stdin', '--skip-deploys', '--service', SERVICE], { input: value.trim() });
  }
  console.log('- upload and build');
  railway(['up', '--ci', '--service', SERVICE], { show: true });
  console.log(`\nOnline at ${state.address}\nCallback address for the X app: ${state.address}/admin/callback\nThen open ${state.address}/admin${basha ? `\nBasha (@${basha}) is at ${state.bashaAddress}` : ''}`);
}

main().catch((error) => { console.error(error.message); process.exit(1); });
