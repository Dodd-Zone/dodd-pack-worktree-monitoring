$ErrorActionPreference = "Stop"
$tree = $null
try {
    Add-Type -Path (Join-Path $PSScriptRoot "ResidualTree.cs")
    [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false, $true)
    $manifest = ConvertFrom-Json -InputObject ([Console]::ReadLine())
    $tree = New-Object ResidualTree($manifest.root, $manifest.target)
    foreach ($entry in $manifest.entries) {
        $tree.Pin($entry.name, $entry.directory, $entry.identity)
    }
    $tree.VerifyInventory()
    [Console]::WriteLine("pinned")
    if ([Console]::ReadLine() -cne "apply") { throw "apply missing" }
    $tree.Remove()
    [Console]::WriteLine("removed")
} catch {
    # Only messages from the native verifier are safe to include in CLI output.
    $cause = $_.Exception.GetBaseException()
    if ($cause.GetType() -eq [IO.IOException]) { [Console]::Error.WriteLine($cause.Message) }
    exit 1
} finally {
    if ($null -ne $tree) { $tree.Dispose() }
}
