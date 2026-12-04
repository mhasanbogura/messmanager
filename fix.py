#!/usr/bin/env python3
import sys

filepath = r"C:\Projects\Mess Manager\android\app\build.gradle"

with open(filepath, 'r') as f:
    content = f.read()

# 1. Replace the order line - only New Features and Improvements
old_order = "def order = ['## New Features', '## Improvements', '## Changes', '## Bug Fixes']"
new_order = "def order = ['## New Features', '## Improvements']"
content = content.replace(old_order, new_order)

# 2. Change the section assignment that maps to Changes -> Improvements
# The else-if chain that maps .gradle, .md, .json, .xml, .yml, .yaml to Changes
old_change_section = """            else if (n.endsWith('.gradle') || n.endsWith('.md') || n.endsWith('.json') 
                    .endsWith('.xml') || n.endsWith('.yml') || n.endsWith('.yaml')) section = '## Changes'"""
new_change_section = """            else if (n.endsWith('.gradle') || n.endsWith('.md') || n.endsWith('.json') 
                    .endsWith('.xml') || n.endsWith('.yml') || n.endsWith('.yaml')) section = '## Improvements'"""
content = content.replace(old_change_section, new_change_section)

# Also change the final else from Bug Fixes to Improvements
old_bugfix = "            else section = '## Bug Fixes'"
new_bugfix = "            else section = '## Improvements'"
content = content.replace(old_bugfix, new_bugfix)

# 3. Update prepareReleaseNotes - change missing sections array
old_missing = "def missing = ['## New Features', '## Improvements', '## Changes', '## Bug Fixes']"
new_missing = "def missing = ['## New Features', '## Improvements']"
content = content.replace(old_missing, new_missing)

# 5. Update the items suggestion text  
old_items_suggestion = "No items yet - add them under ## New Features / ## Improvements / ## Changes / ## Bug Fixes."
new_items_suggestion = "No items yet - add them under ## New Features / ## Improvements."
content = content.replace(old_items_suggestion, new_items_suggestion)

# 6. Update the full error message lines 
old_full_msg = "## New Features / ## Improvements / ## Changes / ## Bug Fixes."
new_full_msg = "## New Features / ## Improvements."
content = content.replace(old_full_msg, new_full_msg)

# 7. Update the four sections message  
old_four_sections = "Requires fresh New Features/Improvements/Changes/Bug Fixes notes for this release"
new_four_sections = "Requires fresh New Features/Improvements notes for this release"
content = content.replace(old_four_sections, new_four_sections)

with open(filepath, 'w') as f:
    f.write(content)

print("Done! Changes applied.")