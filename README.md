# USD Ground Align

Put motion-tracked USD characters on the ground before they go into a DCC.

把由视频做动作追踪得到的 USD 角色"放到地面上"，再送进 Blender / Maya / Houdini / Unreal。

Video-to-motion trackers (SAM 3D Body, WHAM, GVHMR and friends) usually export the character in
**camera space**: the motion looks right through the shot camera, but the floor is tilted and
floating somewhere in space. This page finds the floor, rotates and moves the whole scene
(camera included) so the floor is the ground plane at height 0, and writes the result as a small
non-destructive USD layer.

Everything runs in your browser. Files are never uploaded.

## Use it

1. Open the page and drop a binary `.usd` / `.usdc` / `.usdz` that contains a `UsdSkel` skeleton
   with animation (a skinned mesh and a camera are used when present).
2. The floor is fitted automatically. Check the side view and the chart at the bottom: it shows
   the lowest point of the body above the floor for every frame.
3. Adjust if needed (tilt, floor height, origin, heading) and download:
   - **`.usda`** – a tiny layer that sits on top of your original file. Keep both in the same folder
     and open the `.usda` in your DCC.
   - **`.usdz`** – one self-contained file (the layer plus the originals).

### Several people in one shot

Drop all the files of the same shot together. They are merged into one stage under a common
`World` prim, on one shared floor, with only one copy of the camera.

Monocular trackers estimate every person's distance on their own, so two people rarely agree on
where the floor is. Three ways to deal with it:

| Option | What it does |
| --- | --- |
| **Scale about camera** (default) | Scales a person towards / away from the camera until their floor matches. The picture through the shot camera does not change; the person's size changes by a few percent. |
| **Move up / down** | Keeps size and tracked distance, moves the person straight onto the floor. |
| **Off** | Keeps everything exactly as tracked. Only the reference person is guaranteed to touch the floor. |

## How the floor is found

Taking the median height of the feet is the obvious idea, and it breaks in three ways: the
camera is tilted, so the floor is a tilted *plane* and not a height; feet are in the air half of
the time; and in floor work, rolls or handstands the feet are not what touches the floor.

So the fit works on the whole body instead:

1. The skinned mesh is sampled for every frame (joints are used if there is no mesh).
2. For a candidate floor tilt, take the **lowest point of the body in each frame**. On the real
   floor these points line up at one height whenever the body is in contact – whichever body part
   is touching. Frames in the air sit above it.
3. Search the tilt that makes the most frames agree. A frame counts more when its touching point
   is **not moving** (a planted foot or hand) and when **several body parts touch at once** (both
   soles flat), which is what pins down the tilt when the character barely travels.
4. Physical limits keep the search honest: the camera has to be above the floor, and roll is
   limited to a few degrees by default (tripods are level). Without them a plane passing through
   the camera can look like a perfect fit, because depth errors slide points along camera rays.

The transform is rigid: one rotation, one move. It is stored as an extra `xformOp` on the root
prims, so the camera stays locked to the character.

### What it does not do

The camera is fixed and the floor is fixed, so the answer is **one** transform for the whole
clip. The tool never edits the motion frame by frame.

If the tracked motion itself is not consistent with a fixed floor (monocular trackers can lose
depth in unusual poses: a planted hand sliding along the camera ray during a handstand, for
example), the chart shows it as a curve diving below 0 and the tool tells you which share of the
frames is affected. That is a tracking problem to fix at the source or in your DCC; hiding it with
a per-frame offset would mean moving the floor under the character.

## Limits

- Binary crate files only (`.usd`, `.usdc`, `.usdz`). Text `.usda` input is not read yet.
- One layer per file: references, payloads and variants inside the input are not composed.
- The character must be a `UsdSkel` skeleton with a `SkelAnimation`.
- The whole file is read into memory while it is loaded (~1× file size per file).
- Tested mostly on Z-up, metre-scale files exported from Blender.

## Run locally

No build step. Serve the folder with any static server and open it:

```
python -m http.server 8000
```

`?files=a.usd,b.usd` loads files by URL, which is handy for demos.

## How it is built

- `js/usdc.js` – a small reader for the USD crate format (LZ4, integer coding, paths, specs,
  time samples). Values are decoded lazily, so a 100 MB file opens in milliseconds.
- `js/scene.js` – transforms, skeleton animation, skinning, cameras.
- `js/fit.js` – the floor fit.
- `js/export.js` – the `.usda` layer and the `.usdz` packer.
- `js/main.js` – UI and the three.js viewer.

## License

MIT
