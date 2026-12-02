# bt_download <文件|目录>... —— 把信标上的文件通过浏览器下载下来（信标 Windows 命令行）
#
# 用法：
#   bt_download a.zip
#   bt_download some-dir\        # 目录会打包成 tar.gz（需要系统自带 tar）
#   bt_download a.log b.csv      # 多个文件会打包成 tar.gz
$ErrorActionPreference = 'Stop'
$ESC = [char]27
$BEL = [char]7

function Write-Osc([string]$payload) {
  [Console]::Write("$ESC]1339;$payload$BEL")
  [Console]::Out.Flush()
}

if ($args.Count -lt 1 -or $args[0] -eq '-h' -or $args[0] -eq '--help') {
  [Console]::Error.WriteLine('用法: bt_download <文件|目录>...')
  [Console]::Error.WriteLine('      单个文件直接下载；目录或多个文件会打包成 tar.gz；本机/SSH/信标窗口都支持')
  exit 0
}

if (-not $env:BT_PANE_ID) {
  [Console]::Error.WriteLine('bt_download: 当前窗口没有凭据。')
  [Console]::Error.WriteLine('          bt_download 需要在浏览器终端窗口里运行（本机、SSH 或信标窗口都支持）。')
  exit 1
}

$paths = @()
$pack = $false
foreach ($arg in $args) {
  $p = $arg
  if ($p -eq '~') { $p = $env:USERPROFILE }
  elseif ($p -like '~/*' -or $p -like '~\*') { $p = Join-Path $env:USERPROFILE $p.Substring(2) }
  if (-not (Test-Path -LiteralPath $p)) {
    [Console]::Error.WriteLine("bt_download: 不存在: $p")
    exit 1
  }
  $full = (Resolve-Path -LiteralPath $p -ErrorAction Stop).ProviderPath
  if (Test-Path -LiteralPath $full -PathType Container) { $pack = $true }
  $paths += $full
}
if ($paths.Count -gt 1) { $pack = $true }

$cwd = (Get-Location).ProviderPath
$reqId = "$PID-" + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$json = @{ reqId = $reqId; cwd = $cwd; paths = $paths; pack = $pack } | ConvertTo-Json -Compress
$payload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))

Write-Osc $payload
[Console]::WriteLine(("bt_download: 开始下载 " + ($paths -join ' ')))
[Console]::Write("等待浏览器…")
[Console]::Out.Flush()

$started = Get-Date
$done = $false
$failed = ''
$lastBytes = 0
while (-not $done) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { Start-Sleep -Milliseconds 200; continue }
  if (-not $line.StartsWith("$reqId|")) { continue }
  $rest = $line.Substring($reqId.Length + 1)
  $parts = $rest.Split('|')
  if ($parts.Count -lt 3) { continue }
  $state = $parts[0]
  $bytes = [int64]$parts[1]
  $total = [int64]$parts[2]
  $msg = if ($parts.Count -gt 3) { $parts[3] } else { '' }
  switch ($state) {
    'progress' {
      $lastBytes = $bytes
      if ($total -gt 0) {
        $pct = [int]($bytes * 100 / $total)
        [Console]::Write(("`r下载中 {0:N1} MB / {1:N1} MB  {2}%" -f ($bytes / 1MB), ($total / 1MB), $pct))
      } else {
        [Console]::Write(("`r下载中 {0:N1} MB" -f ($bytes / 1MB)))
      }
      [Console]::Out.Flush()
    }
    'done' { $done = $true }
    'error' { $failed = $msg; $done = $true }
  }
}
[Console]::Write(("`r" + (' ' * 60) + "`r"))
if ($failed) {
  [Console]::Error.WriteLine("bt_download: 失败  $failed")
  exit 1
}
$elapsed = [int]((Get-Date) - $started).TotalSeconds
[Console]::WriteLine(("bt_download: 完成  {0:N1} MB（用时 {1}s）" -f ($lastBytes / 1MB), $elapsed))
exit 0
