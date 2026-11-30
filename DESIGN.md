---
name: Aperture
description: A native Linux client for Stremio addons, built as a dark room where the posters are the only light.
colors:
  ground: "#000000"
  surface: "#111111"
  raised: "#2a2a2a"
  border: "#1a1a1a"
  control: "#444444"
  text: "#ffffff"
  muted: "#b4b4b4"
  faint: "#949494"
  data-teal: "oklch(0.8 0.13 183)"
  negative: "#ff6b70"
  warning: "#e5a93b"
typography:
  title:
    fontFamily: "Inter, Cantarell, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "-0.01em"
  section:
    fontFamily: "Inter, Cantarell, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 600
  detail:
    fontFamily: "Inter, Cantarell, system-ui, sans-serif"
    fontSize: "1.75rem"
    fontWeight: 600
    lineHeight: 1.1
    letterSpacing: "-0.02em"
  body:
    fontFamily: "Inter, Cantarell, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.45
  small:
    fontFamily: "Inter, Cantarell, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 500
rounded:
  art: "12px"
  input: "12px"
  card: "20px"
  pill: "999px"
spacing:
  gap: "14px"
  pad: "22px"
  control-height: "36px"
components:
  button-primary:
    backgroundColor: "{colors.text}"
    textColor: "{colors.ground}"
    rounded: "{rounded.pill}"
    height: "36px"
    padding: "0 16px"
  button-outline:
    backgroundColor: "transparent"
    textColor: "{colors.text}"
    rounded: "{rounded.pill}"
    height: "36px"
    padding: "0 16px"
  panel:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.card}"
    padding: "22px"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.input}"
    height: "40px"
  floating:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.text}"
    rounded: "{rounded.card}"
---

# Design System: Aperture

## Overview

**Creative North Star: "The Dark Room"**

Aperture is used in the evening, on a desktop, to pick something and watch it. The interface is the room around the screen: true black, nothing glowing, the artwork the only thing with colour. It is a tool people live in for hours, so it is quiet, dense where information helps, and consistent from screen to screen.

The system is *true-black flat* (taste-skill app style, kind: community/media): sidebar, top bar and page share one ground and are divided by 1px rules; elevation is a lightness step (`ground` → `surface` → `raised`) and never a shadow on something at rest; the primary control is made primary by **inversion** (a white pill with black text); and colour is confined to data.

**Key characteristics**
- One ground, three lightness steps, no borders or shadows on cards.
- White pill for the primary action; every other action is an outlined pill.
- Teal marks data only: playback progress, "cached", a live room, a finished download. It never touches a button, tab or navigation item.
- Shelves and people get an identity tint (a pale hue on their initial). Identity, not state.
- The aperture mark (a six-blade iris) is the only brand ornament.

## Colors

- **Ground `#000`**: page, sidebar, top bar. The poster art sits straight on it.
- **Surface `#111`**: panels, rows on hover, inputs, the stream list.
- **Raised `#2a2a2a`**: anything that floats or is nested in a surface: popovers, toasts, the Now Playing dock, segmented selections.
- **Control `#444`**: outlines of pills and the unchecked track of a switch.
- **Text `#fff` / Muted `#b4b4b4` / Faint `#949494`**: all three pass 4.5:1 on ground, surface and raised (tested for every theme in `ui/test/themes.test.ts`).
- **Data teal `oklch(0.8 0.13 183)`**: the one hue. The user can change its hue in Settings; its lightness is fixed per theme so contrast holds.
- **Negative / Warning**: only for errors and "needs mpv"-type cautions.

**The Data Colour Rule.** If a thing is not a measurement or a live state, it is not teal.

**The Identity Tint Rule.** Shelf and person marks use a pale tint of one of six hues at 20% over `surface`, with the hue as the letter. They never appear on buttons or bars.

Six themes ship (True black, Graphite, Daylight, Projector, Fedora, Moss) plus Match system and Custom. Light themes invert ground and text but keep the same structure.

## Typography

One family: **Inter**, variable, 400/500/600, loaded locally. Nothing above weight 600. Sentence case everywhere; no tracked capitals. Tabular figures on anything that updates (times, sizes, speeds).

Scale: title 20, section 16, body 14, small 12; the title of a film on its own page is 28. Poster rows use body size with `faint` year lines at 12. Prose measure caps at 68ch.

## Layout

A 224px sidebar (wordmark, five destinations, shelves with their tints, Settings), a 64px top bar (back, search, and at the right end what is happening now: room, downloads, Simkl), and a canvas padded 29px. One gap value (14px) between cards. Rows scroll horizontally with a heading and "See all"; grids use `auto-fill` on the poster width, which Settings can set to 128, 154 or 188px.

The first screen answers "what do I watch tonight?": a featured title with real artwork, then Continue watching, then pinned shelves, then catalogs.

Below 760px the sidebar folds into a bottom bar of icons; the dock and lists simplify. The desktop window has a 980px minimum, so this is a safety net, not a target.

## Elevation & Depth

At rest: none. Surfaces differ by lightness. Only floating layers carry a shadow: the shelve popover, menus, toasts and the Now Playing dock (`0 12px 32px -8px rgb(0 0 0 / .6)`), and they sit on `raised`. Selection rings are outlines, not shadows.

## Shapes

Posters and artwork 12px, panels and the dock 20px, inputs 12px, every button and chip a full pill. Settings can switch the whole app to sharp or rounder corners.

## Components

- **Poster card**: art, then title (500) and year (faint). Hover scales the image 1.035 inside its frame (fine pointers only); press scales the card to 0.97. Two round actions appear on hover or focus: library and shelve.
- **Continue card**: 16:9 art, a 3px teal progress line on its bottom edge, a white play disc on hover.
- **Featured card**: 340px, artwork with a neutral scrim for legibility, title, one line of meta, three lines of description, white Play and an outlined More info.
- **Stream row**: quality badge (2160p inverts to white), cleaned filename, tags (Cached outlined teal, HEVC, Atmos…), size and provider, and per-row actions. The engine that will play it (mpv or built-in) is stated.
- **Now Playing dock**: floating `raised` bar with poster, title, transport, scrubber (teal fill), track menus and stop. It slides up 24px over 260ms with the drawer curve.
- **Shelve popover**: origin-aware (scales from its trigger), 150ms.
- **Settings group**: label rows inside one `surface` panel, rules between rows.

Motion follows the animate skill: frequent things barely move (hover 220ms on an image, press 160ms), occasional things get ease-out (popover, toast, dock), nothing animates on a keyboard action, nothing enters on page load, and `prefers-reduced-motion` keeps fades and drops travel.

## Do's and Don'ts

**Do**
- Let posters carry colour. Keep chrome neutral.
- Use the white pill once per view for the main action.
- State what is happening: which engine, which addon, how many unsent changes.
- Print zeros as zeros and failures with a way to recover.

**Don't**
- Put teal, or any hue, on a button, tab or nav item.
- Add shadows, glows or borders to cards at rest.
- Use gradients except a neutral scrim under text on artwork.
- Put an icon in a coloured square, or a sparkline on a figure.
- Invent data: no vanity counts, no placeholder titles.
