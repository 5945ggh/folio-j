$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
try {
    $request = ConvertFrom-Json -InputObject $env:FOLIO_NATIVE_PICKER_REQUEST
    Add-Type -LiteralPath (Join-Path $PSScriptRoot 'windows.cs')
    $path = [FolioNativePicker]::Pick(
        ($request.mode -eq 'directory'),
        [string]$request.title,
        [string]$request.initial_directory,
        [string[]]@($request.extensions)
    )
    $result = if ($null -eq $path) {
        @{ status = 'cancelled'; path = $null }
    } else {
        @{ status = 'selected'; path = $path }
    }
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $result -Compress))
} catch {
    [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
    exit 1
}
