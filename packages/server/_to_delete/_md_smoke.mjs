import { createServer } from './src/server.js';
const h = await createServer({});
const base = 'http://127.0.0.1:' + h.boundPorts[0];
const reg = async (userId) => { const r = await fetch(base + '/_prizrak/client/v1/register', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ userId, authKey: 'a'.repeat(64), publicBundle: { ik: '00'.repeat(32) } }) }); return { status: r.status, j: await r.json().catch(()=>({})) }; };
const cfg = await (await fetch(base + '/_prizrak/client/v1/config')).json();
console.log('CONFIG domains =', JSON.stringify(cfg.domains), '| domain =', cfg.domain);
console.log('reg fox:prizrak.im    →', JSON.stringify(await reg('fox:prizrak.im')));
console.log('reg fox:ru.prizrak.im →', JSON.stringify(await reg('fox:ru.prizrak.im')));
console.log('reg fox:other.com     →', JSON.stringify(await reg('fox:other.com')));
try { h.closeAll && await h.closeAll(); } catch {}
process.exit(0);
