@echo off
setlocal
cd /d "%~dp0"
echo AVENIX backend setup
where node >nul 2>nul || (echo Node.js is not installed. Install Node.js 20+ first.& pause & exit /b 1)
where npm >nul 2>nul || (echo npm is not available in PATH.& pause & exit /b 1)
echo Node version:
node -v
echo npm version:
npm -v
echo Installing dependencies from:
echo %CD%
if not exist package.json (echo ERROR: package.json is missing from this folder.& pause & exit /b 1)
npm install
if errorlevel 1 (echo npm install failed. Copy the complete error output when asking for help.& pause & exit /b 1)
echo.
echo Dependencies installed successfully.
echo Next: edit env.json with your NEW rotated credentials, then run npm run db:validate
pause
