@echo off
title Vision AI Kiosk POS - May Tram (Client)
color 0B

:: ========================================================
:: CAU HINH IP CUA MAY CHU (TU DIEU CHINH IP TAI DAY)
:: ========================================================
set SERVER_IP=192.168.1.10
set SERVER_PORT=8095

set KIOSK_URL=http://%SERVER_IP%:%SERVER_PORT%
set KIOSK_PROFILE=%LOCALAPPDATA%\VisionAIKiosk\BrowserProfile

echo ========================================================
echo      VISION AI KIOSK POS - KET NOI TOI MAY CHU
echo ========================================================
echo   Dia chi May Chu: %KIOSK_URL%
echo ========================================================
echo.

set CHROME="C:\Program Files\Google\Chrome\Application\chrome.exe"
set CHROME_X86="C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
set EDGE="C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
set EDGE_64="C:\Program Files\Microsoft\Edge\Application\msedge.exe"

set BROWSER_FLAGS=--app=%KIOSK_URL% --start-maximized --unsafely-treat-insecure-origin-as-secure=%KIOSK_URL% --user-data-dir="%KIOSK_PROFILE%"

if exist %CHROME% (
    start "" %CHROME% %BROWSER_FLAGS%
) else if exist %CHROME_X86% (
    start "" %CHROME_X86% %BROWSER_FLAGS%
) else if exist %EDGE_64% (
    start "" %EDGE_64% %BROWSER_FLAGS%
) else if exist %EDGE% (
    start "" %EDGE% %BROWSER_FLAGS%
) else (
    start %KIOSK_URL%
)

timeout /t 3 >nul
exit
