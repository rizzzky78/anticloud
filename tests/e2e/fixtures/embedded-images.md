# Field notes

Images below are embedded in the file itself, so they render without any
network access.

![Blue swatch](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABQAAAAKCAIAAAA7N+mxAAAAF0lEQVR4nGNQTX5NNmIY1TwaYMkEggAAzjIh6MAZSYUAAAAASUVORK5CYII=)

Reference-style embed:

![Green swatch][green]

| Image | Kind |
| ----- | ---- |
| Blue  | PNG  |
| Green | SVG  |

These must NOT load:

![Relative diagram](./diagram.png)

![Script image](javascript:alert(1))

<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABQAAAAKCAIAAAA7N+mxAAAAF0lEQVR4nGNQTX5NNmIY1TwaYMkEggAAzjIh6MAZSYUAAAAASUVORK5CYII=" alt="Raw HTML swatch" onerror="alert(1)">

[green]: data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzMCIgaGVpZ2h0PSIxNSI+PHJlY3Qgd2lkdGg9IjEwMCUiIGhlaWdodD0iMTAwJSIgZmlsbD0iIzE2YTM0YSIvPjwvc3ZnPg==
