<!-- SUPPORT-START -->
<p align="center">
  <b>💛 Поддержать проект</b> · <b>USDT</b> (Tether) в сети <b>TRC20</b>:<br/>
  <code>TEHHyPSeZ7t5vfVJmjtEBkqJdpfcrm1wqg</code>
</p>
<!-- SUPPORT-END -->

<!-- ROSEVPN-BANNER-START -->
<p align="center">
  <a href="https://t.me/rosevpnru_bot">
    <img alt="RoseVPN — быстрый VPN" src="https://img.shields.io/badge/%F0%9F%8C%B9%20RoseVPN-%D0%9F%D0%BE%D0%B4%D0%BA%D0%BB%D1%8E%D1%87%D0%B8%D1%82%D1%8C%D1%81%D1%8F%20%D0%B2%20Telegram-E63946?style=for-the-badge&logo=telegram&logoColor=white&labelColor=1a1a1a" height="40"/>
  </a>
</p>
<p align="center">
  <sub><b>Быстрый VPN с обходом YouTube, Discord, Instagram</b> · Бесплатный пробный период · Подключение за 30 секунд через бот <a href="https://t.me/rosevpnru_bot">@rosevpnru_bot</a></sub>
</p>

---

<!-- ROSEVPN-BANNER-END -->

# UnblockPro — Обход блокировок Discord и YouTube


<p align="center">
  <strong>Автоматический DPI bypass для macOS и Windows</strong><br>
  Разблокируй Discord, YouTube и другие сервисы в один клик
</p>

<p align="center">
  <a href="https://github.com/by-sonic/unblock-pro/releases/latest"><img src="https://img.shields.io/github/v/release/by-sonic/unblock-pro?style=for-the-badge&color=blue&label=version" alt="Version"></a>
  <a href="https://github.com/by-sonic/unblock-pro/releases/latest"><img src="https://img.shields.io/github/downloads/by-sonic/unblock-pro/total?style=for-the-badge&color=green&label=downloads" alt="Downloads"></a>
  <a href="https://github.com/by-sonic/unblock-pro/blob/main/LICENSE"><img src="https://img.shields.io/github/license/by-sonic/unblock-pro?style=for-the-badge&color=purple" alt="License"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-blue?style=for-the-badge" alt="Platform">
</p>

---

## Скачать

