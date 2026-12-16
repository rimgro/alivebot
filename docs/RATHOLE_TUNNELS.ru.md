# Белый IP для живых пультов (rathole + vpn2)

Заменяет временные Cloudflare Quick Tunnels на постоянный публичный адрес на белом IP.

```
Телефон ──HTTPS──► tungnetwork.ftp.sh:432X   (vpn2, 153.52.66.88)
                        │  nginx (TLS терминируется здесь, сертификат tungnetwork.ftp.sh)
                        ▼
                 127.0.0.1:1432X   (rathole server)
                        │  обратный туннель через NAT / без проброса портов
                        ▼
                   ts: 127.0.0.1:432X  (alive browser pult / controller)
```

## Карта портов

| Агент           | Публичный адрес                          | vpn2 (rathole bind)  | ts (local) |
| --------------- | ---------------------------------------- | -------------------- | ---------- |
| main            | https://tungnetwork.ftp.sh:4323          | 127.0.0.1:14323      | 4323       |
| developer       | https://tungnetwork.ftp.sh:4324          | 127.0.0.1:14324      | 4324       |
| slava-manager   | https://tungnetwork.ftp.sh:4325          | 127.0.0.1:14325      | 4325       |
| sre_devops      | https://tungnetwork.ftp.sh:4326          | 127.0.0.1:14326      | 4326       |
| researcher      | https://tungnetwork.ftp.sh:4327          | 127.0.0.1:14327      | 4327       |
| dashboard       | https://tungnetwork.ftp.sh:7777          | 127.0.0.1:14777      | 7777       |
| main: секреты   | https://tungnetwork.ftp.sh:4339/secret   | 127.0.0.1:14339      | 4339       |

`alive-secret` (vpn3 → ts): `/etc/nginx/conf.d/alive-secret.conf` публикует только
`/secret`, проверяет сертификат внутреннего TLS-сервера по `/etc/nginx/alive-secret.crt`
и имени `alive-secret.internal`. На ts `modules.telegram.secretIntake.tlsDir`
указывает на `~/.config/alive/intake` (абсолютным путём), где лежат `secret.crt`,
`secret.key` и отдельный `vault.key`. При продлении внутреннего сертификата обновите
публичную копию на vpn3, проверьте `nginx -t`, перезагрузите nginx и сервис main.
Не переносите приватные ключи на vpn3. Для проверки: GET `/secret` → 200,
POST без подписанных данных → 403, GET `/` → 404. См. `TELEGRAM.md`.

Публичный порт совпадает с локальным портом сервиса — так проще не путать.

Порты `4323`–`4327` здесь **закреплены явно** в `modules.browser.port` у каждого агента: nginx и rathole должны знать upstream заранее. По умолчанию браузерный слушатель использует эфемерный порт (`port: 0`), поэтому без такой схемы агенты не конфликтуют между собой. Если закреплённый порт занят, старт модуля падает с ошибкой `Browser listener failed for 127.0.0.1:<port>: EADDRINUSE ...`, где указан вероятный держатель процесса.

## Где что лежит

**vpn2** (сервер, `153.52.66.88`, домен `tungnetwork.ftp.sh`):

- `/usr/local/bin/rathole` (v0.5.0)
- `/etc/rathole/server.toml` — bind control `0.0.0.0:23333`, сервисы `127.0.0.1:143XX`
- `rathole-server.service` (`enabled`)
- `/etc/nginx/conf.d/alive-tunnels.conf` — TLS-терминация на 4323-4327, проксирование в `127.0.0.1:143XX`
- `/etc/nginx/alive-proxy.inc` — общие proxy-заголовки (WebSocket upgrade, `X-Forwarded-Proto`)
- сертификат: `/root/cert/tungnetwork.ftp.sh/{fullchain.pem,privkey.pem}`, обновляется `acme.sh` (cron каждые 6 ч);
  в `Le_ReloadCmd` домена добавлен `systemctl reload nginx`, чтобы после продления nginx подхватил новый файл

**ts** (AMELIA-PC, WSL, клиент):

- `/usr/local/bin/rathole`
- `/etc/rathole/client.toml` — `remote_addr = "201.10.87.33:23333"` (по IP, чтобы не зависеть от DNS/fake-ip)
- `rathole-client.service` (`enabled`)
- в mihomo есть правило `IP-CIDR,201.10.87.33/32,DIRECT,no-resolve`, иначе control-канал рэтхоула уходил бы в сам VPN

> **Важно (2026-11-03).** Основной IPv4 сервера `153.52.66.88` заблокирован на уровне аплинка
> (все порты + ICMP), поэтому туннель на него с `ts` уходил в `i/o timeout` тысячами строк в логе.
> На vpn2 есть второй «чистый» адрес `201.10.87.33` (алиас `ens3:0`, на него же смотрит A-запись
> `tungnetwork.ftp.sh`), и с него `:23333` доступен. Клиент переведён на него — все шесть control-каналов
> (`alive-main`, `-developer`, `-slava-manager`, `-sre_devops`, `-researcher`, `-dashboard`) поднимаются.
> Если адрес снова заблокируют — менять только `remote_addr` в `client.toml` (сервис перечитывает конфиг сам).

