# This script modifies android/app/build.gradle to only show New Features and Improvements
# in the release notes, merging Changes and Bug Fixes into Improvements

$file = "C:\Projects\Mess Manager\android\app\build.gradle"
$content = Get-Content $file

# 1. Replace the order line
for ($i = 0; $i -lt $content.Length; $i++) {
    if ($content[$i] -match 'def order = .*New Features.*Improvements.*Changes.*Bug Fixes.*') {
        $content[$i] = "def order = ['## New Features', '## Improvements']"
        break
    }
}

# 2. Replace section = '## Changes' with section = '## Improvements'
for ($i = 0; $i -lt $content.Length; $i++) {
    if ($content[$i] -match "section = '## Changes'") {
        $content[$i] = "section = '## Improvements'"
    }
}

# 3. Replace else section = '## Bug Fixes' with else section = '## Improvements'
for ($i = 0; $i -lt $content.Length; $i++) {
    if ($content[$i] -match "else section = '## Bug Fixes'") {
        $content[$i] = "else section = '## Improvements'"
    }
}

# 4. Update prepareReleaseNotes - change missing sections to only New Features and Improvements
for ($i = 0; $i -lt $content.Length; $i++) {
    if ($content[$i] -match "def missing = .*New Features.*Improvements.*Changes.*Bug Fixes.*") {
        $content[$i] = "def missing = ['## New Features', '## Improvements']"
    }
}

# 5. Update the items suggestion text  
for ($i = 0; $i -lt $content.Length; $i++) {
    if ($content[$i] -match "No items yet - add them under") {
        $content[$i] = "No items yet - add them under ## New Features / ## Improvements."
    }
}

# 6. Update the four sections message
for ($i = 0; $i -lt $content.Length; $i++) {
    if ($content[$i] -match "Requires fresh New Features/Improvements/Changes/Bug Fixes notes for this release") {
        $content[$i] = "Requires fresh New Features/Improvements notes for this release"
    }
}

# 7. Update prepareReleaseNotes description
for ($i = 0; $i -lt $content.Length; $i++) {
    if ($content[$i] -match "def missing = .*New Features.*Improvements.*Changes.*Bug Fixes.*") {
        $content[$i] = "def missing = ['## New Features', '## Improvements']"
    }
}

# Write back
[System.IO.File]::WriteAllLines($file, $content)
Write-Host "File updated successfully"