| Платформа | Файл | Описание |
|-----------|------|----------|
| **macOS** Apple Silicon (M1/M2/M3/M4) | [UnblockPro-mac-arm64.dmg / .zip](https://github.com/by-sonic/unblock-pro/releases/latest) | Для Mac с M-процессором |
| **macOS** Intel | [UnblockPro-mac-x64.dmg / .zip](https://github.com/by-sonic/unblock-pro/releases/latest) | Для Mac с Intel |
| **Windows** | [UnblockPro-win-setup.exe](https://github.com/by-sonic/unblock-pro/releases/latest) | Установщик |

Для Windows используйте установщик: движок запускается из защищённого каталога
Program Files. Portable-сборка больше не выпускается из-за возможности подмены
бинарников в доступном пользователю каталоге.

> Перейдите в [Releases](https://github.com/by-sonic/unblock-pro/releases/latest) и скачайте версию для вашей ОС

### Системные требования

- **Windows 10 / 11 (x64).** Windows 7 и 8 не поддерживаются: движок обхода (WinDivert + runtime сборки Flowseal) использует системные API, которых там нет. Для Win7 смотрите [ByeDPI Manager](https://github.com/BDManual/ByeDPIManager-Manual/blob/main/win7.md).
- **macOS 12 Monterey или новее**, Intel и Apple Silicon (universal-бинарник `tpws` вложен в приложение). Требование связано с [Electron 38+](https://www.electronjs.org/blog/electron-38-0).

### Другие платформы

Версии под Android и Linux не планируются — приложение написано на Electron и завязано на десктопные механизмы обхода. Готовые решения на том же принципе:

- **Android:** [ByeDPI для Android](https://github.com/dovecoteescapee/ByeDPIAndroid), порты [zapret](https://github.com/bol-van/zapret) под Android
- **Linux:** оригинальный [bol-van/zapret](https://github.com/bol-van/zapret) (nfqws/tpws, ставится скриптом `install_easy.sh`)

---

## Исправления последних версий

**Windows 2.0.23:** если установленная 2.0.22 ошибочно сообщала
`Unprivileged write access: C:\`, обновитесь до [2.0.23](docs/release-2.0.23.md).
Проверка защищённости движка под `Program Files` сохраняется.

**Хотфикс 2.0.22:** устранена ошибка `Node.util.isObject is not a function`
при подключении и очистке на macOS. Обновите 2.0.21 до нового выпуска;
[подробности и инструкция](docs/release-2.0.22.md).

## Что нового в Windows

- Все 22 стратегии `general*.bat` синхронизированы с [Flowseal/zapret-discord-youtube 1.10.4](https://github.com/Flowseal/zapret-discord-youtube/releases/tag/1.10.4), включая `ALT13` и `EXP`; `ALT13` проверяется первой
- Добавлены актуальные Discord/STUN payload-файлы, TCP/UDP-профили, игровые правила и порт `8443`
- Совместимый runtime входит в приложение, а скачанный bundle проверяется по SHA-256
- Списки доменов и исключений обновлены до версии Flowseal `1.10.4`
- Автоподбор проверяет не только страницы, но и YouTube video redirect, Discord CDN и WebSocket gateway

---

## Что это?

**UnblockPro** — десктопное приложение для обхода DPI-блокировок, которое позволяет пользоваться Discord, YouTube и другими сервисами без VPN. Работает на macOS и Windows.

### Ключевые возможности

- **Один клик** — нажмите «Подключить» и всё заработает
- **Автоматический подбор стратегии** — приложение само находит рабочий метод обхода для вашего провайдера
- **Проверка подключения** — стратегия проверяется реальным запросом, а не гаданием
- **macOS + Windows** — полная поддержка обеих платформ
- **Автозапуск** — запускается вместе с системой
- **Автоподключение** — подключается автоматически при старте
- **Системный трей** — работает в фоне, не мешает
- **Безопасная очистка** — прокси-настройки автоматически сбрасываются при выходе

---

## Как это работает

UnblockPro использует технологию [zapret](https://github.com/bol-van/zapret) для обхода Deep Packet Inspection (DPI):

| Платформа | Метод |
|-----------|-------|
| **macOS** | `tpws` — SOCKS5 прокси с модификацией пакетов. Приложение автоматически настраивает системный прокси |
| **Windows** | `winws` — перехватывает пакеты на уровне драйвера через WinDivert. Стратегия `ALT13` и runtime синхронизированы с Flowseal `1.10.4` |

Приложение последовательно тестирует несколько стратегий (split+disorder, split-tls, methodeol, oob и другие), пока не найдёт работающую для вашего провайдера.

---

## Установка

### macOS

1. Скачайте `UnblockPro-*-mac.zip` из [Releases](https://github.com/by-sonic/unblock-pro/releases/latest)
2. Распакуйте ZIP и перетащите `UnblockPro.app` в папку «Программы»
3. **Откройте Терминал** и выполните команду:

```bash
xattr -cr /Applications/UnblockPro.app
```

4. Запустите приложение и нажмите «Подключить»

Обновления на macOS устанавливаются вручную со страницы Releases: неподписанное приложение нельзя безопасно заменить через системный автообновлятор. Приложение покажет новую версию и откроет нужную страницу.

> **Зачем нужна команда?** macOS блокирует приложения без платной подписи Apple Developer ($99/год). Команда `xattr -cr` снимает карантинный флаг — это безопасно, код проекта полностью открыт. Работает на Intel и Apple Silicon (M1/M2/M3).

### Windows

1. Скачайте установщик или портативную версию из [Releases](https://github.com/by-sonic/unblock-pro/releases/latest)
2. Запустите от имени администратора
3. Нажмите «Подключить»

> **Важно:** На Windows требуются права администратора для работы WinDivert

---

## Скриншоты

<p align="center">
  <em>Главный экран — статус подключения, управление в один клик</em>
</p>

---

## FAQ

<details>
<summary><strong>Это VPN?</strong></summary>
Нет. UnblockPro не шифрует трафик и не маршрутизирует его через удалённый сервер. Он модифицирует сетевые пакеты локально, чтобы DPI-системы провайдера не могли распознать и заблокировать запросы к Discord/YouTube.
</details>

<details>
<summary><strong>Безопасно ли это?</strong></summary>
Да. Приложение open-source, не собирает данные, не отправляет трафик через сторонние серверы. Весь код доступен для аудита.
</details>

<details>
<summary><strong>Приложение меняет мой hosts?</strong></summary>
Да, пока обход работает: в hosts добавляется блок с адресами голосовых серверов Discord — без него голос не подключается. Блок помечен маркерами, перед перезаписью создаётся резервная копия <code>hosts.unblockpro.bak</code>, а ваши собственные записи не трогаются.

При отключении блок убирается: hosts имеет приоритет над DNS, поэтому оставленные адреса ломали бы Discord даже с выключенным обходом и под VPN. Деинсталлятор Windows тоже чистит блок. Если записи остались от старой версии — кнопка «Убрать записи из hosts» в главном окне.
</details>

<details>
<summary><strong>Что если приложение крашнется?</strong></summary>
Прокси-настройки автоматически сбрасываются при любом завершении: штатном, аварийном или через kill. При следующем запуске настройки также очищаются для надёжности.
</details>

<details>
<summary><strong>Discord/YouTube всё ещё не работает</strong></summary>
Попробуйте отключиться и подключиться заново — приложение переберёт другие стратегии. Если ни одна не помогла, возможно, ваш провайдер использует продвинутый DPI — создайте Issue и приложите журнал: разверните карточку «Журнал» в главном окне и нажмите «Скопировать журнал».
</details>

<details>
<summary><strong>Что значит «Защита частичная»</strong></summary>
Приложение проверяет каждую стратегию отдельно по YouTube и по Discord. Если ни одна стратегия не открыла оба сервиса, но какая-то открыла один из них — подключение выполняется по ней, а недоступный сервис показывается зачёркнутым.

На macOS и в обычной установке Windows после проверки страницы YouTube приложение запрашивает общедоступную страницу тестового ролика без авторизации. Из неё берётся только имя видеосервера Google. Отдельный запрос к нему проверяет доступность сервера. Само видео не скачивается. Если адрес определить не удалось, в окне появится пометка «Видеосервер YouTube не проверен». В этом случае результат считается частичным и не сохраняется как полностью проверенная стратегия. При автоматическом подборе приложение может повторно запросить страницу, до трёх попыток за один поиск. При резервном запуске через отдельный сценарий UAC доступность видеосервера остаётся неподтверждённой. Проверка не гарантирует воспроизведение конкретного ролика, трансляции или работу голосового канала Discord.

На macOS приложение сохраняет работающий системный DNS. Если система дважды не находит имя одного из проверяемых сервисов, проверяются резервные DNS. Они временно применяются только к службам с автоматической настройкой. При выборе собственного URL смена DNS пропускается.

Так сделано намеренно: на части провайдеров Discord не поднимается ни одной стратегией, и раньше в этом случае отвергались вообще все стратегии, включая те, что полностью чинили YouTube. Лучше рабочий YouTube и честная пометка про Discord, чем «ни одна стратегия не сработала» и ничего.
</details>

<details>
<summary><strong>Как добавить свой домен?</strong></summary>
Откройте блок «Свои домены», добавьте корневой домен без `https://` и пути, затем отключитесь и подключитесь снова. Поддомены учитываются автоматически.
</details>

<details>
<summary><strong>macOS: «файл не был открыт» / Gatekeeper</strong></summary>

Откройте Терминал и выполните:
```bash
xattr -cr /Applications/UnblockPro.app
```
После этого приложение запустится нормально. Это нужно сделать только один раз.

Если скачали `.zip` и распаковали в другую папку — укажите путь к `.app` вместо `/Applications/UnblockPro.app`.
</details>

---

## Разработка

### Исправления в следующей версии после 2.0.20

Исправления описаны в [аудите открытых issues](docs/issue-resolution-2026-09.md),
обновление движков — в [отчёте проверки upstream](docs/runtime-update-2026-09.md):

- карточки «Свои домены» и «Журнал» доступны через прокрутку даже в небольшом окне;
- подбор можно направить на свой HTTPS-ресурс; такой результат подтверждает
  доступность выбранного адреса, а не работу YouTube или Discord;
- журнал сохраняется на диск и копируется кнопкой в приложении;
- сбой самого движка macOS диагностируется отдельно от неудачной стратегии;
- macOS включает upstream-исправление размера стека DNS-потока; проверка запуска
  проходит через разрешение доменного имени, а не только открытие локального порта;
- Windows проверяет защищённость каталога установленного движка. Если проверка
  отклоняет portable-каталог, используйте установщик. Проверка хеша в доступном
  пользователю каталоге сама по себе не защищает от подмены перед запуском.

Движок, профили и списки обновляются вместе с UnblockPro после проверки совместимости.
Программа не загружает произвольный свежий `zapret` при каждом запуске.
На Windows новая версия устанавливается автообновлением, на macOS — вручную
со страницы Releases. Работоспособность стратегии зависит от сети провайдера.

При аварии `tpws` на macOS приложите к issue отчёт `tpws*.ips` из
`~/Library/Logs/DiagnosticReports` (Finder → Переход → Переход к папке).
Перед отправкой проверьте отчёт и удалите личные сведения. Строка
`AMFI: Denying core dump` в системной консоли сама по себе не определяет причину.

Проверка интерфейса без запуска обхода и изменения системных настроек:

```bash
npx electron scripts/renderer-smoke.js
```

```bash
# Клонировать репозиторий
git clone https://github.com/by-sonic/unblock-pro.git
cd unblock-pro

# Установить зависимости
npm install

# Запустить в режиме разработки
npm start

# Собрать для текущей ОС
npm run build

# Собрать для macOS
npm run build:mac

# Собрать для Windows
npm run build:win

# Перерисовать иконки из assets/*.svg (нужно после правки знака)
npm run build:icons
```

### Иконки

Знак живёт в трёх SVG в `assets/`: `icon.svg` (приложение), `tray-icon.svg` (строка меню macOS, чёрный по прозрачному — template image) и `tray-badge.svg` (трей Windows). Геометрия нарисована на сетке 16 единиц и только масштабируется, поэтому края попадают на целый пиксель во всех размерах.

`npm run build:icons` растеризует их через Electron и пакует `.ico`/`.icns` — сторонних зависимостей не нужно. Результаты коммитятся в репозиторий: сборка иконки не рисует. Контрольный лист всех размеров — `assets/icon-preview.html`.

---

## Стек

- **Electron** — кроссплатформенный фреймворк
- **zapret** — движок обхода DPI ([bol-van/zapret](https://github.com/bol-van/zapret))
- **electron-builder** — сборка и дистрибуция
- **GitHub Actions** — автоматические билды при релизе

---

## Лицензия

[MIT](LICENSE) — свободное использование, модификация и распространение.

---

<p align="center">
  <strong>by sonic</strong><br>
  <sub>Если проект помог — поставь ⭐️</sub>
</p>

---

### Ключевые слова / Keywords

> discord разблокировка, youtube разблокировка, обход блокировки discord, обход блокировки youtube, dpi bypass, антиблокировка, разблокировать дискорд, discord россия, youtube россия, zapret gui, обход dpi, discord unblock russia, youtube unblock russia, anti dpi, bypass discord block, unblock discord, unblock youtube
