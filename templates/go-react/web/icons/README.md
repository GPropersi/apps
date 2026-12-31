# Icon sources

Not served (outside `public/`). The PNGs in `../public/` are committed output; nothing here runs in the build and
nothing is in `package.json`.

| Source | Output(s) |
|---|---|
| `../public/favicon.svg` | `icon-192.png` (192), `icon-512.png` (512) |
| `apple-touch.svg` | `apple-touch-icon.png` (180) |
| `maskable.svg` | `icon-maskable-512.png` (512) |
| `badge.svg` | `badge-96.png` (96), `icon-monochrome-192.png` (192) |

Drawn as five frames: the favicon, the apple-touch icon (180), the any-purpose icons (192 and 512), the maskable icon
(512, content inside the safe zone) and the badge/monochrome icon (96 and 192, single colour on transparent).

## Regenerating

Tool: `@resvg/resvg-js` exactly `2.6.2` (npm), installed in a scratch directory outside the repo, never added here.
Each PNG is `new Resvg(svg, { fitTo: { mode: "width", value: <size> } }).render().asPng()`, written as RGBA.

```
mkdir -p /tmp/claude/icon-raster
npm install --prefix /tmp/claude/icon-raster --save-exact @resvg/resvg-js@2.6.2
.claude/scripts/capped.sh --mem 2G -- node /tmp/claude/icon-raster/raster.mjs x <repo>/templates/go-react/web
```

`raster.mjs` (kept next to the install, not in the repo):

```js
import { Resvg } from '@resvg/resvg-js'
import { readFileSync, writeFileSync } from 'node:fs'

const dir = process.argv[3]
const jobs = [
  ['favicon.svg', 'icon-192.png', 192],
  ['favicon.svg', 'icon-512.png', 512],
  ['apple-touch.svg', 'apple-touch-icon.png', 180],
  ['maskable.svg', 'icon-maskable-512.png', 512],
  ['badge.svg', 'badge-96.png', 96],
  ['badge.svg', 'icon-monochrome-192.png', 192],
]
for (const [svg, out, size] of jobs) {
  const path = svg === 'favicon.svg' ? `${dir}/public/favicon.svg` : `${dir}/icons/${svg}`
  const png = new Resvg(readFileSync(path), { fitTo: { mode: 'width', value: size } }).render().asPng()
  writeFileSync(`${dir}/public/${out}`, png)
}
```

Check afterwards: `od -A d -t u1 -j 16 -N 10 <png>` shows width, height, bit depth 8 and colour type 6 (RGBA).
