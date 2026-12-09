import { build } from 'esbuild';
import path from 'node:path';

const root = process.cwd();

await build({
  entryPoints: [path.resolve(root, 'server/cloudflareWorker.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  minify: true,
  mainFields: ['module', 'main'],
  define: { __dirname: JSON.stringify('.') },
  outfile: path.resolve(root, 'dist/worker.js')
});
