# PowerShell Core addons
Import-Module scoop-completion
Import-Module gsudoModule

Set-PSReadLineOption -PredictionSource History
Set-PSReadLineOption -EditMode Windows

Set-PSReadLineKeyHandler -Key UpArrow -Function HistorySearchBackward
Set-PSReadLineKeyHandler -Key DownArrow -Function HistorySearchForward

# Set-Alias -name cd -value z
Set-Alias -name cm -value chezmoi
Set-Alias -name lg -value lazygit
Set-Alias -name ls -value eza
Set-Alias -name pn -value pnpm

Function cma { chezmoi add $args }
Function cmg { lazygit -p ~/.local/share/chezmoi }
Function cmz { z ~/.local/share/chezmoi }


# oh-my-posh config
# oh-my-posh init pwsh --config "C:\Users\Hyeon\OneDrive\configs\emodipt-qyurila-mod.omp.yaml" | Invoke-Expression
# Other theme candidates
# - craver
# - emodipt-extend
# - lambdageneration
# - sim-web
Invoke-Expression (&starship init powershell)

atuin init powershell | Out-String | Invoke-Expression
zoxide init powershell | Out-String | Invoke-Expression

### Functions ###

# kanata shortcut
function k { Set-Location "C:\Users\Hyeon\OneDrive\kanata" && sudo $args ".\kanata.exe" }

# yazi config
function y {
	$tmp = [System.IO.Path]::GetTempFileName()
	yazi $args --cwd-file="$tmp"
	$cwd = Get-Content -Path $tmp -Encoding UTF8
	if (-not [String]::IsNullOrEmpty($cwd) -and $cwd -ne $PWD.Path) {
		Set-Location -LiteralPath ([System.IO.Path]::GetFullPath($cwd))
	}
	Remove-Item -Path $tmp
}

# Symlink creation shortcut (with Admin rights)
function sym {
	[CmdletBinding()]
	param (
		[Parameter(Mandatory=$true, Position=0)]
		[string]$From,
		[Parameter(Mandatory=$true, Position=1)]
		[string]$To
	)
	try {
		if (!(Test-Path -Path $From)) {
			Write-Error "Error: The source path '$From' does not exist."
			return
		}
		if (Test-Path -Path $To) {
			Write-Error "Error: The destination path '$To' already exists. Please remove it manually or choose a different destination."
			return
		}
		New-Item -ItemType SymbolicLink -Path $To -Target $From -Force
		Write-Host "Symbolic link created: '$To' -> '$From'"
	}
	catch {
		Write-Error "An error occurred creating symbolic link: $($_.Exception.Message)"
	}
}

# yt-dlp format 141 shortcut
function ytm {
	param(
		[Parameter(Mandatory=$true, Position=0)]
		[string]$link
	)
	# Strip tracking/playlist parameters: YTM keeps only 'v' (so 'list' can't
	# turn this into a playlist download), SoundCloud needs no query at all.
	$modifiedLink = $link
	if ($link -match '^https://music\.youtube\.com/watch\?(?:.*&)?v=([\w-]+)') {
		$modifiedLink = "https://music.youtube.com/watch?v=$($Matches[1])"
	} elseif ($link -match '^https://soundcloud\.com/') {
		$modifiedLink = $link -replace '[?#].*$'
	}
	if ($modifiedLink -ne $link) {
		Write-Host "Removed unnecessary parameters from URL: $modifiedLink" -ForegroundColor Yellow
		$link = $modifiedLink
	}

	if ($link -match 'https://music.youtube.com/watch') {
		# NOTE: yt-dlp can't fetch the actual original metadata
		# https://github.com/yt-dlp/yt-dlp/issues/429#issuecomment-3042332186
		# Format 141 needs Premium cookies + the web_music client; the GVS PO token
		# comes from the bgutil-ytdlp-pot-provider plugin (scoop\persist\yt-dlp).
		yt-dlp -f 141 -o "%(track)s [%(id)s].%(ext)s" `
			--embed-thumbnail `
			--ppa 'ThumbnailsConvertor+FFmpeg_o:-c:v mjpeg -qmin 1 -qscale:v 1 -vf crop="min(iw\,ih)":"min(iw\,ih)"' `
			--embed-metadata `
			--parse-metadata ":(?P<meta_comment>)(?P<meta_description>)(?P<meta_synopsis>)" `
			--parse-metadata "release_year:(?P<meta_date>\d{4})" `
			--extractor-args "youtube:player-client=default,web_music" `
			--cookies C:\Users\Hyeon\OneDrive\configs\cookies-youtube-com_260420.txt `
			$link
	} elseif ($link -match 'https://soundcloud.com/') {
		yt-dlp -f hls_aac_160k -o "%(track)s [%(id)s].%(ext)s" `
			--embed-thumbnail `
			--embed-metadata `
			--parse-metadata "release_year:(?P<meta_date>\d{4})" `
			$link
	}
}