> **Важно (2026-11-23): переезд на vpn3.** A-запись `tungnetwork.ftp.sh` теперь смотрит на
> `94.159.99.61` (vpn3; второй адрес — `94.159.98.47`). `rathole-server`, nginx и TLS-сертификат
> живут на vpn3, поэтому клиент на `ts` должен подключаться к vpn3, а не к vpn2.
>
> Прямой доступ с домашнего ISP к `94.159.98.47/94.159.99.61:23333` сейчас блокируется
> (`i/o timeout`), поэтому на vpn2 поднят прозрачный TCP-relay:
> `201.10.87.33:23338 -> 94.159.98.47:23333` (systemd `rathole-vpn3-relay.socket` +
> `rathole-vpn3-relay.service`, `systemd-socket-proxyd`). На `ts` в `/etc/rathole/client.toml`:
> `remote_addr = "201.10.87.33:23338"`; в mihomo для `201.10.87.33` уже есть `DIRECT`.
>
> ```bash
> # vpn2: relay жив
> systemctl status rathole-vpn3-relay.socket rathole-vpn3-relay.service
> ss -ltnp | grep 23338
> # vpn3: все шесть сервисов слушают localhost
> ss -ltnp | grep -E '1432[3-7]|14777'
> # снаружи (не с ts через VPN): 200/303; 4326 = 502, если sre_devops не запущен
> for p in 4323 4324 4325 4326 4327 7777; do
>   curl -sS -m 15 --resolve tungnetwork.ftp.sh:$p:94.159.99.61 \
>     -o /dev/null -w "$p: %{http_code}\n" https://tungnetwork.ftp.sh:$p/browser
> done
> ```
>
> Если проверять публичный пульт **с самого `ts`** через mihomo, `tungnetwork.ftp.sh` может уйти
> в ноду `TCP CDN BYPASS`, а на vpn2 `/etc/hosts` маппит этот домен в `127.0.0.1` — получится `502`.
> Снаружи (телефон, другой сервер) те же URL отвечают `200`. Это не проблема rathole, а особенность
> CDN-ноды и `/etc/hosts` на vpn2; для проверки используйте `--resolve` на IP vpn3 или внешнюю машину.
>
> `win-27016` пока остаётся на vpn2 (`rathole-host.service` в WSL рабочей машины); сервер vpn3
> содержит этот сервис в конфиге, но клиент к нему ещё не переключён.

> **Важно (2026-12-03): снова напрямую на vpn3.** Прямой доступ с домашнего ISP к
> `94.159.98.47:23333` восстановился, а relay `201.10.87.33:23338` начал отдавать `early eof`
> (при этом TCP-порт открывался). `ts` переведён обратно на
> `remote_addr = "94.159.98.47:23333"`; все шесть control-каналов поднимаются, лог перестал
> флудить `no route to host`. В mihomo добавлено `IP-CIDR,94.159.98.47/32,DIRECT,no-resolve`
> (правило для `201.10.87.33` оставлено на случай возврата на relay). Если прямой маршрут опять
> пропадёт — вернуть `remote_addr = "201.10.87.33:23338"`.

## Dashboard

Раньше `alive dashboard --tunnel` поднимал одноразовый `trycloudflare.com` и слот origin был валиден
только на время жизни процесса. Теперь origin постоянный, а TLS терминируется на vpn2:

```bash
node dist/index.js dashboard --serve --port 7777 --public-url https://tungnetwork.ftp.sh:7777
```

Для этого в CLI/сервер дашборда добавлен флаг `--public-url URL` (в `src/cli.ts` и `src/dashboard/server.ts`):
он включает те же проверки, что и `--tunnel` (loopback bind + установленный пароль + HTTPS-origin),
но **не запускает cloudflared** — сервер просто доверяет этому origin в Origin/Host-проверках
и в тикетах (`/t?t=…`). `--public-url` и `--tunnel` взаимоисключающие.

Процесс держит `alive-dashboard.service` (systemd, `User=rimgro`, `Restart=always`) — раньше дашборд
жил руками в терминале.

Что **не** покрыто: рантайм-инструмент `dashboard` (агентский `dashboard({action:"open", mode:"tunnel"})`)
по-прежнему стартует свой quick tunnel и пишет его в `<stateDir>/dashboard/state.json`.
Чтобы ссылки из Telegram тоже были постоянными, инструменту нужно уметь переиспользовать внешний origin
(сейчас он переиспользует только собственный in-process туннель).

Проверка:

```bash
curl --resolve tungnetwork.ftp.sh:7777:153.52.66.88 -o /dev/null -w '%{http_code}\n' https://tungnetwork.ftp.sh:7777/login   # 200
```

