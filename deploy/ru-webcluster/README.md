# ru.webcluster.org и oauth.ru.prizrak.im — посредники для РФ (04.10.2026)

Fox: webcluster.org (WHMCS) живёт на 81.163.253.128 и из РФ закрыт; посредник — на ru.prizrak.im (81.163.253.86, Caddy),
как уже сделано для bank.ru.prizrak.im. На download.prizrak.im (.16) Apache из хостинг-панели — Caddy туда не встанет.

Шаги (Fox, на ru.prizrak.im):
1. DNS: `A ru.webcluster.org → 81.163.253.86`, `A oauth.ru.prizrak.im → 81.163.253.86`.
2. Блоки из `Caddyfile` этой папки дописать в `/etc/caddy/Caddyfile`; `caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy`.
3. Проверка: `curl -sI https://ru.webcluster.org/prizrak-id/install.php` → 403 (страница есть, без админ-сессии);
   `curl -s https://oauth.ru.prizrak.im/.well-known/openid-configuration` → JSON с `"issuer":"https://prizrak.im"`.

Что ходит через посредник, а что нет:
- браузер человека из РФ: страницы оплаты (`/prizrak-id/pay.php` → Freekassa → `/prizrak-id/paid.php`), вход через Призрак
  (`/prizrak-id/login.php` → `oauth.ru.prizrak.im/oauth/authorize` → обратно), клиентская зона;
- сервер-к-серверу (с 81.163.253.128 напрямую, без посредника): биллинг → Банк prizrak.paymoney.online (lookup/paid/status),
  биллинг → prizrak.im (`/oauth/token`, `/oauth/userinfo`), Freekassa → биллинг (IPN на webcluster.org — у Freekassa серверы за границей).
