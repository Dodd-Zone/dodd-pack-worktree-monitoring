$ErrorActionPreference = "Stop"
$tree = $null
try {
    Add-Type -Path (Join-Path $PSScriptRoot "ResidualTree.cs")
    [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false, $true)
    $manifest = ConvertFrom-Json -InputObject ([Console]::ReadLine())
    $tree = New-Object ResidualTree($manifest.root, $manifest.target)
    if ($manifest.identify) {
        # Before Git's removal: the file system, and on ReFS the 128-bit ID of each entry. Removes nothing.
        $system = $tree.FileSystem()
        [Console]::WriteLine($system)
        if ($system -ceq "ReFS") {
            foreach ($entry in $manifest.entries) { [Console]::WriteLine($tree.Identify($entry.name, $entry.directory, $entry.identity)) }
        }
        return
    }
    foreach ($entry in $manifest.entries) {
        $tree.Pin($entry.name, $entry.directory, $entry.identity, $entry.file)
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
