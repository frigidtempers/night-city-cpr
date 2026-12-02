# Night City Atlas (Cyberpunk RED)

An interactive map of Night City inside Foundry VTT, made for Cyberpunk RED (DM Bank Night City Edition, or the original Cyberpunk RED Core system). It's a sister module to City Atlas: same pins, territories, routes and ruler, with its own ID, settings and socket, so the two never interfere and can be installed side by side.

- **Two eras:** 2045 (the RED era) and 2077. Everyone can flip between them with the era button; pins, territories and routes can belong to one era or both.
- **Districts:** the nine 2077 districts and the eighteen 2045 neighbourhoods, coloured by zone. Click a district for its card (2045 cards show zone and threat rating).
- **NCART:** the 2077 map has Kama's NCART lines and stations as a layer you can switch on and off (Layers panel), with the line legend.
- **2045 NCART & rail:** the 2045 map has the Night City 2045 sourcebook's NCART Red, Green, Blue and Orange lines and the Executive Monorail, drawn station to station, plus cargo rail stops. Click a station for its lines. Station names show when you zoom in; search finds them.
- **Starter pins:** the 2045 data includes the sourcebook's flash map locations (bars & clubs, brothels & casinos, housing, medical, markets): 198 pins, each with its category and the book page it's described on. The 2077 data includes Kama's 97 map markers (megabuildings, hotels, bars, shops, ripperdocs, landmarks and corp sites). The first time a GM opens the world, the module offers to add them, visible or hidden from players. Add them later with `game.modules.get("night-city-cpr").api.importStarterPins("2077")` (or `"2045"`); pins already on the map are skipped.
- **Security & Utility Codes (2045):** every one of the Night City 2045 sourcebook's 24 districts has its Security Code (number, responding faction, intensity) and Utility Code. Click a district to see them; GMs get **Roll security** (1d10 under the code = a response, plus a 1d6-minute time) and **Roll utilities** (power, water and CitiNet each roll 1d10; under the code = down) buttons that whisper the result to the GMs. Location pins that have their own codes in the book show them and get their own roll button. In the Layers panel, **Colour districts by** switches the district shading between Threat level, Security Code, Utility Code or nothing, with the code numbers labelled on the map.
- **24 districts (2045):** the 2045 outlines follow the book's 24 districts and the atlas's own dotted borders (Kabuki, Downtown, Charter Hill, Port of Night City, Reclamation Zone, Heywood Docks, North Heywood and Santo Domingo are separate districts).
- **Threat levels (2045):** a layer that colours every district by its Cyberpunk RED threat rating (Executive, Corporate/Moderate, Moderate/Combat, Combat, the Hot Zone), with a legend in the Layers panel. Click a district for its rating, a one-line summary and the corebook page (pp. 296–299). GMs can change a district's rating from its card when the story moves it up or down (gentrification, a gang war); choose "Book default" to undo. Everyone sees the change.
- **Gang territories:** importable gang turf for both eras. 2045: each gang's home turf is the districts holding its hangouts from the Night City 2045 sourcebook's faction entries (stronger fill; the note lists the hangouts and the gang's page), plus lighter "active" areas where a district chapter names the gang at least twice. 2077: district-level turf for the game's main gangs. They're ordinary territories, so you can reshape, recolour, hide or delete them. In the Layers panel, the Territories list shows only the gangs in the current era, with Show all / Hide all.
- **Game-accurate scale:** distances match the game's own coordinates.

## Install

The module and the map content are two separate folders.

1. **Module:** copy the `night-city-cpr` folder into your Foundry `Data/modules` folder.
2. **Map content (private):** copy the `night-city-data` folder into your Foundry `Data` folder, next to `modules` and `worlds`.
3. Enable **Night City Atlas (Cyberpunk RED)** in your world.
4. In **Configure Settings → Night City Atlas**, check that **Map data folder** says `night-city-data` (or pick the folder you used).
5. Open the map from the **city button** in the token controls on the left, or with a macro:

```js
game.modules.get("night-city-cpr").api.open();
```

The map works offline except for text labels on the map (district and territory names, ruler labels), which use a free font server (OpenFreeMap) and need an internet connection. MapLibre, the map engine, is bundled in `lib/`.

### Why the map content is separate

The `night-city-data` folder holds copyrighted material: Kama's 2077 map and R. Talsorian Games' Night City 2045 Atlas. Keep it to your own table. The module code itself has none of that, so it's safe to share.

## Moving around

- **Pan:** drag. **Zoom:** scroll wheel.
- **Era button** (top of the toolbar): switches between 2045 and 2077 for you only.
- **House button:** flies back to the city.
- **2077 map:** Atlasforge's Cyberpunk 2077 map data (used with permission): the game's terrain, water, roads and every building, drawn top-down in Atlasforge's red-and-blue style, with Atlasforge's district and subdistrict outlines and NCART traced from the game's metro track (stations named from the in-game metro data terminals), colour-coded into lines A–E; lines sharing a track run side by side, and Layers lists each line with its stops. Starter pins: shops, ripperdocs, fixers, bars, apartments and data terms; gigs and quests are left out. Pins, territories and routes saved on the old map are moved onto the new one automatically the first time the GM loads the world.
- **3D (2077 only):** the cube button in the toolbar tilts the 2077 map into 3D: every building at its game height, raised highways, the NCART track and a few landmarks, drawn from Atlasforge's data. Right-drag (or Ctrl-drag) turns and tilts the view; the compass resets north. Buildings rise as you tilt and lie flat when you look straight down. 2045 has no 3D buildings, but it turns and tilts the same way (right-drag, Ctrl-drag or the tilt button). Buildings use Atlasforge's look (the game map's red, slightly see-through, lit from two sides) with smooth, antialiased edges. Thin building outlines are off by default; switch them on in Layers → 3D building outlines. Needs WebGL 2 (any current browser).
- **2045 map:** the Night City 2045 atlas map itself, without its district names and location badges (only street names), at full resolution. Layers → Base map switches to the fully labelled atlas.
- **Cyberpunk RED Companion locations (2045):** with Level Up Software's permission, the 2045 pins include the Companion's locations: about 745 places, each in the Companion's groups (Transportation, Entertainment, Medical, Food, Residential & Lodging, Businesses, Services & Utilities, Religious, Athletics, Other) with its own icon for its kind (bar, ripperdoc, NCART station, church…), the district, its security, its Companion description, and the gangs that hang out there. Gang turf cards show the gang's leader, activities, look and write-up. Pins close together merge into numbered clusters when you're zoomed out; click one to zoom in. In Layers, each group shows how many pins it has and opens into its kinds, each with its own tick box. Worlds that already had the 2045 book pins get a one-time offer to update them in place (your own pins, moved pins, show/hide choices and edited notes are kept).
- **Straight 2045 map:** the 2045 atlas is shown square on screen rather than turned to line up with the 2077 map. The compass and Home button straighten it again after you turn the view.
- **Read in the book (2045):** upload your own Night City 2045 PDF to Foundry's Data folder and pick it in the module settings. Pins and districts then get a button that opens the book at their page in a Foundry window. GMs only, unless you allow players.
- **Pins on/off:** the Pins heading in Layers hides or shows every pin at once; Show all / Hide all reset the pin types.
- **2045 overview (core rulebook style):** zoomed out, 2045 looks like the core rulebook's NIGHT CITY 2045 map: each corebook district is one flat area in its zone colour (Executive Zone purple-blue, Rebuilding Urban Zones green-teal, Overpacked Suburbs orange, Combat Zones red, the Hot Zone black with Old City Center, Old Bank Block, Old Corp Center and Old Med Center), with bold outlines, beige main roads, blue water, a grey Reclaimed Perimeter and small, evenly sized names like the Night City Atlas. Pins and gang turf stay hidden on the overview. Click a district to open it and see the atlas, its Night City 2045 sub-districts, pins and turf underneath; zoom in and everything opens, like the 2077 game map. The Home button closes it again.
- **2045 pins and turf:** every numbered location on Night City 2045's district maps (about 535 pins, each with its district, page number and Security/Utility codes), placed by matching each district map to the atlas street by street. Gang turf is drawn around each gang's hangouts and the influence markers on the district maps. Existing worlds are offered a one-time swap; anything you made yourself is kept.
- **Layers button:** each player can switch eras and show or hide district outlines, district names, territory names, pin types, factions, crews and routes, just for themselves.
- **Search box:** finds pins, territories and districts in the current era.
- **Right-click anywhere** to see which district you're in.

## Ruler (everyone)

Click the **ruler**, then click points on the map. It shows the distance and travel times:

- **walk** and **run** use Cyberpunk RED's narrative movement (about 4 km/h and 11 km/h);
- **car** uses a city-traffic speed (default 40 km/h);
- **AV** uses a flight speed (default 320 km/h, about 200 MPH).

Change the car and AV speeds in the module settings. **Backspace** undoes a point and **Esc** closes the ruler.

**Street mode:** the ruler bar has **Drive / Walk / Straight** buttons. Drive and Walk route between your clicks along the streets and show the distance by street:

- **walk** and **run** use the street distance;
- **car** drives at the city speed on ordinary streets and at the **major-road speed** (default 70 km/h) on highways and big boulevards, so Drive prefers them;
- **AV** still flies straight from the first point to the last.

Routing runs offline from the street maps in the data folder: 2077 uses the game's own map-screen road mesh, 2045 is traced from the atlas (grey streets and yellow major roads). NCART is a train, so it is never used as a travel option.

**Overpasses (GM):** on the 2045 map, every crossing is a junction, because the atlas doesn't show which roads pass over others. Where a road should pass over another, right-click the crossing → **Mark an overpass here (no turning)**. Routes then carry straight on there and can't turn onto the road underneath. GMs see the marks as small ⨯ circles; right-click one → **Remove overpass mark**. Marks are saved per era with the world. (2077 doesn't need them: its roads come with heights.)

Routes start and end on through streets: a point near a parking loop or a short dead end snaps to the nearest proper street unless the loop is clearly closer.

## Pins, territories and routes (GM)

These work like City Atlas:

- **Pins:** right-click → **Add a pin here**. Give it a name, type, note, image and a link (drag a journal entry, page, actor, item or scene onto "Linked to"). Choose its **era** and who can see it.
- **Territories:** gang and corp turf. Click the polygon button (or right-click → **Start a territory here**) and click around the area; double-click or **Finish** to close it. Pick the gang or corp and, optionally, a crew or cell.
- **Routes:** click the route button and click along the way. By default the route follows the streets between your clicks (**Drive** or **Walk** in the bar; **Straight** draws straight lines). On a pin's card, the route button routes from that pin to the next pin you click. A street route's card shows its length by street and its travel times, which follow the speed settings.
- **Cards:** click any pin, territory or route for its card. GMs get edit, show/hide, delete and **show to players** (opens the map for everyone, in the GM's era, centred on it).
- **Gear button:** edit pin types, gangs & corps, and crews.

## Scene mode

Right-click a scene in the Scenes sidebar → **Show Night City Atlas in this scene** to draw the live map inside that scene (handy with map-surround frames). Or with a macro:

```js
game.modules.get("night-city-cpr").api.setSceneMode(canvas.scene, true);
```

## API

```js
const nc = game.modules.get("night-city-cpr").api;
nc.open({ pin: "<id>", era: "2045" });  // open, optionally focused and in an era
nc.setEra("2077");                       // switch this user's era
nc.showToPlayers();                      // GM: open the map for everyone
nc.reloadData();                         // reload the data folder after replacing files
nc.importStarterPins("2077", { hidden: true }); // GM: add Kama's markers as pins, hidden from players
nc.importStarterPack("2045", "gangs");        // GM: add the 2045 gang territories
nc.removeStarterPack("2045", "gangs");        // GM: remove them (e.g. before importing a newer version)
nc.findPin("Afterlife");
```

## Data folder format

`night-city-data/manifest.json` lists each era's base image (with its four corner coordinates), district outlines (GeoJSON with `name`, `color`, `labelPoint`, optional `zone` and `threat`). You can swap in better maps later by replacing those files; the module doesn't need to change.

An era can also list `"clean": { "tiles": "2077/tiles/{z}/{x}/{y}.webp", "tileSize": 512, "minzoom": 11, "maxzoom": 16 }` for a tiled base map (shown by default; `image` becomes the alternative), and `"streets": "2077/streets.json"`, a street graph for routing: `{ "format": "night-city-cpr-streets", "version": 1, "classes": ["street", "major", "side"], "nodes": [lng, lat, ...], "edges": [[a, b, metres, class, [lng, lat, ...points between a and b]], ...] }`. Without it, routes use straight lines.

## Credits

Built on City Atlas. 2077 base map, NCART and markers by Kama. 2045 atlas © R. Talsorian Games; 2045 locations, NCART stations and page references from the Night City 2045 sourcebook (R. Talsorian Games); 2045 districts traced from the Cyberpunk RED corebook map. Cyberpunk is a registered trademark of CD PROJEKT S.A. Cyberpunk RED is © R. Talsorian Games. Unofficial fan work, not approved or endorsed by either.
