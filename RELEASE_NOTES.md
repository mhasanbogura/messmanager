## New

- **Auto Update toggle** in Settings, right under Language (Android app only — the web build hides the row): on → the app scans for updates on launch and shows the forced update popup; off → no background scan and no popup (the Update App row still checks when tapped). It is ON by default on a fresh install.
- Electricity card on the dashboard with live DESCO/NESCO balance, low-balance highlighting and a details sheet (daily/monthly usage, recharge history).
- Bazar note page with a draft shopping list, plus Bazar Mode that works offline and only posts to the Bazar list when finished.
- Join requests, notice board and duty schedule on the dashboard.

## Changes

- The layout now widens with the screen like a tablet app: the content column grows to 1080 px at ≥900 px and 1360 px at ≥1400 px; phones keep the previous layout.
- Brand header text is title case — “Mess Manager” / “Split the Mess Bill Fairly” — with larger heading and subtitle fonts.
- Dashboard header avatar is a rounded square sized like the app icon, and the Settings avatar is the same rounded-square style.
- Permission rows use right-aligned switches with per-row separators and dimmed locked rows.
- The selected bottom-nav tab uses the primary colour.
- Meal summary table header and Total row are bold; Meal and Special can be shown as separate or combined columns.
- Electricity balances use the same green/red colouring as the Meal and Utility balances.

## Fixes

- Live sync: a change made by any member now reaches every member in the background without changing pages.
- The Add Meal “Special” tab keeps its state instead of resetting.
- Update App no longer opens the web page inside the Android build, and the forced update dialog can only be closed by updating.
- Assorted layout, spacing and translation (English/Bengali) fixes across Settings, Meal, Expense, Money and the dashboard.
- Settings → Auto Update now uses a proper auto-update icon instead of a mismatched system-update glyph, and no longer appears in the browser build where it had no effect.
