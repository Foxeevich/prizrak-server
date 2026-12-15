import { createServer } from './src/server.js';
const h = await createServer({});
const port = h.boundPorts && h.boundPorts[0];
const r = await fetch('http://127.0.0.1:' + port + '/health');
console.log('HEALTH', r.status);
console.log('HAS_CLUSTER_HANDLE', !!h.cluster, '| status', JSON.stringify(h.cluster && h.cluster.status()));
try { h.closeAll && await h.closeAll(); } catch {}
process.exit(0);
