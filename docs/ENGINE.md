# Протокол движка

Движок — консольный процесс. Окно пишет в его stdin и читает stdout, **одна строка — один JSON-объект** (UTF-8). Журнал движок пишет в stderr.

## Сообщения

| Направление | Формат | Смысл |
|---|---|---|
| окно → движок | `{"id": 7, "cmd": "jobs.list", "printer": "Canon"}` | команда, аргументы — поля рядом с `cmd` |
| движок → окно | `{"id": 7, "ok": true, "data": [...]}` или `{"id": 7, "ok": false, "error": "текст"}` | ответ на команду |
| движок → окно | `{"event": "job", "data": {...}}` | событие |
| движок → окно | `{"req": 3, "call": "printText", "args": {...}}` | просьба к окну |
| окно → движок | `{"reply": 3, "ok": true, "data": null}` | ответ окна |

Каждая команда выполняется в своём потоке, ответы могут приходить не по порядку. Номер задания в аргументах называется `jobId` (поле `id` занято номером сообщения). Команда `shutdown` или закрытие stdin останавливает движок.

## printshare-engine

| Команда | Аргументы | Ответ |
|---|---|---|
| `hello` | — | `{version, pid}` |
| `configure` | `raw: {принтер: {enabled, port}}`, `web: {enabled, port, pin, maxMb, printers}`, `onlyLan`, `discovery`, `discoveryPort`, `host`, `webRoot`, `assetsRoot`, `tmpDir`, `sumatra` | состояние, как `status` |
| `status` | — | `{raw: [{printer, port, listening, active, error}], web: {running, port, error}, discovery: {running}}` |
| `printers.list` | — | `{printers: [{name, driver, port, shared, shareName, status, type, location, comment, jobs}], default}` |
| `jobs.list` | `printer` | `[{id, document, user, computer, status, pages, printed, size, submitted}]` |
| `jobs.cancel` / `jobs.pause` / `jobs.resume` | `printer`, `jobId` | — |
| `jobs.clear` | `printer` | — |
| `printer.pause` / `printer.resume` / `printer.setDefault` | `printer` | — |
| `raw.send` | `printer`, `data` (base64), `name` | — |
| `print.file` | `printer`, `file`, `name`, `copies`, `monochrome`, `duplex` | — |
| `formats` | — | поддерживаемые расширения |
| `peers` | — | найденные компьютеры |
| `announce` | — | разослать о себе сейчас |
| `lan` | — | адреса и широковещательные адреса этого ПК |

События: `log`, `job` (`{id, source, ip, printer, document, size, status: printing|ok|error|rejected, message}`), `peers`, `status`.
Запросы к окну: `printText` (`{file, printer, copies}`).

Переменная `PRINTSHARE_MOCK_PRINTERS="A;B"` включает тестовый спулер в памяти — так тесты работают на любой ОС.

## printsim-engine

Запуск: `printsim-engine --data <папка> --tz <смещение в минутах>`.

| Команда | Аргументы | Ответ |
|---|---|---|
| `hello` | — | `{version, dir, jobsDir}` |
| `get` | — | `{settings, state, status, listening, listenError, current, queued, receiving, jobs}` |
| `action` | `name`: `power`, `loadPaper`, `emptyPaper`, `jam`, `door`, `toner`, `emptyToner`, `resetCounter`, `cancel`, `testPage`; `arg` — true/false для переключателей | — |
| `settings` | `patch`: `port`, `lan`, `ppm`, `kbps`, `paperCapacity`, `keepJobs` | новые настройки |
| `jobs.path` / `jobs.get` / `jobs.delete` | `jobId` | путь к файлу / задание / — |
| `jobs.clear` | — | — |

`status`: `ready`, `receiving`, `printing`, `off`, `door`, `jam`, `paperout`, `notoner`.
События: `update` (снимок, не чаще ~11 раз в секунду), `job` (принято), `done` (напечатано).
