# Google Play: декларация VpnService (Призрак, www.prizrak.im)

Отказ 30.09.2026: «Декларация отсутствует или сведения в ней не полные». Разрешение VpnService проверяют по форме в Play Console (Политика → Контент приложения → «Декларация об использовании разрешений / VpnService»). Отказ даёт незаполненное поле или отсутствие видео. Ниже — ответы на все поля и что изменено в приложении (Android 2.1.196, versionCode 252).

Требования Google (answer 9888170#vpn):

1. Использование VpnService описано в листинге Play.
2. Трафик от устройства до конца туннеля зашифрован.
3. Нельзя собирать личные данные без заметного раскрытия и согласия.
4. Нельзя перенаправлять или подменять трафик других приложений ради заработка.

## Что сделано в 2.1.196

- **Раскрытие и согласие.** Перед первым включением VPN открывается окно «Как работает Призрак-VPN и ваши данные» с кнопками «Согласен, включить VPN» и «Не сейчас». Без согласия туннель не поднимается. Пока согласия нет, на экране VPN видна карточка «Перед включением VPN». Отозвать согласие можно по ссылке «Как работает VPN и какие данные видят узлы».
- **Обновления из Play.** Если приложение установлено из Google Play, свой канал обновлений не предлагается, и «Проверить обновления» ведёт в Play. Это защищает от отказа по правилу «приложение обновляется только через Play».
- **Узлы VPN 2.1.14.** По умолчанию узлы не пишут в журнал адреса клиентов и назначения.
- **Политика конфиденциальности** (https://prizrak.im/privacy.html#vpn) обновлена на 6 языках.

## Ответы на поля формы

**1. Является ли VPN основной функцией приложения?**
Выбрать **«Да»**. Призрак — мессенджер со встроенным VPN «Призрак-VPN». VPN — отдельный раздел приложения с платной подпиской, выбором страны выхода и split tunneling. Его ради этого и ставят.
Если Google не согласится, запасной вариант: отдельная сборка для Play без VpnService.

**2. Опишите, как приложение использует VpnService** (EN, вставлять как есть):

> Prizrak is an end-to-end encrypted messenger with a built-in VPN (Prizrak VPN) as one of its core features. The VPN screen lets the user choose an exit country and turn the VPN on. We use Android's VpnService to create a local TUN interface; the device traffic (all apps, or only apps the user selects — split tunneling) is sent through an encrypted tunnel (Noise protocol, ChaCha20-Poly1305) from the device to a Prizrak relay and then to an exit node, which connects to the destination website. The VPN starts only after the user sees an in-app disclosure explaining how it works and taps "I agree, turn on the VPN", followed by the Android system VPN consent dialog. The user can turn the VPN off at any time in the app or in Android settings. We do not collect personal or sensitive user data through the VPN, we do not show ads, and we do not redirect or modify traffic for monetization. Nodes do not know the user's account: access is granted by an anonymous, short-lived ticket.

**3. Собирает ли приложение через VpnService данные пользователей?**
**Нет.** Счётчики трафика хранятся только на устройстве. Узел выхода соединяется с сайтами, как любой VPN, но данные не собираются и не передаются.

**4. Перенаправляет или изменяет ли приложение трафик для монетизации (реклама, партнёрские ссылки)?**
**Нет.**

**5. Шифруется ли трафик от устройства до конца туннеля?**
**Да.** Noise (ChaCha20-Poly1305) от устройства до узла выхода, через ретранслятор.

**6. Ссылка на видео.**
Видео до 90 секунд. Загрузить на YouTube как «Доступ по ссылке», не «Личное». Сценарий ниже.

**7. Политика конфиденциальности:** https://prizrak.im/privacy.html (раздел VPN — #vpn).

## Сценарий видео (≤ 90 с, запись экрана телефона)

Снимать на сборке 2.1.196 со сброшенным согласием: удалить и поставить приложение или отозвать согласие в окне «Как работает VPN…».

1. (0–10 с) Открыть Призрак → Настройки → «Призрак-VPN». Видна карточка «Перед включением VPN».
2. (10–25 с) Нажать страну выхода или переключатель «Замаскироваться». Открывается окно раскрытия. Медленно прокрутить весь текст.
3. (25–35 с) Нажать «Согласен, включить VPN». Появляется системный диалог Android «Запрос на подключение». Нажать «OK».
4. (35–50 с) Статус «включено · страна», в статус-баре значок ключа 🔑.
5. (50–70 с) Открыть браузер, зайти на сайт проверки IP (например, ifconfig.me) — IP страны выхода.
6. (70–85 с) Вернуться в Призрак, выключить VPN. Значок ключа пропадает.
7. По желанию: показать «Приложения в VPN» (split tunneling).

Язык интерфейса лучше переключить на английский (Настройки → Язык): так проверяющему понятнее.

## Текст для листинга (обязательно, «Полное описание»)

Добавить абзац в полное описание (EN и RU):

**EN:**
> Built-in VPN (Prizrak VPN): this app uses Android's VpnService to route your device traffic — or only the apps you choose — through an encrypted tunnel to a Prizrak exit node in the country you select. The VPN starts only after you agree to an in-app disclosure, and you can turn it off at any time. We don't collect personal data through the VPN, don't show ads and don't redirect traffic for monetization. Access to VPN nodes is granted by an anonymous ticket, so nodes do not know your account.

**RU:**
> Встроенный VPN (Призрак-VPN): приложение использует системный сервис Android VpnService, чтобы направлять трафик устройства (или только выбранных приложений) по зашифрованному туннелю к узлу выхода Призрака в выбранной вами стране. VPN включается только после вашего согласия в приложении и выключается в любой момент. Мы не собираем личные данные через VPN, не показываем рекламу и не перенаправляем трафик ради заработка. Доступ к узлам даёт анонимный билет — узлы не знают ваш аккаунт.

## Также проверить в Play Console (частые причины следующего отказа)

- **Foreground service.** Сервис VPN объявлен с типом `specialUse` (подтип «Prizrak stealth VPN tunnel»). В разделе «Разрешения для приоритетных сервисов» нужно отметить Special use и описать: «VPN tunnel started by the user from the VPN screen; keeps the VpnService running while the VPN is on» + то же видео. Сервис доставки сообщений тоже foreground: описать как «messaging: keep connection for incoming messages and calls, app does not use FCM».
- **Безопасность данных (Data safety).** Пункты должны совпадать с ответами выше: VPN не собирает данные.
- **Проверка работы.** Если VPN требует оплаты, Google нужен способ его проверить. Указать в «Доступ к приложению» тестовый аккаунт с активной подпиской или включить в Банке бесплатный период.
