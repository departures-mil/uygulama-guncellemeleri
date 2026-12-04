# Update feeds

The central sync workflow writes one manifest per application to
`feeds/<app-id>/latest.json`. Packages and delta files are hosted as assets on
the matching central GitHub Release, tagged `<app-id>-v<version>`.

Versions, app IDs, signing identities, and platform channel names remain
independent. Clients only download the channel configured for their platform.
