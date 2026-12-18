# NoteCast 文字起こし・要約スキル（Claude Code用）のインストール
# 使い方（PowerShell）:  $u='https://notecast.xxx.workers.dev'; irm "$u/skill/install.ps1" | iex
$ErrorActionPreference = 'Stop'
if (-not $u) { $u = Read-Host 'NoteCastのURL（例 https://notecast.xxx.workers.dev）' }
$u = $u.TrimEnd('/')

Write-Host ''
Write-Host '== NoteCast 文字起こし・要約スキルをインストールします ==' -ForegroundColor Cyan

# 1. スキルのファイルを Claude Code のスキルフォルダへ
$dir = Join-Path $HOME '.claude\skills\notecast-summary'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$old = Join-Path $HOME '.claude\skills\myloom-summary'   # 旧名のスキルを削除
if (Test-Path $old) { Remove-Item -Recurse -Force $old }
foreach ($f in @('SKILL.md', 'notecast.py')) {
  Invoke-WebRequest -UseBasicParsing -Uri "$u/skill/$f" -OutFile (Join-Path $dir $f)
}
Write-Host "[1/3] スキルを保存しました: $dir" -ForegroundColor Green

# 2. Python と faster-whisper
$exe = $null; $pre = @()
if (Get-Command py -ErrorAction SilentlyContinue) { $exe = 'py'; $pre = @('-3') }
elseif (Get-Command python -ErrorAction SilentlyContinue) { $exe = 'python' }
$ok = $false
if ($exe) { try { & $exe @pre -c "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)"; $ok = ($LASTEXITCODE -eq 0) } catch { } }
if (-not $ok) {
  Write-Host ''
  Write-Host 'Python 3.9 以上が見つかりません。' -ForegroundColor Yellow
  Write-Host '  https://www.python.org/downloads/ からインストールしてください。'
  Write-Host '  （インストール画面の「Add python.exe to PATH」にチェック）'
  Write-Host '  インストール後、PowerShell を開き直して、同じコマンドをもう一度実行してください。'
  return
}
Write-Host '[2/3] 文字起こしAI（faster-whisper）をインストール中…（数分かかります）'
& $exe @pre -m pip install --upgrade --quiet faster-whisper
if ($LASTEXITCODE -ne 0) { Write-Host 'faster-whisper のインストールに失敗しました。' -ForegroundColor Red; return }
Write-Host '[2/3] faster-whisper をインストールしました' -ForegroundColor Green

# 3. NoteCast の接続設定（パスワードはこのPCの中だけに保存）
Write-Host '[3/3] NoteCast の接続設定'
& $exe @pre (Join-Path $dir 'notecast.py') setup --url $u
if ($LASTEXITCODE -ne 0) { Write-Host '接続設定に失敗しました。パスワードを確認して、もう一度実行してください。' -ForegroundColor Red; return }

Write-Host ''
Write-Host '完了！' -ForegroundColor Cyan
Write-Host '■ Claude Code がある場合：Claude Code に次のように頼んでください'
Write-Host '  「NoteCastの最新の録画を要約して」'
Write-Host '  「https://…/v/xxxx を文字起こしして要約して」'
Write-Host '■ Claude Code がない場合：PowerShell で次を実行すると、最新の録画を文字起こしして視聴ページに載せます'
Write-Host "  `$u='$u'; irm `"`$u/skill/transcribe.ps1`" | iex"
