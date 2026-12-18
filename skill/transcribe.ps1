# NoteCast 文字起こし（Claude Code なしで使う場合）
# 使い方（PowerShell）:  $u='https://notecast.xxx.workers.dev'; irm "$u/skill/transcribe.ps1" | iex
#   特定の動画にするときは先に  $v='動画のリンク'  を足す（例  $v='https://…/v/abc'; $u='…'; irm … | iex）
$ErrorActionPreference = 'Stop'
$py = Join-Path $HOME '.claude\skills\notecast-summary\notecast.py'
if (-not (Test-Path $py)) {
  Write-Host 'まだインストールされていません。録画ページの「① インストール」のコマンドを先に実行してください。' -ForegroundColor Yellow
  return
}
$exe = $null; $pre = @()
if (Get-Command py -ErrorAction SilentlyContinue) { $exe = 'py'; $pre = @('-3') }
elseif (Get-Command python -ErrorAction SilentlyContinue) { $exe = 'python' }
if (-not $exe) { Write-Host 'Python が見つかりません。インストールのコマンドをもう一度実行してください。' -ForegroundColor Yellow; return }
$target = if ($v) { $v } else { 'latest' }
Write-Host "== NoteCast 文字起こし（$target）==" -ForegroundColor Cyan
& $exe @pre $py transcribe $target --publish
$v = $null
