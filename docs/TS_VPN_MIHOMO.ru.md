# VPN на ts (mihomo) — что чинилось 2026-11-03

> **2026-12-06:** клиент переведён на sing-box (`hiddify-core` + `finalmask`),
> см. `TS_VPN_SINGBOX.ru.md`. Этот документ оставлен как история mihomo-периода.

Короткая запись о состоянии клиента на `ts` (AMELIA-PC) и о том, что от него зависит на vpn2.
Подробный разбор конфига — на самой машине: `/etc/mihomo/README.ts-vpn.md`
(`ssh ts 'sudo cat /etc/mihomo/README.ts-vpn.md'`).

## Симптомы

- Часть сайтов не открывалась вообще (`www.youtube.com` → `000`, TLS `unexpected eof`), Telegram/GitHub то работали, то нет.
- В журнале mihomo — пачки `dial PROXY ... vids-harvest-....trycloudflare.com:443 connect error: context deadline exceeded`
  и ~3900 строк в час `dial DIRECT (match IPCIDR/153.52.66.88/32) --> 153.52.66.88:23333 i/o timeout`.
- Задержки ~600 мс на единственной живой ноде, при рестарте туннеля на vpn2 VPN умирал до ручной правки конфига.

## Причины

1. **Ноды были вбиты в конфиг руками** (`uuid: '8'`, REALITY `sid` из подписки от 13 октября).
   После смены клиентов в панели vpn2 direct-ноды молча умерли: TCP/TLS открывались, а handshake не проходил.
2. **CDN-нода указывала на хостнейм одноразового Quick Tunnel.** Каждый рестарт `vpn2-cdn-tunnel.service`
   выдаёт новый `*.trycloudflare.com`, поэтому нода в конфиге устаревала навсегда.
3. **Хост-DNS не шёл через прокси.** `/etc/resolv.conf` вёл в Tailscale MagicDNS, его апстрим отдавал
   `www.youtube.com` только с AAAA (без A) → приложения пытались идти в мёртвый IPv6. Часть доменов вообще не резолвилась.
4. **Пустой выбор в группе `PROXY`** после правки конфига (в `cache.db` остался выбор удалённой `CDN-WS`) — трафик не шёл совсем.
5. `alive-*` туннели на ts были мертвы: `rathole-client` стучался в `153.52.66.88:23333`, а этот IPv4 заблокирован аплинком.

## Что сделано

**ts** (`/etc/mihomo/config.yaml`, бэкапы `config.yaml.bak-provider-*`):

- ноды → `proxy-providers.vpn2` с подписки панели через **закреплённый** туннель
  `https://desired-clinic-absent-professionals.trycloudflare.com/hello/<subId>` (хостнейм не меняется);
  `interval: 3600`, health-check на `generate_204`;
- группы: `auto` (`url-test` по всем нодам, tolerance 80) + `PROXY` (`select`, по умолчанию `auto`);
- правило `DOMAIN,desired-clinic-…trycloudflare.com,DIRECT` — чтобы обновление подписки не шло через сам VPN;
- правило `IP-CIDR,201.10.87.33/32,DIRECT,no-resolve` для «чистого» IP vpn2;
- DNS хоста → `172.17.0.1` (mihomo fake-ip), WSL-генерация `resolv.conf` выключена (`/etc/wsl.conf`),
  Tailscale DNS выключен (`tailscale set --accept-dns=false`), имена tailnet-пиров заданы в `hosts:` mihomo;
- `/etc/rathole/client.toml`: `remote_addr = "201.10.87.33:23333"` (см. `RATHOLE_TUNNELS.ru.md`).

**vpn2**:

- `vpn2-cdn-publish.timer` (`OnBootSec=2min`, `OnUnitActiveSec=5min`) — теперь `publish_cdn.py` сам
  подставляет актуальный хост Quick Tunnel в inbound `TCP CDN BYPASS` и в подписки после каждой ротации.

## 2026-11-04: Groq был в DIRECT

`api.groq.com` отдавал `403 {"error":{"message":"Forbidden"}}` за ~0.1 c (CF-edge `DME`, Москва):
в правилах стояло `- DOMAIN-SUFFIX,groq.com,DIRECT`, а Groq режет РФ по гео. Через PROXY (выход —
vpn2, `201.10.87.33`) тот же запрос даёт `401 Invalid API Key`, т.е. до API доходит.

Правка: `- DOMAIN-SUFFIX,groq.com,DIRECT` → `,PROXY` (`/etc/mihomo/config.yaml`, бэкап
`config.yaml.bak-groq-*`), применено горячим `PUT /configs?force=true` через external-controller
(без рестарта TUN). `GROQ_API_KEY` на ts пока нигде не задан — для транскрипции его надо добавить в env alive.

## 2026-12-03: Hysteria2 «выигрывала» url-test и душила полосу

`auto` (latency-only `url-test`) всегда выбирал `🇪🇺Hysteria` (Hysteria2, QUIC 0-RTT, ~400 мс),
но на этом ISP её реальная скорость была ~0,2 МБ/с, а единственная живая VLESS/Reality-нода
`🇵🇱 Poland` при ~650 мс выдавала до ~3,3 МБ/с. Итог: «VPN работает, но всё еле грузится».

Правка `/etc/mihomo/config.yaml`: в группу `auto` добавлено `exclude-type: hysteria2`
(Hysteria остаётся доступна вручную в `PROXY`). Применено hot-reload'ом. После этого `auto` держит
`🇵🇱 Poland`; проверка 20 МБ через прокси — 1–3,7 МБ/с вместо ~0,2 МБ/с.

## Проверка

```bash
ssh ts 'curl -s -o /dev/null -w "%{http_code} %{time_total}\n" https://api.groq.com/openai/v1/models'  # 401 (доходит)
ssh ts 'curl -s -o /dev/null -w "%{http_code} %{time_total}\n" https://www.youtube.com'   # 200 ~0.9s
ssh ts 'tailscale ping --c 2 desktop-luu636h.taile85048.ts.net'                            # pong, direct
curl -sk -o /dev/null -w "%{http_code}\n" https://tungnetwork.ftp.sh:7777/                 # 303 (login alive)
```

Полоса через прокси ~5 МБ/с, задержки нод 400–600 мс (CF edge FRA), переключение на живую ноду — автоматическое.

## Осталось / на будущее

- Закреплённый туннель сейчас отдаёт **подписку** (`--url 127.0.0.1:17707`). Если поднять его с ingress-правилами
  (`/connect/*` → xray:18084, `/hello/*` → релей:17707), можно вообще избавиться от ротации Quick Tunnel для прокси.
- `subId` в `config.yaml` — bearer-секрет: конфиг `600 root:root`, не копировать в репозиторий и в чат.
- `ssh vpn2` с рабочей машины через CDN-SOCKS сейчас нестабилен; обходной путь —
  `ssh -o ProxyCommand=none -o HostName=201.10.87.33 vpn2`.
