# VPN на ts: mihomo → sing-box (2026-12-06)

Клиент на `ts` (AMELIA-PC, WSL) переведён с mihomo на **sing-box**. Движок —
`hiddify-core v6.0.0` (это форк sing-box `1.15.0-alpha.13`), потому что только
он умеет `finalmask` — ту самую фрагментацию ClientHello, которой пользуется
Hiddify на Windows и которая требуется этому провайдеру.

Подписка та же: Horizon VPN. Ноды не хардкодятся, RU-ноды выбрасываются.

## Почему не ванильный sing-box

Проверено на живом канале 2026-12-06:

- без фрагментации все ноды — `context deadline exceeded` (mihomo тоже не мог:
  у всех нод `delay: 0`);
- встроенный `tls.fragment` ванильного sing-box режет ClientHello только по
  меткам SNI (2–3 куска) — не помогает;
- `tls_record_fragment` — тоже не помогает;
- `tls_spoof` для Reality вообще запрещён (`spoof is unsupported in reality`);
- `finalmask` из подписки (`length 10-20`, `packets tlshello`,
  `interval 10-20`) — работает: 9 из 10 нод отвечают за 0.3 с.

Поэтому стоит `hiddify-core`, который читает обычный sing-box JSON и
дополнительно понимает `finalmask`. Ванильный sing-box 1.14.8 оставлен в
`/usr/local/bin/sing-box` **только для проверки конфига** (без `finalmask`).

## Что получилось

| | mihomo (было) | сейчас |
| --- | --- | --- |
| движок | mihomo 1.19.32 | hiddify-core 6.0.0 (sing-box 1.15-alpha) |
| TUN | `mihomo`, 198.18.0.1/30 | `singbox`, 172.19.0.1/30 |
| mixed-порт | 127.0.0.1:7890 | 127.0.0.1:7890 |
| API | Clash API 127.0.0.1:9090, тот же secret | 127.0.0.1:9090, тот же secret |
| DNS | fake-ip, listen 172.17.0.1:53 | fake-ip 198.18.0.0/16 + hijack |
| Авто-выбор | `url-test`, 120 с, tolerance 80 | `urltest`, 2 мин, tolerance 80 |
| Ручной выбор | `PROXY` (select) | `PROXY` (select) |
| RU-ноды | были в списке | **выброшены** |
| фрагментация | не было | `finalmask` 10–20 / 10–20 tlshello |

Проверка: `youtube.com` → 200 за ~1 с, выход `50.7.28.x` (FDC, DE),
`api.groq.com` → 401 (доходит), `ozon.ru` → 307 (DIRECT, 0.2 с),
`opencode.ai` → 200 (DIRECT).

## Российские ноды

Подписка отдаёт 12 нод, 2 из них российские: `🇷🇺 Russia` и
`🇷🇺 WHITE LIST | TEST v3` (xhttp). Генератор отбрасывает всё, где в имени есть
`🇷🇺` / `Russia` / `White list`, или сервер заканчивается на `.ru`.
В `auto` и `PROXY` — только иностранные ноды. Если когда-то понадобится RU-выход,
правится `is_russian()` в `/usr/local/bin/singbox-sub-update`.

## Правила DIRECT (как было)

- RU-домены (geosite `category-ru`) и RU-IP (geoip `ru`) — локальные `.srs`;
- `100.64.0.0/10`, `10/8`, `172.16/12`, `192.168/16`;
- `153.52.66.88`, `94.159.98.47`, `201.10.87.33` (vpn2/vpn3);
- `opencode.ai`, `api.cloudflare.com`, `ipapi.co`, `ipinfo.io`, `ip-api.com`,
  `raw.githubusercontent.com`, Ozon;
- `sub.b2horizon.click` (чтобы обновление не зависело от VPN);
- `groq.com` — принудительно `PROXY` (иначе 403 из РФ).

Остальное — `PROXY`.

## Обновление подписки

`singbox-sub-update.timer` раз в час:

1. скачивает подписку (base64 `vless://` / `hysteria2://`);
2. конвертирует в outbound'ы, добавляет `finalmask`, выбрасывает RU;
3. скачивает `ru-sites.srs` / `ru-ip.srs` напрямую;
4. проверяет копию конфига без `finalmask` ванильным `sing-box check`;
5. атомарно заменяет `/etc/sing-box/config.json`;
6. перезапускает `hiddify-core.service` только при изменениях; если сервис
   не поднялся — возвращает предыдущий конфиг и перезапускает его.

Секрет подписки лежит в `/usr/local/bin/singbox-sub-update` (0700 root), не в git.

## Файлы на ts

| Что | Где |
| --- | --- |
| движок | `/usr/local/bin/hiddify-core` (6.0.0) |
| валидатор | `/usr/local/bin/sing-box` (1.14.8, только check) |
| конфиг | `/etc/sing-box/config.json` |
| шаблон | `/etc/sing-box/config.template.json` |
| RU-правила | `/etc/sing-box/rules/*.srs` |
| генератор | `/usr/local/bin/singbox-sub-update` |
| кэш | `/var/lib/sing-box/cache.db` |
| юниты | `hiddify-core.service`, `singbox-sub-update.{service,timer}` |
| выключено | `sing-box.service`, `mihomo.service` (для отката) |

## Диагностика

```bash
ssh ts 'systemctl status hiddify-core --no-pager'
ssh ts 'sudo journalctl -u hiddify-core -n 50 --no-pager'

S=$(ssh ts 'sudo python3 -c "import json;print(json.load(open(\"/etc/sing-box/config.json\"))[\"experimental\"][\"clash_api\"][\"secret\"])"')
ssh ts "curl -s -H 'Authorization: Bearer $S' http://127.0.0.1:9090/proxies/auto"
ssh ts "curl -s -H 'Authorization: Bearer $S' http://127.0.0.1:9090/proxies/PROXY"
```

В логах hiddify-core есть `monitoring: MONITORING result <нода>: <ms>` — это
живые замеры. `🇳🇱 Netherlands` сейчас стабильно не отвечает, остальные 9 живы.

## Откат

Ванильный sing-box (без фрагментации, ноды не пройдут, но конфиг валиден
после удаления `finalmask`):

```bash
ssh ts 'sudo systemctl disable --now hiddify-core'
ssh ts 'sudo systemctl enable --now sing-box'
```

Обратно на mihomo:

```bash
ssh ts 'sudo systemctl disable --now hiddify-core singbox-sub-update.timer'
ssh ts 'sudo systemctl enable --now mihomo'
```

`/etc/resolv.conf` (`nameserver 1.1.1.1`) можно оставить: mihomo тоже
перехватывает DNS на TUN.
