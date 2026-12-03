# Measuring a scene against its photos

`bun run measure <name>` compares the render with each reference photo using marks made on the photo once and reused every round. It reports, per photo:

- **camera**: how well the fitted camera explains the points marked `fit`.
- **point**: where a model feature lands against the same feature in the photo, in percent of the frame height, plus the distance that represents at that depth ("1.7% (12 cm at 3.50 m), model is 1.7% right").
- **curve**: how far a region's edge (a skyline, a horizon, a shoreline, a rug's near edge) sits from the line traced on the photo.
- **overlap**: how well a region outlined in the photo matches the same region in the render (intersection over union).
- **light**: a region's brightness relative to the whole frame, photo against render, in stops. Exposure differences between photo and render cancel out.
- **color**: a region's hue and saturation at equal lightness (CIELAB a*b* distance).

It works for any subject, because everything is measured in the frame: peaks and ridgelines for a mountain, eyes and shoulders for a person, corners for a room. Distances in meters are reported when they mean something, but tolerances are in frame percent unless the scene sets `tolerance.cm`.

The numbers don't replace reviewers. They settle what can be settled (position, size, edge shape, colour, relative light), so reviewers can spend their judgment on what can't (materials, atmosphere, likeness).

## Files

`scenes/<name>/measure/` holds one JSON file per photo, named after the view that matches it (`hero.json` for the scene's default view), plus `scene.json` for what they share.

`scene.json`:

```json
{
  "format": "shot",
  "fov": 102,
  "lens": { "k1": 0 },
  "hold": ["k1"],
  "tolerance": { "cm": 6 },
  "regions": {
    "sky": { "objects": ["sky"] },
    "floor": { "objects": ["floor"] },
    "couch": { "objects": ["couch"] }
  }
}
```

- `regions` maps a region to named objects in the scene; every mesh under a named object belongs to it. `"background": true` makes a region of the empty background. Meshes in no region still hide what is behind them. Name meshes in the scene (`mesh.name = 'floor'`) when a region needs them.
- `fov`, `lens` and `hold` are defaults for every photo (see "Camera fit").
- `moves` sets the axes each group may move along when solving (see "Solving for moves"), keyed by group with `*` as the default: `{"*": "xz", "fridge": "xyz"}` keeps furniture on the floor.
- `tolerance` overrides `TOLERANCE` in `scripts/measure.ts`.
- `format: "shot"` prints fitted views as `shot(position, target, fov)` for scenes whose `params.ts` has that helper.

`<view>.json`:

```json
{
  "photo": "refs/IMG_3511.jpg",
  "points": [
    { "id": "window-top-left", "photo": [0.331, 0.436], "world": [0.58, 2.15, -0.61], "fit": true },
    { "id": "couch-near-top-left", "photo": [0.427, 0.624], "object": "couch", "at": [0.024, 0.579, 0.937] },
    { "id": "summit", "photo": [0.513, 0.377], "object": "peak", "top": true, "near": [0, -20000, 300] }
  ],
  "curves": [
    { "id": "skyline", "region": "sky", "edge": "bottom", "photo": [[0, 0.575], [0.5, 0.381], [1, 0.625]] }
  ],
  "regions": [
    { "region": "sky", "photo": [[0, 0], [1, 0], [1, 0.62], [0, 0.57]] },
    { "id": "rug", "region": "rug", "use": "sample", "photo": [[0.3, 0.66], [0.4, 0.66], [0.4, 0.7], [0.3, 0.7]] }
  ]
}
```

Photo coordinates are `[u, v]` from the photo's top-left corner, 0 to 1 (u across, v down). A point's model position is one of:

- `world`: fixed world coordinates. Use for things the model must match and that come from measurements, like room corners and window frames.
- `object` + `at`: a fraction of the named object's world bounding box (`[0, 1, 1]` is min x, top, max z). It follows the object when it moves or changes size.
- `object` + `local`: a point in the object's own frame.
- `object` + `top`: the object's highest vertex, optionally within `near: [x, z, radius]`. Use for summits.

`world` coordinates are copies of the scene's numbers and don't follow edits: when you move a fixture that a `world` point marks, update the point too. Prefer `object` anchors for anything that might move.

A point may name a `group`: the points that move together when solving (a wall and its corners, one light fixture). Object points are grouped by their object. A world point marked `fit` with no group is fixed reference.

A curve compares a traced line with a region's `top`, `bottom`, `left` or `right` edge in the render. Trace only the stretch where the edge is clear in the photo.

A region note with `use: "outline"` (the default) is the full outline of that region in the photo; it gets an overlap check plus light and colour. `use: "sample"` is a patch inside it, for light and colour only; draw it where the same surface shows in the render too.

## Marking a photo

1. `bun run measure <name> --grid <view> --photo refs/<file>` writes the photo with a coordinate grid to `shots/measure/grid-<view>.png`. Add `--crop u0,v0,u1,v1` to zoom in; the grid gets finer. Read marks from zoomed crops, not the full frame: full-frame readings were off by 1 to 3%.
2. `--render` grids the render from the same camera instead. Compare the two to find the same features.
3. `bun run measure <name> --probe <view> --at "u,v;u,v"` casts rays into the render at those frame positions and prints the world point and, for each named object it is inside, its `at` and `local` coordinates. Use it to anchor `object` points: probe the corner in the render, then mark the same corner in the photo.
4. After marking, run `bun run measure <name> --view <view>` and open `shots/measure/<view>.png`. The left panel is the photo with your marks in green and the model's points in red, joined by a line. The right panel is the render with your marks undistorted onto it. A long red line means either the model is off or the mark is on the wrong feature; check which before believing it.

Choose features that are sharp in both images: corners, junctions, small fixtures. Avoid points on an edge whose position along the edge is ambiguous (a point somewhere on a rug's edge); trace a curve instead. Bounding-box corners of soft things (pillows, drapes) and things with cords (lamps, TVs, whose cords reach the floor) don't correspond to anything visible; probe a visible corner and use its `at` values instead of 0 and 1.

## Camera fit

`bun run measure <name> --view <view> --fit` fits the camera to the points marked `fit` and saves it, with the lens, in `<view>.json`. Measuring then uses that camera, so the scene's own view can stay as it is. It also prints the view in the scene's format; paste it into `params.ts` to make the scene's screenshots match the photo.

- Mark `fit` only on things the model is trusted to have right: structure the user approved, fixed architecture, landmarks a scene was built around. Everything else is a check. If a scene has nothing trustworthy (a single landscape photo whose camera was chosen by eye), mark nothing `fit`; the scene's view is then the camera.
- Spread fit points across the frame and in depth. Points all at one distance can't tell field of view from distance, and points along one band can't fix pitch.
- The fit prints each point's residual. A point several times worse than the rest is a wrong mark or a real model error: check it in the overlay, then fix the mark or take `fit` off it so it is reported as a check.
- `k1` is radial lens distortion and `roll` is the photo's tilt; both apply to the photo, not the render. Phone cameras correct most distortion in the phone, and a free `k1` with fewer than about ten well-spread points runs to its limit (0.5) instead of measuring anything. Hold it (`"hold": ["k1"]` with `"lens": {"k1": 0}`) unless the points cover the frame's corners.
- Photos from one lens share a field of view, and a free `fov` absorbs model errors instead of measuring the lens: on one apartment, fits of photos from the same lens ranged from 92 to 117 degrees. Read the 35 mm equivalent focal length `f` from the EXIF (`magick identify -format "%[EXIF:FocalLengthIn35mmFilm]" <photo>`) and set `"fov"` in `scene.json` to the field of view across the frame's height: `2 * atan(h / (2 * f))` in degrees, where `h` is the frame height in 35 mm terms, 34.6 mm for a portrait 4:3 photo and 25.9 mm for a landscape one. Every fit then holds it. When the photos come from more than one lens (a phone's ultra-wide and main camera), set `"fov"` in each `<view>.json` taken with the other lens; it overrides the scene's value for that photo.
- `hold` can also fix `position`, `yaw`, `pitch`, `fov` or `roll`. For a telephoto landscape, fixing position and fitting angles and field of view is often the only stable choice.

## Solving for moves

Every run also prints, per group, the translation that best puts its points on their marks through the cameras as fitted ("moves that best fit the marks"). With one view per photo region that is often enough. When the cameras themselves depend on structure that may be wrong (a room whose window wall was misplaced, so every camera that sees it was fitted to the wrong wall), add `--solve`: it refits every camera to all its grouped marks and re-solves the moves, alternating until both settle, with the ungrouped `fit` points as the fixed frame of reference. It prints each camera's new position and fit, and each group's move in world axes with how far its points were from their marks before and after; `shots/measure/solve.json` keeps the result.

Read a move as evidence, not an instruction:

- Trust a move that several views agree on and that cuts the error by half or more. A group seen in one view is constrained only across that view's line of sight; the solver leaves it unmoved along the line of sight (minimum-norm), and says so with "barely constrained along".
- A large vertical move for something that stands on the floor means the cameras are wrong, not the object. Find what the cameras were fitted to.
- Moves can collide. Apply each as far as the scene's own checks (`bun run layout`, the overlap warnings) allow and record what the photos still ask for.
- If the photos put structure somewhere the user said it isn't, show the user the numbers and let them decide.

## Scoring

`bun run shot <name> --review` runs the measurements when the scene has a `measure/` folder, saves them with the round, and adds a `measure` gate: at least `MEASURE_PASS` (85%) of checks within tolerance. `bun run score` records the measured summary in `scores.json` beside the reviewers' scores.

Measurements are compared round to round on the same marks. Changing marks changes the baseline, so do it in a round of its own, as with any tooling change.
