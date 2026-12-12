@echo off
cd /d "%~dp0"
if not exist .env (
  copy .env.example .env
  echo Created .env. Edit it and add your Neon connection string and Daraja settings.
  pause
  exit /b 1
)
if not exist node_modules (
  echo Installing dependencies...
  npm install
)
npm start
pause
