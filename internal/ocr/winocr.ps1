# Text recognition with Windows.Media.Ocr, the engine Windows 10 and 11 ship,
# run by `powershell.exe -NoProfile -NonInteractive -Command -` with this
# script on stdin and the image path in $env:TABSHOT_OCR_FILE.
#
# Windows PowerShell 5.1 is required: it can load WinRT types by name, which
# PowerShell 7 (pwsh) cannot. powershell.exe is part of every Windows 10/11.
#
# Output, one line per recognised line of text: x, y, w, h in image pixels,
# then the text, tab-separated. A first line "#langs <tags>" names the
# languages the engine reads with (those installed with their OCR component).
# With no argument (-Check) it prints only that line.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]

# PowerShell cannot await a WinRT IAsyncOperation; turn it into a Task through
# the generic AsTask extension and wait on that.
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function Await($op, [Type]$type) {
  $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  $null = $t.Wait(-1)
  $t.Result
}

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) {
  $avail = ([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag }) -join ','
  if ($avail) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages[0])
  }
}
if ($null -eq $engine) {
  [Console]::Error.WriteLine('no OCR language installed in Windows (Settings > Time & language > Language, or Add-WindowsCapability -Online -Name Language.OCR~~~en-US~0.0.1.0)')
  exit 3
}
$langs = ([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag }) -join ','
"#langs $langs"
if (-not $env:TABSHOT_OCR_FILE) { exit 0 }

$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync((Resolve-Path $env:TABSHOT_OCR_FILE).Path)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
try {
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $max = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
  if ($bitmap.PixelWidth -gt $max -or $bitmap.PixelHeight -gt $max) {
    [Console]::Error.WriteLine("image over $max px on a side, the most Windows OCR reads")
    exit 4
  }
  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
} finally {
  $stream.Dispose()
}

foreach ($line in $result.Lines) {
  # A line's box is the union of its words'. Windows, like tesseract, keeps a
  # field and the button beside it on one line, so a gap wider than twice the
  # word height starts a new one.
  $cur = $null
  $parts = @()
  foreach ($w in $line.Words) {
    $r = $w.BoundingRect
    if ($cur -and ($r.X - ($cur.X1)) -gt 2 * $r.Height) { $parts += ,$cur; $cur = $null }
    if (-not $cur) {
      $cur = @{ X0 = $r.X; Y0 = $r.Y; X1 = $r.X + $r.Width; Y1 = $r.Y + $r.Height; T = @() }
    }
    $cur.X0 = [Math]::Min($cur.X0, $r.X); $cur.Y0 = [Math]::Min($cur.Y0, $r.Y)
    $cur.X1 = [Math]::Max($cur.X1, $r.X + $r.Width); $cur.Y1 = [Math]::Max($cur.Y1, $r.Y + $r.Height)
    $cur.T += $w.Text
  }
  if ($cur) { $parts += ,$cur }
  foreach ($p in $parts) {
    $text = ($p.T -join ' ') -replace "[\t\r\n]+", ' '
    "{0}`t{1}`t{2}`t{3}`t{4}" -f [int]$p.X0, [int]$p.Y0, [int]($p.X1 - $p.X0), [int]($p.Y1 - $p.Y0), $text
  }
}
