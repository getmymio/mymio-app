"""Optional local text evidence on a bounded sample of settled video frames."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import time
from pathlib import Path

from .studio_video_media import LOCAL_INPUT
from .voice_import_source import ImportCancelled, ffmpeg_tool, run_process


# The program is constant. In particular, no file path, caption, prompt,
# OCR result or expression supplied by the user becomes PowerShell source.
# Only numbered screenshots in a new, local temporary directory are read.
_RECOGNIZE = r"""
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$engineType = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$storage = [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$readerType = [Windows.Storage.Streams.IRandomAccessStreamWithContentType,Windows.Storage.Streams,ContentType=WindowsRuntime]
$decoderType = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
$bitmapType = [Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
$resultType = [Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime]
$wait = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Length -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation' + [char]96 + '1'
} | Select-Object -First 1
function Read-SceneOperation($op, [Type]$result) {
    $task = $wait.MakeGenericMethod($result).Invoke($null, @($op))
    return $task.GetAwaiter().GetResult()
}
$preferred = $engineType::AvailableRecognizerLanguages | Where-Object {
    $_.LanguageTag.Split('-')[0] -eq $env:STUDIO_SCREEN_LANGUAGE
} | Select-Object -First 1
if ($preferred) { $engine = $engineType::TryCreateFromLanguage($preferred) }
else { $engine = $engineType::TryCreateFromUserProfileLanguages() }
if (-not $engine) { throw 'No local text recognizer' }
foreach ($frame in (Get-ChildItem -LiteralPath . -Filter '*.png' -File)) {
    if ($frame.BaseName -notmatch '^[0-9]+$') { continue }
    $file = Read-SceneOperation ($storage::GetFileFromPathAsync($frame.FullName)) $storage
    $stream = Read-SceneOperation ($file.OpenReadAsync()) $readerType
    $bitmap = $null
    try {
        $decoder = Read-SceneOperation ($decoderType::CreateAsync($stream)) $decoderType
        $bitmap = Read-SceneOperation ($decoder.GetSoftwareBitmapAsync()) $bitmapType
        $result = Read-SceneOperation ($engine.RecognizeAsync($bitmap)) $resultType
        $lines = foreach ($line in ($result.Lines | Select-Object -First 90)) {
            if (-not $line.Words.Count) { continue }
            $x1 = $bitmap.PixelWidth
            $y1 = $bitmap.PixelHeight
            $x2 = $y2 = 0.0
            foreach ($word in $line.Words) {
                $r = $word.BoundingRect
                $x1 = [math]::Min([double]$x1, [double]$r.X)
                $y1 = [math]::Min([double]$y1, [double]$r.Y)
                $x2 = [math]::Max($x2, $r.X+$r.Width)
                $y2 = [math]::Max($y2, $r.Y+$r.Height)
            }
            [pscustomobject]@{text=$line.Text; x=$x1/$bitmap.PixelWidth; y=$y1/$bitmap.PixelHeight
                w=($x2-$x1)/$bitmap.PixelWidth; h=($y2-$y1)/$bitmap.PixelHeight}
        }
        [pscustomobject]@{id=[int]$frame.BaseName; language=$engine.RecognizerLanguage.LanguageTag
            lines=@($lines)} | ConvertTo-Json -Depth 4 -Compress
    } finally {
        if ($bitmap) { $bitmap.Dispose() }
        $stream.Dispose()
    }
}
"""


def read_frames(folder: Path, language: str, stop):
    if sys.platform != 'win32':
        return None
    runner = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    output = run_process([runner, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', _RECOGNIZE],
                         cwd=folder, timeout=30, cancel=stop,
                         env={'STUDIO_SCREEN_LANGUAGE': language.split('-')[0]})
    return [json.loads(record) for record in output.strip().splitlines() if record]


def recognize(folder, rows, language, stop, report):
    if sys.platform != 'win32' or not rows:
        return None
    # One pass through the operating system recognizer. Bound both decoding
    # and memory even on a long recording with hundreds of changes.
    due = time.monotonic()+45
    with tempfile.TemporaryDirectory(dir=folder, prefix='read-') as tmp:
        work = Path(tmp)
        for index, row in enumerate(rows):
            if stop.is_set():
                raise ImportCancelled()
            if time.monotonic() > due:
                raise TimeoutError()
            report(83+6*index/len(rows), 'Reading labels in selected frames on this PC')
            run_process([
                ffmpeg_tool('ffmpeg'), '-nostdin', '-hide_banner', '-v', 'error', '-filter_threads', '1',
                '-threads', '2', '-ss', str(min(row['after'], row['end']-.1)),
                *LOCAL_INPUT, '-i', folder / 'source.media', '-map', '0:V:0', '-an',
                '-vf', "scale=w='min(iw,1920)':h='min(ih,1080)':force_original_aspect_ratio=decrease",
                '-frames:v', '1', '-threads', '1', '-c:v', 'png', '-update', '1', work / f"{row['id']}.png",
            ], timeout=12, cancel=stop)
        return read_frames(work, language, stop)
