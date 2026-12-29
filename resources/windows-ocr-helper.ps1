# windows-ocr-helper.ps1
#
# Lightweight Windows OCR helper using Windows.Media.Ocr WinRT API.
# Outputs JSON: { "ocrAvailable": bool, "text": string, "lines": string[] }

param(
    [int]$X = [int]::MinValue,
    [int]$Y = [int]::MinValue,
    [int]$Width = 0,
    [int]$Height = 0
)

$ErrorActionPreference = "Stop"

function Write-OcrFallback {
    @{
        ocrAvailable = $false
        text = ""
        lines = @()
    } | ConvertTo-Json -Compress
    exit 0
}

try {
    Add-Type -AssemblyName System.Drawing
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Runtime.WindowsRuntime

    # Load WinRT types
    [void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
    [void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
    [void][Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Foundation, ContentType = WindowsRuntime]

    $ocrEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if (-not $ocrEngine) {
        Write-OcrFallback
    }

    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and
        $_.GetParameters().Count -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]

    if (-not $asTaskGeneric) {
        Write-OcrFallback
    }

    if ($Width -gt 0 -and $Height -gt 0 -and $X -ne [int]::MinValue -and $Y -ne [int]::MinValue) {
        $bounds = New-Object System.Drawing.Rectangle($X, $Y, $Width, $Height)
    } else {
        $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    }
    if ($bounds.Width -le 0 -or $bounds.Height -le 0) {
        Write-OcrFallback
    }

    $bitmap = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $memStream = New-Object System.IO.MemoryStream
    try {
        $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
        $bitmap.Save($memStream, [System.Drawing.Imaging.ImageFormat]::Bmp)
        $memStream.Position = 0

        $ras = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memStream)
        $decoderTask = $asTaskGeneric.MakeGenericMethod([Windows.Graphics.Imaging.BitmapDecoder]).Invoke(
            $null,
            @([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras))
        )
        $decoderTask.Wait(-1) | Out-Null
        $decoder = $decoderTask.Result

        $softBmpTask = $asTaskGeneric.MakeGenericMethod([Windows.Graphics.Imaging.SoftwareBitmap]).Invoke(
            $null,
            @($decoder.GetSoftwareBitmapAsync())
        )
        $softBmpTask.Wait(-1) | Out-Null
        $softwareBitmap = $softBmpTask.Result

        $ocrTask = $asTaskGeneric.MakeGenericMethod([Windows.Media.Ocr.OcrResult]).Invoke(
            $null,
            @($ocrEngine.RecognizeAsync($softwareBitmap))
        )
        $ocrTask.Wait(-1) | Out-Null
        $ocrResult = $ocrTask.Result

        $lines = @()
        if ($ocrResult -and $ocrResult.Lines) {
            $lines = @($ocrResult.Lines | ForEach-Object { $_.Text } | Where-Object { $_ })
        }
        $text = if ($ocrResult -and $ocrResult.Text) { [string]$ocrResult.Text } else { ($lines -join "`n") }

        @{
            ocrAvailable = $true
            text = $text
            lines = @($lines)
        } | ConvertTo-Json -Depth 3 -Compress
    } finally {
        if ($memStream) { $memStream.Dispose() }
        if ($graphics) { $graphics.Dispose() }
        if ($bitmap) { $bitmap.Dispose() }
    }
} catch {
    Write-OcrFallback
}
