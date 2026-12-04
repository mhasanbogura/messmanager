#!/usr/bin/env python3
import sys

try:
    with open(r'C:\Projects\Mess Manager\android\app\build.gradle', 'r') as f:
        content = f.read()
    
    changes = 0
    
    # 1. Replace order line
    old = "def order = ['## New Features', '## Improvements', '## Changes', '## Bug Fixes']"
    new = "def order = ['## New Features', '## Improvements']"
    if old in content:
        content = content.replace(old, new)
        changes += 1
        print("1. Order line replaced")
    else:
        print("1. Order line not found (may already be modified)")
    
    # 2. Change section = '## Changes' to '## Improvements'
    old = "section = '## Changes'"
    new = "section = '## Improvements'"
    if old in content:
        # Count occurrences and replace all
        count = content.count(old)
        content = content.replace(old, new)
        changes += count
        print(f"2. Changed {count} section = '## Changes' to '## Improvements'")
    else:
        print("2. section = '## Changes' not found")
    
    # 3. Change else section = '## Bug Fixes' to '## Improvements'
    old = "else section = '## Bug Fixes'"
    new = "else section = '## Improvements'"
    if old in content:
        count = content.count(old)
        content = content.replace(old, new)
        changes += count
        print(f"3. Changed {count} else section = '## Bug Fixes' to '## Improvements'")
    else:
        print("3. else section = '## Bug Fixes' not found")
    
    # 4. Update prepareReleaseNotes missing sections
    old = "def missing = ['## New Features', '## Improvements', '## Changes', '## Bug Fixes']"
    new = "def missing = ['## New Features', '## Improvements']"
    if old in content:
        content = content.replace(old, new)
        changes += 1
        print("4. prepareReleaseNotes missing sections updated")
    else:
        print("4. prepareReleaseNotes missing sections not found")
    
    # 5. Update items suggestion
    old = "No items yet - add them under ## New Features / ## Improvements / ## Changes / ## Bug Fixes."
    new = "No items yet - add them under ## New Features / ## Improvements."
    if old in content:
        content = content.replace(old, new)
        changes += 1
        print("5. Items suggestion updated")
    else:
        print("5. Items suggestion not found")
    
    # 6. Update full error message lines
    old = "## New Features / ## Improvements / ## Changes / ## Bug Fixes."
    new = "## New Features / ## Improvements."
    if old in content:
        content = content.replace(old, new)
        changes += 1
        print("6. Full error message lines updated")
    else:
        print("6. Full error message lines not found")
    
    # 7. Update four sections message
    old = "Requires fresh New Features/Improvements/Changes/Bug Fixes notes for this release"
    new = "Requires fresh New Features/Improvements notes for this release"
    if old in content:
        content = content.replace(old, new)
        changes += 1
        print("7. Four sections message updated")
    else:
        print("7. Four sections message not found")
    
    # Write back
    with open(r'C:\Projects\Mess Manager\android\app\build.gradle', 'w') as f:
        f.write(content)
    
    print(f"\nTotal changes: {changes}")
    print("Done!")
    
except Exception as e:
    print(f"Error: {e}")
    sys.exit(1)