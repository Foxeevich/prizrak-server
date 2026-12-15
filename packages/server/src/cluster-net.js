// cluster-net.js — крошечный HTTP(S)-клиент без внешних зависимостей для нужд кластера.
// Главное, ради чего он есть: соединиться НА IP-адрес ноды, но предъявить SNI/Host = наш ДОМЕН,
// чтобы общий TLS-сертификат домена (одна A-запись домена указывает на много IP) проходил проверку.
// Подлинность ноды держит Ed25519-подпись поверх (см. cluster-transport.js) — TLS тут просто труба
// с валидным сертификатом, поэтому не нужно ни отдельных сертификатов, ни субдоменов node1/node2.
import https from 'node:https';
import http from 'node:http';
import tls from 'node:tls';
import { URL } from 'node:url';

function req(method, url, { body = null, servername = '', headers = {}, timeoutMs = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch (e) { return reject(e); }
    const isTls = u.protocol === 'https:';
    const mod = isTls ? https : http;
    const opts = {
      method,
      hostname: u.hostname,                               // соединяемся ИМЕННО сюда (IP ноды)
      port: u.port || (isTls ? 443 : 80),
      path: u.pathname + (u.search || ''),
      headers: { ...headers },
    };
    if (isTls && servername) {
      opts.servername = servername;                       // SNI = домен (не IP)
      opts.headers.host = servername;                     // vhost-маршрутизация на сервере → наш домен
      opts.checkServerIdentity = (_host, cert) => tls.checkServerIdentity(servername, cert); // cert проверяем по домену
    }
    if (body != null) opts.headers['content-length'] = Buffer.byteLength(body);
    const r = mod.request(opts, (resp) => {
      let data = '';
      resp.on('data', (c) => { if (data.length < 2e6) data += c; });
      resp.on('end', () => resolve({ status: resp.statusCode || 0, body: data }));
    });
    r.on('error', reject);
    r.setTimeout(timeoutMs, () => r.destroy(new Error('timeout')));
    if (body != null) r.write(body);
    r.end();
  });
}

export const netPost   = (url, body, o = {}) => req('POST', url, { ...o, body });
export const netGet    = (url, o = {}) => req('GET', url, o);
export const netDelete = (url, o = {}) => req('DELETE', url, o);

export async function getJson(url, o = {}) {
  const r = await netGet(url, o);
  let json = null; try { json = JSON.parse(r.body); } catch {}
  return { status: r.status, json };
}
