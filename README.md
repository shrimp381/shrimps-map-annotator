# Shrimps Map Annotator

Foundry VTT v13 module for annotating a scene's map, made for the NY 2045 Cyberpunk RED campaign.

- **Numbered pins** in colour-coded categories (Landmarks, Bars, Clubs, plus your own). Each category numbers its pins from 1, and the numbers update by themselves when you delete, re-categorise or reorder a pin.
- **Automatic legend**: a collapsible window listing zones and pins by category. Click an entry to pan to it, drag entries to reorder.
- **Zones**: draw polygons for the Exclusion Zone, Dark Zone, Executive Wards, Industrial Areas and so on, with solid, hatched, cross-hatched or outline styles.
- **Hidden from players** per pin or zone, plus a GM "preview as player" toggle.
- **Swap the map image** and nothing moves: positions are stored as fractions of the map.
- **Export** a flattened PNG with the legend baked in, like a Photoshop-annotated map.
- **NY2045 starter set**: one click loads the 56 locations and 19 zones from the NY2045 (V4) map.

## Use
Open the scene controls and pick the map-pin icon (Map Annotations).

| Tool | What it does |
| --- | --- |
| Select | Drag pins and zone corners. Left-drag empty map or right-drag to pan, wheel to zoom. Right-click a pin or zone for its menu. Double-click to edit. |
| Place pin | Choose a category in the bar at the top of the screen, then click the map. |
| Draw zone | Choose a zone type, click the corners, then press Enter or click the first corner. Esc cancels. |
| Legend | Opens or closes the legend. |
| Show annotations | Hides the overlay on your screen only. |
| Preview as player | GM only. Shows the map and legend as players see them. |
| Configure | Pin categories (colour, shape), zone types (colour, style, opacity), display options, NY2045 starter set. |
| Change map image | Picks a new background and resizes the scene to it. Pins stay put. |
| Export | Download the annotated PNG, or save it to `Data/shrimps-maps/`. |
| Undo / Clear | Ctrl+Z works while the controls are open. |

Players can hover pins for names and click them to read their notes or open the linked journal entry.

Data lives in scene flags (`flags.shrimps-map-annotator.data`), so each scene has its own pins and zones. Categories and zone types are world-wide. API: `game.modules.get("shrimps-map-annotator").api` (`open()`, `exportImage()`, `importNY2045()`, `data()`, `config()`).
