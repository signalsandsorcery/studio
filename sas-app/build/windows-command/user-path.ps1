# Studio's folder on the user's own PATH: read, add, or remove. `sas command` and the uninstaller run it. The installer runs
# `replace` when Studio has moved: an entry of the old folder becomes one of the new folder, at the same place.
# Every other entry stays as it is written: %VARIABLES% are not replaced, and the value keeps its type.
param(
  [Parameter(Mandatory)][ValidateSet('read', 'add', 'remove', 'replace')][string]$Do,
  [Parameter(Mandatory)][string]$Folder,
  [string]$Key = 'Environment',
  [string]$From
)
$ErrorActionPreference = 'Stop'
try {
  if ($Folder.Contains(';')) { throw "a folder with a ; in its name cannot stand on the PATH: $Folder" }
  $registry = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($Key, $Do -ne 'read')
  if ($null -eq $registry) { throw "the user's environment cannot be opened" }
  $there = $registry.GetValueNames() -contains 'Path'
  $kind = if ($there) { [string]$registry.GetValueKind('Path') } else { 'ExpandString' }
  if ($kind -notin 'String', 'ExpandString') { throw "the user's PATH is not a text" }
  $old = [string]$registry.GetValue('Path', '', 'DoNotExpandEnvironmentNames')

  function Test-Ours([string]$Entry, [string]$Ours = $Folder) {
    [Environment]::ExpandEnvironmentVariables($Entry).Trim().Trim('"').TrimEnd('\') -ieq $Ours.TrimEnd('\')
  }
  $entries = @($old -split ';')
  $new = $old
  if ($Do -eq 'remove') { $new = @($entries | Where-Object { -not (Test-Ours $_) }) -join ';' }
  elseif ($Do -eq 'add' -and -not @($entries | Where-Object { Test-Ours $_ })) {
    $new = if ($old -eq '' -or $old.EndsWith(';')) { $old + $Folder } else { $old + ';' + $Folder }
  }
  # The folder it comes from may still have a Studio: one for all users stays when a person installs one of their own.
  elseif ($Do -eq 'replace' -and $From -and -not (Test-Ours $From) -and -not (Test-Path -LiteralPath (Join-Path $From 'sas.cmd'))) {
    $there = @($entries | Where-Object { Test-Ours $_ }).Count -gt 0
    $new = @(foreach ($entry in $entries) {
      if (-not (Test-Ours $entry $From)) { $entry } elseif (-not $there) { $there = $true; $Folder }
    }) -join ';'
  }
  if ($new -cne $old) {
    if ($new -eq '') { $registry.DeleteValue('Path') } else { $registry.SetValue('Path', $new, $kind) }
    # Setting any variable of the user tells the running programs, so that a new console sees the change. This one is
    # not there, and is not there afterwards.
    if ($Key -eq 'Environment') { [Environment]::SetEnvironmentVariable('SAS_COMMAND_ADDED', $null, 'User') }
  }
  $all = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Control\Session Manager\Environment')
  $answer = @{
    system = [string]$all.GetValue('Path', '')
    user   = [Environment]::ExpandEnvironmentVariables($new)
  } | ConvertTo-Json -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($answer)
  $out = [Console]::OpenStandardOutput()
  $out.Write($bytes, 0, $bytes.Length)
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
