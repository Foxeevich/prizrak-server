import { createServer } from './src/server.js';
const h = await createServer({});
const c = await (await fetch('http://127.0.0.1:'+h.boundPorts[0]+'/_prizrak/client/v1/config')).json();
console.log('single-domain config: domain=', c.domain, 'domains=', JSON.stringify(c.domains));
try { h.closeAll && await h.closeAll(); } catch {}; process.exit(0);
