# Публичное развёртывание NEXUS

## Вариант A — пробный запуск на Render

Проект содержит `render.yaml` для Blueprint deployment.

1. Создайте репозиторий на GitHub и загрузите содержимое папки проекта.
2. В Render выберите **New → Blueprint**, подключите репозиторий и подтвердите создание ресурса.
3. Render установит зависимости командой `npm install`, запустит `npm start` и проверит `GET /healthz`.
4. После Deploy откройте адрес `https://<имя-сервиса>.onrender.com/healthz`. Ожидаемый ответ: `{"ok":true,"service":"nexus"}`.
5. Отправьте базовый HTTPS-адрес всем участникам. Все должны открывать именно этот адрес, выбирать одну комнату и разные имена.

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
