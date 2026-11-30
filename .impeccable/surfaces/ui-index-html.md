---
version: 1
slug: "ui-index-html"
primary_target: "ui/index.html"
related_targets: []
---

# App shell surface brief

Scope: the whole desktop app shell (Home, Discover, Library and shelves, Detail with streams, built-in player, Now Playing dock, Downloads, Watch Together, Settings). Visitor mode: Operate.

Audience / task: one person on a Fedora desktop in a dark evening room, picking something to watch from their own addons, playing it (usually in mpv), and sharing a room with a friend.

## Direction contract

THESIS: The Dark Room. The interface is the room around the screen: true black, flat, with posters as the only light. It refuses the category default of purple-accented cards, glass and glow.

OWN-WORLD: Ground #000, surface #111, raised #2a2a2a, 1px shell rules #1a1a1a, text white with muted #b4b4b4 and faint #949494. One data hue (teal) only on progress, cached, live and done. Inter 400/500/600. Pills for every control; the primary is a white pill with black text. Shelves are initials on pale hue tints. The six-blade iris is the mark. Recognisable with content removed by the white pill, the teal progress lines and the iris.

STORY: The user sees tonight's pick, resumes what they were watching, opens a title, sees every stream cleaned into quality, codec and size, presses one to play in mpv, and controls it from the dock while a friend follows in a room.

FIRST VIEWPORT: 224px sidebar (iris wordmark, five destinations with muted labels, shelves with tinted initials), 64px top bar with search and live status chips, then a 340px featured card with artwork and a white Play pill, then Continue watching with 3px teal progress lines.

FORM: replacement world after the user rejected the earlier rental-shelf direction; the taste-skill app style true-black-flat (seed 1977211266). Signature element: the Now Playing dock, Aperture as the remote for mpv. Motion grammar: press 0.97 in 160ms, hover on art 220ms (fine pointers only), popovers 150ms from their trigger, dock slides 24px in 260ms on the drawer curve, no page-load choreography, nothing animates on a keyboard action.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
