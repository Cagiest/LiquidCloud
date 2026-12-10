@echo off
rem Opens a Spicetify prompt that uses this folder's portable config.
rem Example:  Spicetify.cmd apply     (or just double-click it for a prompt)
set "SPICETIFY_CONFIG=%~dp0Data\Spicetify"
set "SPICETIFY_STATE=%~dp0Data\Spicetify\State"
set "PATH=%~dp0App\Spicetify;%PATH%"
rem Always add -n so Spicetify never relaunches Spotify outside the portable launcher
doskey spicetify=spicetify.exe $* -n
if not "%~1"=="" (
  spicetify.exe %* -n
  goto :eof
)
title Spicetify (portable)
echo Portable Spicetify prompt. Config: %SPICETIFY_CONFIG%
echo Close Spotify first, run e.g. "spicetify apply", then start "Spotify Portable.exe".
cmd /k
