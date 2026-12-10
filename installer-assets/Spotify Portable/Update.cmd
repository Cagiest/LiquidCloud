@echo off
title Spotify Portable - Update
rem Downloads the newest Spotify + Spicetify, then re-applies Spicy Lyrics.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Setup.ps1" -Update
echo.
pause
