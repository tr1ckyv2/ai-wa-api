@echo off
setlocal
rem Edit these paths if your llama.cpp or model files are in a different place.
set LLAMA_DIR=C:\LocalAI\llama.cpp
set MODEL_DIR=C:\LocalAI\models
set MODEL=%MODEL_DIR%\gemma-4-26B-A4B-it-uncensored-Q4_K_M.gguf
set MMPROJ=%MODEL_DIR%\mmproj-gemma-4-26B-A4B-it-Q8_0.gguf
set SLOT_DIR=%LLAMA_DIR%\slot-cache

rem Default CPU profile: six physical cores for generation, all logical CPUs for batch.
rem Change the masks in scripts/optimize.mjs (or CPU_MASK/BATCH_CPU_MASK) for another CPU.
set "CPU_FLAGS=-t 6 -tb 12 -b 1024 -ub 512 -C 0x555 -Cb 0xFFF --cpu-strict 1 --cpu-strict-batch 1"
pushd "%~dp0"
if exist llama-cpu.json for /f "delims=" %%F in ('node scripts\optimize.mjs --flags') do set "CPU_FLAGS=%%F"
popd
cd /d "%LLAMA_DIR%"
if not exist "%SLOT_DIR%" mkdir "%SLOT_DIR%"
llama-server.exe -m "%MODEL%" --mmproj "%MMPROJ%" --alias gemma4-26b %CPU_FLAGS% -c 16384 -np 1 -fa on -ctk q8_0 -ctv q8_0 --jinja --host 127.0.0.1 --port 8080 --slot-save-path "%SLOT_DIR%"
pause
