# end2end design system

One theme, used on every screen. Desktop only: layouts target 1280 px and wider.

## Color

| Token | Value | Use |
| --- | --- | --- |
| `--bg` | `#F6F7F9` | Page background |
| `--surface` | `#FFFFFF` | Tables and panels |
| `--ink` | `#14171F` | Text |
| `--ink-muted` | `#5A6170` | Secondary text (5.9:1 on `--bg`) |
| `--accent` | `#2F5BEA` | Primary buttons, links, selected state. The only accent. |
| `--added` | `#1F7A4D` | Diff additions, passing status |
| `--removed` | `#B3261E` | Diff removals, failing status |
| `--notice-bg` / `--notice-ink` | `#FFF4D6` / `#5C4300` | Test-mode and warning notices |
| `--border` | `#DDE1E7` | 1 px rules |

Green and red carry meaning (diffs, status) and are never decoration. No gradients, no shadows beyond a 1 px border.

## Type

- Interface: IBM Plex Sans, 400 / 500 / 600.
- Code, file paths, ids, diffs, SKILL.md source: IBM Plex Mono.
- Scale: 13 (meta) / 14 (tables) / 15 (body) / 20 (section) / 28 (page title). Nothing smaller than 13. The public homepage headline alone is 40, with a 17 lead under it.

## Layout

- Every screen is one column centered in the window, maximum 1120 px.
- Page titles, intros, empty states, dialogs and notices are center-aligned.
- Tables, file trees, diffs and any paragraph longer than two lines are left-aligned inside the centered column: centered rows and code cannot be scanned.
- Corners 6 px. Spacing on a 4 px grid: 8, 12, 16, 24, 40, 64.
- No cards inside cards. A table is its own surface.

## Voice

Plain labels, sentence case, no marketing copy. Say what a thing is and what state it is in.
