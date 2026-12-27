# UI Guidelines

Simple, calm and responsive. Two themes, dark (default) and light, that must
both look right on every page.

## Colour

- Colours are tokens in `apps/web/src/app/globals.css`, one set per theme.
  Components never use one-off colours.
- The accent (`brand`) is one fixed sea green. It means playing, selected or
  "on", and it is the focus ring. It also marks progress and success. Don't use
  it for decoration.
- `accent` is the neutral hover surface, not the sea green.
- Only the page background follows the cover of the song that is playing
  (`src/lib/song-tone.ts`).
- Text keeps at least 4.5:1 contrast in both themes; `globals.test.ts` checks it.
- The theme choice is stored in the browser (`src/lib/theme.ts`) and applied
  before the first paint, so it never flashes.

## Layout

| Width          | Navigation        | `cover-grid` columns  |
| -------------- | ----------------- | --------------------- |
| 360 to 639 px  | Bottom tab bar    | 2                     |
| 640 to 1023 px | Icon-only sidebar | 3                     |
| 1024 to 1439   | Full sidebar      | 4                     |
| 1440 px and up | Full sidebar      | 5, and 6 from 1600 px |

- The dashboard layout caps content at 1200 px. Pages don't set their own cap.
- `--bars` is the space the tab bar, the player and the phone's safe area take
  at the bottom. Anything fixed to the bottom sits above it.
- Scrollbars are hidden everywhere; scrolling still works.

## Shared components

Use these from `src/components/ui` instead of building a new one:

- **Forms:** `Field`, `Input`, `Textarea`, `Select`, `NumberField`, `Slider`,
  `FileUpload`, `SearchInput`.
- **Switches:** `AutoSaveSwitch` saves at once and flips back if saving fails;
  `SwitchField` belongs in a form with a Save button.
- **Actions:** `Button`, `MoreMenu`, `ConfirmDialog` before anything
  destructive, `toast` after an action.
- **Lists:** `TrackRow` for every song list, `TabNav` and `TabLink`,
  `EmptyState`, `TrackListSkeleton`.
- **Dates:** `LocalDate`, for example "23 Dec 2026" in the reader's time zone.

Two live outside `ui`:

- `Cover` (`components/cover.tsx`): loads a 300 px picture. Pass `size="small"`
  (64 px) when it is shown at about 64 px or less, as in rows. Pass the song's
  `uri` too, so a YouTube song without artwork shows its thumbnail.
- `AppLink` (`components/navigation/app-link.tsx`): links inside the app. The
  linked page loads in the background only on hover or focus.

## Accessibility

- Touch targets are at least 44 px. Denser sizes are only for a mouse on a wide
  screen (`md:pointer-fine:`, or `lg:pointer-fine:` in the sidebar).
- Text in inputs is 16 px on phones, or iPhones zoom in.
- Icon-only buttons and links have an accessible name.
- Every page has one `h1`. The layout already provides `main` and the
  "Skip to content" link.
- Motion only shows state, and stops for people who ask for reduced motion.
