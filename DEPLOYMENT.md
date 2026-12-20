# Публичное развёртывание NEXUS

## Вариант A — пробный запуск на Render

Проект содержит `render.yaml` для Blueprint deployment.

1. Создайте репозиторий на GitHub и загрузите содержимое папки проекта.
2. В Render выберите **New → Blueprint**, подключите репозиторий и подтвердите создание ресурса.
3. Render установит зависимости командой `npm install`, запустит `npm start` и проверит `GET /healthz`.
4. После Deploy откройте адрес `https://<имя-сервиса>.onrender.com/healthz`. Ожидаемый ответ: `{"ok":true,"service":"nexus"}`.
5. Отправьте базовый HTTPS-адрес всем участникам. Все должны открывать именно этот адрес, выбирать одну комнату и разные имена.
6. После обновления исходников в GitHub дождитесь автоматического Deploy в Render. В браузере выполните жёсткое обновление страницы (Ctrl+F5), чтобы получить новый `app.js`.

Render поддерживает WebSocket-соединения в Web Services и автоматически предоставляет HTTPS/TLS. На бесплатном тарифе сервис засыпает после 15 минут без входящего трафика, а пробуждение может занять около минуты. Клиентский heartbeat раз в 25 секунд поддерживает активные сессии, пока хотя бы один клиент подключён; когда никто не подключён, бесплатный сервис всё равно может заснуть.

Официальные материалы:
- Web Services: https://render.com/docs/web-services
- WebSockets: https://render.com/docs/websocket
- Free instances: https://render.com/docs/free

## Вариант B — собственный VPS + Caddy + Coturn

Для постоянно доступного игрового сервера используйте VPS с публичным IPv4. Node.js слушает `127.0.0.1:3000`, Caddy выдаёт HTTPS и проксирует WebSocket, Coturn обеспечивает TURN relay.

### 1. Node.js

Установите Node.js 20+ и загрузите проект на VPS:

```bash
npm install
HOST=127.0.0.1 PORT=3000 npm start
```

Для постоянной работы запустите процесс через systemd или PM2.

### 2. HTTPS и WebSocket

Создайте DNS A-запись `nexus.example.com` на IP VPS. Установите Caddy и используйте `Caddyfile.example`, заменив домен:

```caddy
nexus.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

Откройте входящие TCP 80 и 443. Caddy автоматически получает и обновляет TLS-сертификат. Участники используют `https://nexus.example.com`.

### 3. TURN (для сложных NAT и сетей)

STUN уже включён как резерв для прямых P2P-соединений. Если браузеры не могут установить связь, нужен TURN relay. Coturn можно запустить на VPS, у которого вы контролируете UDP/TCP порты. Если сайт хостится на платформе типа Render, Coturn разумно держать отдельно на VPS или использовать внешний TURN-провайдер.

Установите Coturn:

```bash
sudo apt update
sudo apt install coturn
openssl rand -hex 32
```

Сохраните случайный секрет. В `/etc/turnserver.conf` укажите домен `turn.example.com`, публичный IP и тот же секрет:

```ini
listening-port=3478
fingerprint
use-auth-secret
static-auth-secret=PASTE_LONG_RANDOM_SECRET
realm=turn.example.com
server-name=turn.example.com
listening-ip=0.0.0.0
external-ip=YOUR_PUBLIC_IPV4
min-port=49160
max-port=49200
no-cli
no-multicast-peers
```

Настройте DNS A-запись `turn.example.com` на VPS, выпустите TLS-сертификат, затем при необходимости включите `tls-listening-port=5349` и пути `cert`/`pkey` для TURN-over-TLS. В firewall/security group откройте TCP/UDP 3478 и UDP диапазон 49160–49200; при включении TLS — TCP 5349. После этого включите и перезапустите службу Coturn.

На Node.js сервере задайте переменные окружения:

```env
NEXUS_STUN_URLS=stun:stun.l.google.com:19302
NEXUS_TURN_URLS=turn:turn.example.com:3478?transport=udp;turns:turn.example.com:5349?transport=tcp
NEXUS_TURN_SHARED_SECRET=THE_SAME_SECRET_AS_COTURN
```

Секрет хранится только на сервере. Node.js выдаёт браузеру временные Coturn REST credentials примерно на один час. **Не публикуйте секрет в GitHub и не вставляйте его в клиентский JavaScript.** Если вы используете Render, добавьте эти значения в Dashboard → Service → Environment.