# lossyWAV + FLAC shortcut
function lossyflac {
	[CmdletBinding()]
	param(
		[Parameter(Mandatory=$true, Position=0, ValueFromPipeline=$true, ValueFromPipelineByPropertyName=$true)]
		[Alias('FullName')]
		[ValidateNotNullOrEmpty()]
		[string[]]$Path,
		[switch]$Force
	)
	begin {
		foreach ($cmd in 'lossywav', 'flac') {
			if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
				throw "Required command '$cmd' was not found in PATH."
			}
		}
	}
	process {
		foreach ($p in $Path) {
			if (Test-Path -LiteralPath $p -PathType Container) {
				Write-Error "Path is a directory, not a file: '$p'"
				continue
			}

			$files = if (Test-Path -LiteralPath $p -PathType Leaf) {
				@(Get-Item -LiteralPath $p -Force)
			} elseif (Test-Path -Path $p -PathType Leaf) {
				@(Get-Item -Path $p -Force | Where-Object { -not $_.PSIsContainer })
			} elseif (Test-Path -Path $p -PathType Container) {
				Write-Error "Path matches only directories, not files: '$p'"
				continue
			} else {
				Write-Error "File not found: '$p'"
				continue
			}

			foreach ($file in $files) {
				$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) "lossyflac-$([guid]::NewGuid().ToString('N'))"
				[System.IO.Directory]::CreateDirectory($tmpDir) | Out-Null
				try {
					& lossywav $file.FullName --quality E --outdir $tmpDir
					if ($LASTEXITCODE -ne 0) {
						Write-Error "lossywav failed for '$($file.FullName)' (exit code $LASTEXITCODE)."
						continue
					}

					$found = Get-ChildItem -LiteralPath $tmpDir -File -Force | Select-Object -First 1
					if (-not $found) {
						Write-Error "lossywav did not produce an output file for '$($file.FullName)'."
						continue
					}

					$outPath = Join-Path $file.DirectoryName "$($file.BaseName).lossy.flac"
					$flacArgs = @('-b', '512', '-s', '-5')
					if ($Force) { $flacArgs += '-f' }
					$flacArgs += @('-o', $outPath, $found.FullName)

					& flac @flacArgs
					if ($LASTEXITCODE -ne 0) {
						Write-Error "flac failed for '$($file.FullName)' (exit code $LASTEXITCODE)."
						continue
					}
					Write-Host "Created: $outPath"
				}
				finally {
					if (Test-Path -LiteralPath $tmpDir) {
						Remove-Item -LiteralPath $tmpDir -Recurse -Force
					}
				}
			}
		}
	}
}


# Import the Chocolatey Profile that contains the necessary code to enable
# tab-completions to function for `choco`.
# Be aware that if you are missing these lines from your profile, tab completion
# for `choco` will not function.
# See https://ch0.co/tab-completion for details.
$ChocolateyProfile = "$env:ChocolateyInstall\helpers\chocolateyProfile.psm1"
if (Test-Path($ChocolateyProfile)) {
	Import-Module "$ChocolateyProfile"
}
