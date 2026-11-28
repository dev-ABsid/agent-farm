# Agent Farm — Pocket Lanterns

Original floating cartoon characters for a cozy nighttime agent dashboard.

## Files

- character-sheets.html: both sheets, rendered as inline SVG.
- character-sheet-workers.png: export using the workers button.
- character-sheet-bosses.png: export using the bosses button.

The HTML has no external dependencies, network requests, fonts, or raster assets.
PNG exports are 2880 × 2060 with an opaque nighttime background.
Move downloaded files beside the HTML if your browser saves them elsewhere.

## Design

Workers are small living lanterns: rounded bodies, side fins, a curled wick,
and a warm face. Their oval shadows make them feel suspended above a floor.

Bosses share a cream command collar and diamond clasp. They have larger
bodies, cape fins, and distinct crests:
- Beacon: upright lantern body and a three-point signal crown.
- Orbit: wide capsule body and an inclined satellite ring.
- Prism: angular body and a faceted crystal crest.

Boss identity and account are independent. The main boss rows demonstrate
one account per boss; the 64 px strip shows all three bosses in green.
Any boss can be drawn using any account palette.

## Account colors

- Claude: orange, #F7A367
- Codex: green, #85D5A3
- Cursor: blue, #83BDFA

The body keeps its account color in every status. None of the designs use
provider logos, existing mascots, or game characters.

## Status language

- Working: focused eyes and a small terminal slate.
- Thinking: eyes looking upward and a dotted thought bubble.
- Needs approval: wide eyes, a raised fin, and an exclamation speech bubble.
- Failing: pinched eyes, worried mouth, a spark, and a repair bandage.
- Done: happy eyes, a check badge, and celebratory stars.
- Sleeping: closed eyes, a small blanket, and floating Z marks.

Face and silhouette cues keep the statuses readable without depending on
status colors. Approval means a human decision is needed; thinking means
the agent is still processing.

## Scale and integration

Each character uses an approximately 100 × 116 unit drawing area.
Use roughly 64–80 px for the whole character, allowing a little extra room
above and beside it for status props. Both sheets include 64 px samples.

Use character(account, status, boss, bossKind) to generate a character.
Account objects are in accounts. Status keys are working, thinking,
approval, failing, done, and sleeping. Boss kinds are 0, 1, and 2.

Wrap the returned markup in an SVG with viewBox="-8 -12 120 124".
For several inline copies, no unique IDs or external SVG references are needed.

Suggested motion: a slow 3 px vertical bob. Sleeping can bob more slowly;
approval should remain calm. Preserve a reduced-motion option.
Motion is a recommendation; the sheets themselves are static.

## Rendering

Open character-sheets.html in a modern browser and use the PNG buttons.
If VS Code's embedded browser blocks downloads, open the same local page
in a regular browser. The inline SVG sheets also support browser printing.

These exports were not rendered or visually verified in the authoring session.