### 3.1. Быстрый вариант TURN для Render (Metered)

Если Render размещает только Node.js, TURN можно взять у внешнего провайдера. Например, Metered публикует TURN endpoints и отдельные credentials. Проверьте актуальные условия и стоимость трафика в их панели перед использованием: https://www.metered.ca/turn-server-service/.

1. Создайте учётную запись Metered и откройте **TURN Server → Credentials**.
2. Создайте TURN credential. Скопируйте значения **username**, **password** и URL-адреса ICE-серверов, показанные именно для вашей учётной записи/региона.
3. В Render откройте сервис `nexus-chat` → **Environment** → **Add Environment Variable** и добавьте:

```env
NEXUS_TURN_URLS=turn:global.relay.metered.ca:80;turn:global.relay.metered.ca:80?transport=tcp;turn:global.relay.metered.ca:443;turn:global.relay.metered.ca:443?transport=tcp;turns:global.relay.metered.ca:443?transport=tcp
NEXUS_TURN_USERNAME=ВСТАВЬТЕ_USERNAME_ИЗ_METERED
NEXUS_TURN_CREDENTIAL=ВСТАВЬТЕ_PASSWORD_ИЗ_METERED
```

Используйте адреса из своей панели Metered, если они отличаются от примера. Не публикуйте имя пользователя/пароль в GitHub или клиентском JavaScript. Сохраните переменные в Render — сервис перезапустится и будет выдавать ICE-конфигурацию голосовым участникам. Одна TURN-учётная запись передаётся через сигналинг участникам текущего голосового канала; поэтому используйте ограниченную по назначению учётную запись и следите за её трафиком.

Официальная инструкция Metered: https://www.metered.ca/docs/turn-server-service/quickstart/.

### 4. Проверка связи

1. Откройте NEXUS на двух компьютерах из разных сетей.
2. Введите разные имена и одну текстовую комнату, например `general`.
3. Отправьте сообщения в обе стороны.
4. Войдите в одну голосовую комнату, разрешите микрофон и проверьте двусторонний звук.
5. Проверьте mute, deafen, индикатор речи и выход участника.
6. При проблемах откройте `chrome://webrtc-internals` и проверьте ICE candidate pair. Для принудительной проверки TURN можно временно установить `iceTransportPolicy: 'relay'` в клиенте на тестовой сборке.

## LAN без публичного сервера

Для текста можно запустить NEXUS на ПК-хосте с `HOST=0.0.0.0`, узнать его IPv4 через `ipconfig` и открыть `http://IP-ХОСТА:3000` с других компьютеров той же сети. Откройте TCP 3000 в Windows Firewall для частной сети (PowerShell от имени администратора):

```powershell
New-NetFirewallRule -DisplayName "NEXUS TCP 3000 (Private LAN)" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3000 -Profile Private
```

Для доступа к микрофону браузеру требуется HTTPS или localhost. Адрес `http://192.168.x.x:3000` не является secure context, поэтому голос в таком LAN-тесте не заработает без локального HTTPS с сертификатом, которому доверяют клиентские компьютеры. Источник: https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia.

## Ограничения текущей архитектуры

- Один Node.js процесс: комнаты и подключения в оперативной памяти.
- До 6 участников в голосовой комнате: mesh WebRTC.
- Никакой регистрации и офлайн-очереди сообщений.
- История отдельно на каждом клиентском устройстве в IndexedDB.
- Для приватного использования без регистрации предусмотрите общий код доступа. Пока такого кода нет, любой знающий URL и название комнаты сможет присоединиться.


## Turnix managed TURN (recommended)

Add only this secret to the Render Web Service Environment: `TURNIX_API_TOKEN`.
The server calls `POST https://turnix.io/api/v1/credentials/ice` with `ttl: 3600` when a user joins a voice room and passes the returned `iceServers` to room participants. The API token is never sent to the browser.

Do not add Turnix URLs, username, or password manually when using this integration. The response already contains the correct STUN/TURN URLs and short-lived credentials. If Turnix is unavailable or the token is missing, NEXUS falls back to the configured STUN/static TURN settings.

Keep the API token private. If it is exposed in chat, screenshots, browser source, or a public repository, remove it in Turnix and create a replacement.
