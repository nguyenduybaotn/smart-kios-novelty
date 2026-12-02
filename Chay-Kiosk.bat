@echo off
title Vision AI Kiosk POS - Khoi Dong (May Chu)
color 0A

:: ========================================================
:: CAU HINH IP MAY CHU (TU DIEU CHINH IP TAI DAY)
:: ========================================================
set KIOSK_IP=192.168.1.10
set KIOSK_PORT=8095

echo ========================================================
echo         VISION AI KIOSK POS - KHOI DONG HE THONG
echo ========================================================
echo.

cd /d "%~dp0server"

:: 1. Kiem tra Node.js
where node >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERROR] May tinh chua cai dat Node.js!
    echo Vui long cai dat Node.js tu: https://nodejs.org/
    pause
    exit /b 1
)

:: 2. Kiem tra thu vien server
if not exist "node_modules" (
    echo [INFO] Dang cai dat thu vien can thiet tu npmjs.org...
    call npm install --registry=https://registry.npmjs.org
)

:: 3. Mo cong Firewall 8095 neu co quyen (bo qua neu da mo hoac khong phai Admin)
netsh advfirewall firewall show rule name="VisionAIKiosk_%KIOSK_PORT%" >nul 2>nul
if %errorlevel% neq 0 (
    netsh advfirewall firewall add rule name="VisionAIKiosk_%KIOSK_PORT%" dir=in action=allow protocol=TCP localport=%KIOSK_PORT% >nul 2>nul
)

:: 4. Khoi dong Backend Server
echo [1/2] Dang khoi dong may chu Kiosk (Cong %KIOSK_PORT%)...
start "Vision AI Kiosk Server" /min cmd /c "node src/index.js"

:: Cho 3 giay de server san sang
timeout /t 3 /nobreak >nul

:: 5. Mo trinh duyet Chrome hoac Edge theo IP (bat Secure Origin cho Webcam USB)
set KIOSK_URL=http://%KIOSK_IP%:%KIOSK_PORT%
set KIOSK_PROFILE=%LOCALAPPDATA%\VisionAIKiosk\BrowserProfile
echo [2/2] Dang mo giao dien Kiosk tai %KIOSK_URL% ...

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

echo.
echo ========================================================
echo   HE THONG DA SAN SANG TAI: %KIOSK_URL%
echo   Tai khoan: admin  ^|  Mat khau: 123456
echo ========================================================
echo.
timeout /t 5 >nul
exit
