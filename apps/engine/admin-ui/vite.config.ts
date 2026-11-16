import fs from 'fs';
import path from 'path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const forceOss = process.env.EDITION === 'oss';
const enterpriseGovernancePanel = path.resolve(
  __dirname,
  '../../../packages/enterprise/src/admin-ui/governance-panel.tsx'
);
const useEnterpriseGovernance = !forceOss && fs.existsSync(enterpriseGovernancePanel);

export default defineConfig({
  root: __dirname,
  base: '/admin/',
  plugins: [react()],
  resolve: {
    alias: useEnterpriseGovernance
      ? [{ find: /^\.\/extensions\/governance-panel$/, replacement: enterpriseGovernancePanel }]
      : []
  },
  build: {
    outDir: path.resolve(__dirname, '../dist/admin-ui'),
    emptyOutDir: true
  },
  server: {
    port: 4105,
    strictPort: true,
    proxy: {
      '/api/oss-admin': {
        target: 'http://127.0.0.1:4100',
        changeOrigin: true
      }
    }
  }
});
