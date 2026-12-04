# Read the file
$file = "C:\Projects\Mess Manager\android\app\build.gradle"
$content = Get-Content $file

# 1. Change the order array - only New Features and Improvements
# Find the line with "def order" and replace it
for ($i = 0; $i -lt $content.Length; $i++) {
    $line = $content[$i]
    if ($line -match 'def order = .\[.## New Features. , .## Improvements. , .## Changes. , .## Bug Fixes. \].*') {
        $content[$i] = "def order = ['## New Features', '## Improvements']"
        Write-Host "Changed order line at $i"
        break
    }
}

# 2. Change section assignment: .gradle, .md, .json, .xml, .yml, .yaml should map to Improvements
# Instead of replacing each line, let's find and replace the specific else-if chain
# We need to change: n.endsWith('.gradle') || n.endsWith('.md') || ... section = '## Changes'
# to: section = '## Improvements'

# 3. Change the final else from Bug Fixes to Improvements
for ($i = 0; $i -lt $content.Length; $i++) {
    $line = $content[$i]
    if ($line -match "else section = '## Bug Fixes'") {
        $content[$i] = "else section = '## Improvements'"
        Write-Host "Changed else section at $i"
    }
}

# 4. Update prepareReleaseNotes - change missing sections
for ($i = 0; $i -lt $content.Length; $i++) {
    $line = $content[$i]
    if ($line -match "def missing = .\[.## New Features. , .## Improvements. , .## Changes. , .## Bug Fixes. \].*") {
        $content[$i] = "def missing = ['## New Features', '## Improvements']"
        Write-Host "Changed missing sections at $i"
    }
}

# 5. Update the items suggestion text  
for ($i = 0; $i -lt $content.Length; $i++) {
    $line = $content[$i]
    if ($line -match "No items yet - add them under ## New Features / ## Improvements / ## Changes / ## Bug Fixes") {
        $content[$i] = "No items yet - add them under ## New Features / ## Improvements."
        Write-Host "Changed items suggestion at $i"
    }
}

# 6. Update the four sections message in description
for ($i = 0; $i -lt $content.Length; $i++) {
    $line = $content[$i]
    if ($line -match "Requires fresh New Features/Improvements/Changes/Bug Fixes notes for this release") {
        $content[$i] = "Requires fresh New Features/Improvements notes for this release"
        Write-Host "Changed four sections message at $i"
    }
}

# 7. Update prepareReleaseNotes description
for ($i = 0; $i -lt $content.Length; $i++) {
    $line = $content[$i]
    if ($line -match "def missing = .\[.## New Features. , .## Improvements. , .## Changes. , .## Bug Fixes. \].*") {
        $content[$i] = "def missing = ['## New Features', '## Improvements']"
        Write-Host "Changed prepareReleaseNotes description at $i"
    }
}

# Write back
[System.IO.File]::WriteAllLines($file, $content)
Write-Host "File updated successfully"