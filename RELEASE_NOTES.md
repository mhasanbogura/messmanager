## New Features

- Rename in the app: the Edit button on the mess card opens the app's own sheet with the current name filled in and selected, so you change the name instead of typing it again from an empty box. Save writes the new name and both cards show it at once; Cancel leaves it untouched.
- Mess card restyle: the Dashboard and Mess Management cards now lead with the mess name, the Mess ID with a copy tap, and Edit / Share pills, with Manager and Month boxes underneath.
- Manager box opens the picker: tapping Manager on the Mess Management card now opens the same month-manager sheet as the Dashboard instead of jumping to the Peoples tab.
- Month scroll rail: the month picker shows a slim side rail and thumb whenever more months are below, so the rest of the list is obvious before scrolling.
- Short month label: every page that said "Current Month:" now says "Month:" (মাস: in Bengali) to match the compact cards.

## Improvements

- Each value fits its own box: the manager name and the month now shrink one by one until that value fits, with the same steps on both cards, so a long month is never cut to "September 20…" while a short one keeps its full size.
- Roomier rename sheet: the "Mess name" label is gone and the input sits at an even distance under the title and above Cancel / Save, so the sheet has no empty gaps or cramped lines.
- Manager follows the month: the Manager box shows the selected month's manager and updates with the Month box, with a guard so a slow load for an old month cannot overwrite a newer pick.
- Cleaner manager sheet: the Cancel button is gone, the title sits close to the name rows, and the current manager stays check-marked.
- Month menu fits the phone: it opens on the roomier side, stops above the bottom nav, scrolls inside, and no longer closes while scrolling its own list.
- Compact card header: the name and Edit / Share pills stay on one line on narrow phones, and the pills take the selected bottom-nav tint on very small screens.
- Reliable ID copy: copying the Mess ID still works when the clipboard API is unavailable.
- Cache-safe reload: the app and stylesheet cache version was bumped so a normal refresh picks up the new build.
