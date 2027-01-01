// Встроенная в сервер отправка контентлесс FCM-пинга (без отдельного релей-процесса).
// Ключ Firebase (service-account) задаётся в конфиге: cfg.push.sa (путь к json ИЛИ сам json-объект/строка).
// В пуше ТОЛЬКО data:{t:'wake'} — ни текста, ни отправителя. Клиент сам тянет сообщение по E2E и рисует уведомление.
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';

export function makeFcm(saInput) {
  let SA = null;
  try {
    if (!saInput) SA = null;
    else if (typeof saInput === 'object') SA = saInput;
    else if (String(saInput).trim().startsWith('{')) SA = JSON.parse(saInput);
    else SA = JSON.parse(readFileSync(String(saInput), 'utf8'));
  } catch (e) { SA = null; }
  const ready = !!(SA && SA.client_email && SA.private_key && SA.project_id);
  let _tok = { value: '', exp: 0 };
  const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  async function accessToken() {
    if (!ready) throw new Error('нет service-account');
    const now = Math.floor(Date.now() / 1000);
    if (_tok.value && now < _tok.exp - 60) return _tok.value;
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claim = b64url(JSON.stringify({
      iss: SA.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
    }));
    const signer = crypto.createSign('RSA-SHA256'); signer.update(`${header}.${claim}`); signer.end();
    const sig = b64url(signer.sign(SA.private_key));
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${header}.${claim}.${sig}`,
      signal: AbortSignal.timeout(10000),
    });
    const j = await res.json();
    if (!j.access_token) throw new Error('oauth2: ' + JSON.stringify(j).slice(0, 160));
    _tok = { value: j.access_token, exp: now + (Number(j.expires_in) || 3600) };
    return _tok.value;
  }

  // Контентлесс wake на токен устройства. true — ушло, бросает при ошибке.
  async function wake(token) {
    if (!ready || !token) return false;
    const at = await accessToken();
    const url = `https://fcm.googleapis.com/v1/projects/${SA.project_id}/messages:send`;
    const msg = { message: { token, data: { t: 'wake' }, android: { priority: 'high' } } };
    const res = await fetch(url, {
      method: 'POST', headers: { authorization: `Bearer ${at}`, 'content-type': 'application/json' },
      body: JSON.stringify(msg), signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) { const b = await res.text().catch(() => ''); throw new Error(`fcm ${res.status}: ${b.slice(0, 160)}`); }
    return true;
  }

  return { ready, wake, project: ready ? SA.project_id : '' };
}
