# bt_upload —— 把浏览器里的文件拖进终端窗口，上传到当前目录（信标 Windows 命令行）
#
# 用法：
#   bt_upload       # 执行后把文件拖进终端窗口（可多次拖入），Ctrl+C 结束
$ErrorActionPreference = 'Stop'
$ESC = [char]27
$BEL = [char]7

function Write-Osc([string]$payload) {
  [Console]::Write("$ESC]1339;$payload$BEL")
  [Console]::Out.Flush()
}

if ($args.Count -gt 0) {
  if ($args[0] -eq '-h' -or $args[0] -eq '--help') {
    [Console]::Error.WriteLine('用法: bt_upload  （无参数；执行后把文件拖进终端窗口，可多次拖入，Ctrl+C 结束）')
    exit 0
  }
  [Console]::Error.WriteLine('bt_upload: 不需要参数。执行 bt_upload 后把文件拖进终端窗口即可。')
  exit 1
}

if (-not $env:BT_PANE_ID) {
  [Console]::Error.WriteLine('bt_upload: 当前窗口没有凭据。')
  [Console]::Error.WriteLine('        bt_upload 需要在浏览器终端窗口里运行（本机、SSH 或信标窗口都支持）。')
  exit 1
}

$cwd = (Get-Location).ProviderPath
$reqId = "$PID-" + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$json = @{ reqId = $reqId; action = 'upload'; cwd = $cwd; dropOnly = $true } | ConvertTo-Json -Compress
$payload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))

Write-Osc $payload
[Console]::WriteLine("bt_upload: 把文件拖进终端窗口即可上传到 $cwd（可多次拖入，Ctrl+C 结束）")
[Console]::Write("等待拖入文件…")
[Console]::Out.Flush()

while ($true) {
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
      if ($total -gt 0) {
        $pct = [int]($bytes * 100 / $total)
        [Console]::Write(("`r上传中 {0:N1} MB / {1:N1} MB  {2}%" -f ($bytes / 1MB), ($total / 1MB), $pct))
      } else {
        [Console]::Write(("`r上传中 {0:N1} MB" -f ($bytes / 1MB)))
      }
      [Console]::Out.Flush()
    }
    'batch' {
      [Console]::Write(("`r" + (' ' * 60) + "`r"))
      [Console]::WriteLine(("已上传 {0}" -f $msg))
      [Console]::Write("等待拖入文件…")
      [Console]::Out.Flush()
    }
    'error' {
      [Console]::Write(("`r" + (' ' * 60) + "`r"))
      [Console]::Error.WriteLine("bt_upload: $msg")
      [Console]::Write("等待拖入文件…")
      [Console]::Out.Flush()
    }
  }
}
