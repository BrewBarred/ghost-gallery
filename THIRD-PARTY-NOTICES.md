# Third-party notices

## Shipped to the browser

### elheif 0.1.0 — `web/vendor/elheif/elheif-wasm.js`
HEIC/HEIF encoder and decoder compiled to WebAssembly. https://github.com/hpp2334/elheif — MIT licence (`web/vendor/elheif/LICENSE`):

> MIT License — Copyright (c) 2024 hpp2334. Permission is hereby granted, free of charge, to any person obtaining a copy of this
> software and associated documentation files (the "Software"), to deal in the Software without restriction, including without
> limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
> permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and
> this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS",
> WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.

elheif is built from:

| Library | Licence | Source |
|---|---|---|
| libheif | LGPL-3.0 | https://github.com/strukturag/libheif |
| libde265 (HEVC decoder) | LGPL-3.0 | https://github.com/strukturag/libde265 |
| kvazaar (HEVC encoder) | BSD-3-Clause | https://github.com/ultravideo/kvazaar |

The LGPL libraries are used unmodified. To use a different build (for example a newer libheif), rebuild elheif from its source with
its `build:wasm` script and replace `web/vendor/elheif/elheif-wasm.js`; the app loads it from that path only.
HEVC is covered by patents; this matters only if the app is ever distributed commercially.

## Server (API)

| Package | Licence |
|---|---|
| mysql2 and its dependencies (installed by `npm ci` into `api/node_modules`, not committed) | MIT |
| `api/hub_auth.js` — copied from BrewBarred/ghost-hub `docs/templates/hub-sso/node/hub_auth.js` | same owner |
