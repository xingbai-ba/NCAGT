$ErrorActionPreference = 'Stop'
$base = Split-Path -Parent $PSScriptRoot
$source = Join-Path $base 'public\ncagt.png'
$icon = Join-Path $base 'public\ncagt.ico'
$app = Join-Path $base 'NCAGT.exe'
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
Add-Type -AssemblyName System.Drawing
$image = [Drawing.Image]::FromFile($source)
$sizes = @(16,20,24,32,40,48,64,96,128,256)
$images = [Collections.Generic.List[byte[]]]::new()
try {
    foreach ($size in $sizes) {
        $bitmap = [Drawing.Bitmap]::new($size,$size,[Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $g = [Drawing.Graphics]::FromImage($bitmap)
        $stream = [IO.MemoryStream]::new()
        try {
            $g.CompositingMode = [Drawing.Drawing2D.CompositingMode]::SourceCopy
            $g.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $g.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
            $g.DrawImage($image,0,0,$size,$size)
            $bitmap.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
            $images.Add($stream.ToArray())
        } finally { $stream.Dispose(); $g.Dispose(); $bitmap.Dispose() }
    }
} finally { $image.Dispose() }
$writer = [IO.BinaryWriter]::new([IO.File]::Create($icon))
try {
    $writer.Write([uint16]0)
    $writer.Write([uint16]1)
    $writer.Write([uint16]$sizes.Count)
    $offset = 6 + 16*$sizes.Count
    for ($i=0; $i -lt $sizes.Count; $i++) {
        $side = [byte]($sizes[$i] % 256)
        $writer.Write($side)
        $writer.Write($side)
        $writer.Write([uint16]0)
        $writer.Write([uint16]1)
        $writer.Write([uint16]32)
        $writer.Write([uint32]$images[$i].Length)
        $writer.Write([uint32]$offset)
        $offset += $images[$i].Length
    }
    foreach ($bytes in $images) { $writer.Write($bytes) }
} finally { $writer.Dispose() }
& $compiler /nologo /target:winexe /codepage:65001 /optimize+ /reference:System.Windows.Forms.dll "/win32icon:$icon" "/out:$app" (Join-Path $PSScriptRoot 'NCAGT.cs')
if ($LASTEXITCODE -ne 0) {throw 'NCAGT launcher compilation failed.'}
Get-Item -LiteralPath $app,$icon | Select-Object FullName,Length
