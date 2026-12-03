@ECHO OFF
REM SBN memoized regression shim. memo-npm.mjs decides (and exits); a real suite then runs while only this cmd waits.
SETLOCAL
IF "%SBN_MEMO_NODE%"=="" SET "SBN_MEMO_NODE=node"
SET "MEMO_JS=%~dp0..\memo-npm.mjs"
SET "MEMO_TOK=%RANDOM%%RANDOM%%RANDOM%%RANDOM%"
"%SBN_MEMO_NODE%" "%MEMO_JS%" begin %MEMO_TOK% %*
IF ERRORLEVEL 1 EXIT /B %ERRORLEVEL%
SET "MEMO_MODE="
FOR /F "usebackq tokens=1,2,3,4 delims=|" %%A IN ("%TEMP%\sbn-memo-%MEMO_TOK%.txt") DO (SET "MEMO_MODE=%%A" & SET "MEMO_A=%%B" & SET "MEMO_B=%%C" & SET "MEMO_P=%%D")
DEL "%TEMP%\sbn-memo-%MEMO_TOK%.txt" >NUL 2>&1
IF "%MEMO_MODE%"=="REPLAYED" EXIT /B %MEMO_A%
IF "%MEMO_MODE%"=="PASS" GOTO pass
IF "%MEMO_MODE%"=="REAL" GOTO real
ECHO [memo-npm] no decision for: %* 1>&2
EXIT /B 98
:pass
SET "PATH=%MEMO_P%"
"%SBN_MEMO_NODE%" "%MEMO_A%" %*
SET "MEMO_RC=%ERRORLEVEL%"
"%SBN_MEMO_NODE%" "%MEMO_JS%" pass %MEMO_RC% %*
EXIT /B %MEMO_RC%
:real
SET "PATH=%MEMO_P%"
"%SBN_MEMO_NODE%" "%MEMO_B%" %* 1>"%MEMO_A%.out" 2>"%MEMO_A%.err"
SET "MEMO_RC=%ERRORLEVEL%"
"%SBN_MEMO_NODE%" "%MEMO_JS%" end "%MEMO_A%" %MEMO_RC%
EXIT /B %MEMO_RC%
