# Движки на Rust

Workspace из трёх крейтов:

| Крейт | Что делает |
|---|---|
| `ipc` | протокол JSON-строк через stdin/stdout: команды, ответы, события, запросы к окну |
| `printshare-engine` | RAW-серверы (по порту на принтер), веб-печать (`tiny_http`), обнаружение по UDP, спулер Windows через `windows-sys` (winspool), тестовый спулер в памяти для других ОС |
| `printsim-engine` | эмулятор принтера: порт RAW, ограничение скорости приёма, анализ формата, печать по страницам, бумага/тонер/сбои, хранение отпечатков |

```bash
cargo test                       # все тесты, любая ОС
cargo build --release            # на Windows
cargo build --release --target x86_64-pc-windows-gnu   # из Linux (MinGW)
```

Протокол и список команд: [../docs/ENGINE.md](../docs/ENGINE.md).
