import { execSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default function globalSetup() {
  const backendDir = path.resolve(__dirname, '../../backend');
  const seedCommand = process.env.PW_BACKEND_SEED_COMMAND || 'bun run tsx prisma/seed.ts';
  execSync(seedCommand, { cwd: backendDir, stdio: 'inherit' });
}
