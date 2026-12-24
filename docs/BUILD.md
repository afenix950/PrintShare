# Сборка

## Что нужно

- Rust 1.80+ (`rustup`)
- Node.js 20+
- Для установщиков: NSIS 3 (`makensis`)

## Тесты (любая ОС)

```bash
cd engine && cargo test                 # движки: RAW, веб-печать, PIN, сбои принтера, хранение
cd apps/printshare && npm install && npm test   # окно + настоящий движок через протокол
cd apps/printsim && npm install && npm test
```

## Движки для Windows

На Windows:

```bash
cd engine
cargo build --release
# engine/target/release/printshare-engine.exe, printsim-engine.exe
```

Из Linux (MinGW):

```bash
sudo apt install gcc-mingw-w64-x86-64
rustup target add x86_64-pc-windows-gnu
cd engine && cargo build --release --target x86_64-pc-windows-gnu
# engine/target/x86_64-pc-windows-gnu/release/*.exe
```

`engine/.cargo/config.toml` уже задаёт компоновщик MinGW и статическую сборку CRT — DLL рядом с `.exe` не нужны.

## Установщики

`package.json` каждой программы берёт движок из `engine/target/x86_64-pc-windows-gnu/release/`. Если вы собирали движок на Windows, скопируйте `.exe` туда или поправьте путь в `build.extraResources`.

```bash
cd apps/printshare
npx electron-builder --win dir --x64          # dist/win-unpacked
cd installer && makensis -DSRC=../dist/win-unpacked -DVERSION=2.0.0 printshare.nsi
# dist/PrintShare-Setup-2.0.0.exe

cd apps/printsim
npx electron-builder --win dir --x64
cd installer && makensis -DSRC=../dist/win-unpacked -DVERSION=1.1.0 printsim.nsi
# dist/PrintSim-Setup-1.1.0.exe
```

`electron-builder --win dir` работает и в Linux: значок, версия и манифест администратора записываются в `.exe` без Wine.

## Установщик со своим драйвером

Положите файлы драйвера в `apps/printshare/drivers/<id>/` рядом с `driver.json` (для Canon MF3010 — папку `x64` из архива `MF3010MFDriverV3901WPEN`) и соберите как обычно. Такой установщик можно использовать только в рамках лицензии производителя драйвера — выкладывать его публично нельзя.
