import esbuild from 'esbuild';
import path from 'path';
import fs from 'fs';

const args = process.argv.slice(2);
const outfileArg = args.find((a) => a.startsWith('--outfile='));
const forceOss = process.env.EDITION === 'oss' || args.includes('--oss');

const enterpriseEntry = path.resolve(process.cwd(), 'packages/enterprise/src/server.ts');
const ossEntry = path.resolve(process.cwd(), 'apps/engine/src/server/oss-entry.ts');
const useEnterprise = !forceOss && fs.existsSync(enterpriseEntry);
const entryPoint = useEnterprise ? enterpriseEntry : ossEntry;

const outfile = path.resolve(
  process.cwd(),
  outfileArg ? outfileArg.slice('--outfile='.length) : 'dist/server.mjs'
);
fs.mkdirSync(path.dirname(outfile), { recursive: true });

console.log(
  `[build-server] Bundling ${path.relative(process.cwd(), entryPoint)} -> ${path.relative(process.cwd(), outfile)} (${useEnterprise ? 'enterprise' : 'oss'})...`
);

const alias = {
  '@shared': path.resolve(process.cwd(), 'packages/contracts/src'),
  '@employee-agents/contracts': path.resolve(process.cwd(), 'packages/contracts/src'),
  '@backend': path.resolve(process.cwd(), 'apps/engine/src'),
  '@engine': path.resolve(process.cwd(), 'apps/engine/src')
};

if (useEnterprise) {
  alias['@enterprise'] = path.resolve(process.cwd(), 'packages/enterprise/src');
}

try {
  await esbuild.build({
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    sourcemap: true,
    define: {
      'process.env.__ENTERPRISE_BUNDLED__': JSON.stringify(useEnterprise ? '1' : ''),
      'process.env.__OSS_BUNDLED__': JSON.stringify(useEnterprise ? '' : '1')
    },
    alias,
    external: ['better-sqlite3', 'electron', 'fsevents'],
    banner: {
      js: `import { createRequire } from 'module'; const require = createRequire(import.meta.url);`
    }
  });

  console.log(`[build-server] Server successfully bundled to ${path.relative(process.cwd(), outfile)}`);
} catch (err) {
  console.error('[build-server] Build failed:', err);
  process.exit(1);
}
