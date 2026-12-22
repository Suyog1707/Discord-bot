# UI Guidelines

Simple, calm and responsive. Two themes, dark (default) and light, that must
both look right on every page.

- Colours are tokens in `apps/web/src/app/globals.css`, one set per theme.
  Components never use one-off colours.
- The background and the accent (`song`) take a muted tint from the cover of
  the song that is playing (`src/lib/song-tone.ts`).
- The theme choice is stored in the browser (`src/lib/theme.ts`) and applied
  before the first paint, so it never flashes.
- Scrollbars are hidden everywhere; scrolling still works.
- Touch targets are at least 44px on phones. Motion only shows state, and
  stops for people who ask for reduced motion.
