@echo off
chcp 65001 >nul
"%MELOPITA_HOST_BINARY%" _terminal-done 0
set "MELOPITA_PREVIOUS_EXIT=0"
:again
"%MELOPITA_HOST_BINARY%" _terminal-wait
if errorlevel 1 exit /b 1
"%SystemRoot%\System32\cmd.exe" /d /c exit %MELOPITA_PREVIOUS_EXIT%
call "%MELOPITA_SESSION_DIR%\job.cmd"
@set "MELOPITA_PREVIOUS_EXIT=%errorlevel%"
@"%MELOPITA_HOST_BINARY%" _terminal-done %MELOPITA_PREVIOUS_EXIT%
@echo off
goto again