### Почему вход с телефона/браузера давал 403 «request origin or host is not allowed»

Дашборд отдаёт все страницы с `Referrer-Policy: no-referrer`, а Chrome в этом случае
сериализует `Origin` у same-origin POST-формы как строку `null`. Проверка `originAndHostAllowed`
сравнивала `Origin` с `Host` и такой запрос резала → 403 на `POST /login` (и так же на
`POST /agent/<id>/settings` и `/logout`, т.е. на весь write path). Баг был и с quick-туннелем.

Фикс (`src/dashboard/server.ts`): `Origin: null` принимается только при `Sec-Fetch-Site: same-origin`
(и `Sec-Fetch-Mode: navigate`/`same-origin`), при совпадении `Host` с публичным origin или loopback;
без `Sec-Fetch-Site` — fail closed. `Sec-*` заголовки нельзя выставить через `fetch` (forbidden header
names), поэтому тесты в `src/dev/dashboard-auth-test.ts` бьют по серверу через `node:http`.

Отдельно: когда браузер идёт через VPN (mihomo → xray на vpn2), соединение приходит в nginx
с `127.0.0.1`, поэтому входы с любых устройств считаются одним IP для лимитера логинов
(5 попыток/минуту на всех).

## Настройки, которые пришлось учесть

- **mihomo (ts)**: добавлено правило `IP-CIDR,153.52.66.88/32,DIRECT,no-resolve` — иначе трафик к vpn2
  заворачивался в сам VPN (лишний хоп, а при падении VPN рвался бы и туннель).
  Применено через hot-reload API `PUT http://127.0.0.1:9090/configs?force=true` (без сброса fake-ip кэша).
- **fake-ip**: `tungnetwork.ftp.sh` и `+.ftp.sh` в `fake-ip-filter` (правка от 2026-10-29) — без неё mihomo
  отдаёт fake-ip на домен самого прокси и соединение зацикливается.
- **publicUrl у агентов** должен быть ровно HTTPS-origin (`https://host:port`), без пути — поэтому один агент =
  один порт. Пути не годятся: `browser.publicUrl must be an HTTPS origin`.
- alive сам подхватывает смену `publicUrl`: роутер опрашивает конфиг раз в секунду
  (`src/modules/browser/router.ts`, `originMonitor`) и обновляет origin, роняя старые control-ключи.

## Что отключено

На `ts` выключены временные туннели, которые перезаписывали `publicUrl` и меняли адрес при каждом рестарте:

```bash
systemctl disable --now alive-browser-tunnel@main alive-browser-tunnel@developer \
  alive-browser-tunnel@slava-manager alive-browser-tunnel@sre_devops
systemctl disable --now alive-browser-tunnel-watch.timer alive-browser-tunnel-watch.service
```

Юниты и скрипты (`/home/rimgro/.local/lib/alive-browser-tunnel.mjs`, `/usr/local/lib/alive-browser-tunnel-watch.mjs`)
остались на диске — вернуть Quick Tunnel можно обычным `systemctl enable --now`.

## Проверка

```bash
# на любой машине
for p in 4323 4324 4325 4326 4327; do
  curl -sS -m 20 --resolve tungnetwork.ftp.sh:$p:153.52.66.88 \
    -o /dev/null -w "$p: %{http_code} tls=%{ssl_verify_result}\n" https://tungnetwork.ftp.sh:$p/browser
done
```

Ожидаемо `200` (страница «Alive browser: открой новую кнопку браузера из своего личного чата»).
`502` = туннель жив, но на `ts` не запущен агент (его порт `432X` никто не слушает).

```bash
# vpn2
systemctl status rathole-server; journalctl -u rathole-server -n 20
# ts
systemctl status rathole-client; journalctl -u rathole-client -n 20
```

## Добавить новый порт

1. `ts` `/etc/rathole/client.toml`: `[client.services.NAME]` → `local_addr = "127.0.0.1:PORT"`.
2. `vpn2` `/etc/rathole/server.toml`: `[server.services.NAME]` → `bind_addr = "127.0.0.1:1PORT"`.
3. `vpn2` `/etc/nginx/conf.d/alive-tunnels.conf`: upstream `127.0.0.1:1PORT` + server-блок `listen PORT ssl`.
4. `systemctl restart rathole-client` (ts), `systemctl restart rathole-server && nginx -t && systemctl reload nginx` (vpn2).
   rathole умеет hot-reload конфига, но рестарт надёжнее и рвёт только этот туннель.

## Ограничения

- Домен один и сертификат на один SAN (без wildcard), поддомены в DNS не настроены — поэтому разные агенты
  различаются портами, а не именами.
- Порт `443` на vpn2 занят xray/REALITY, `8443` тоже; поэтому пульты живут на 4323-4327.
- Контрольный порт `23333` открыт наружу и защищён только токеном (rathole v0.5 использует Noise-хендшейк).
