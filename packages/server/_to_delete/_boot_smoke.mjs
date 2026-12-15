import { createServer } from './src/server.js';
const h = await createServer({});
const port = h.boundPorts && h.boundPorts[0];
const r = await fetch('http://127.0.0.1:' + port + '/health');
console.log('HEALTH', r.status, JSON.stringify(await r.json()));
console.log('CLUSTER_CFG', JSON.stringify(h.cfg.cluster));
try { h.closeAll && await h.closeAll(); } catch {}
process.exit(0);
