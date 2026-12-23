# Histokaart

The Netherlands on historical maps, for every year from 1815 through 2026. It is a web app for the phone that you can add to the home screen.

## How it works

```text
phone:  canvas map + timeline  ->  service worker cache
                                        |  what it does not have yet
private host:                  lookups and images over HTTP
                                        |  read-only key
private B2 bucket:             one pack per 8 x 8 tiles, all years
```

| File                            | Job                                                                        |
| ------------------------------- | -------------------------------------------------------------------------- |
| `src/main.ts`                   | Holds the year and the view, saves them and connects the parts             |
| `src/input.ts`                  | All fingers, on the map and on the timeline, and the glide after a release |
| `src/map.ts`                    | Draws the map and the grid, and decides when a new year is ready to show   |
| `src/tiles.ts`                  | Fetches lookups and images and keeps them in memory                        |
| `src/timeline.ts`               | The year tape                                                              |
| `src/catalog.ts`                | The tile grid, the map series and the sheets                               |
| `src/update.ts`, `src/sw/sw.ts` | The offline copy of the app and the map images, and the update notice      |
| `host/`                         | The private host. It never writes to B2 and keeps no images                |

The host answers two kinds of map requests. `k/{level}/{row}/{column}` says which images a block of 8 by 8 tiles has in all years. `i/{level}/{row}/{column}/{number}` is one of those images. An image never changes under its address, so the phone fetches it once.

Nothing in the app runs on a third-party package. The icons in `public/` are drawn from `icon.svg`.

## Work on it

You need Node 24 or later.

```sh
npm ci
npm run lint
npm run build
npm run test:unit
npm run test:webkit   # uses the build, needs `npx playwright install --with-deps webkit`
```

The tests make their own coloured tiles. No map images belong in this repository.

## Install it on the private host

The host needs a B2 key that can only read this bucket, stored once as the systemd credential `histokaart-read`. `deploy/install` builds the app, copies it to `/srv/histokaart` and restarts the service in `deploy/histokaart.service`. Caddy passes the public path on:

```
handle_path /histokaart/kaart/* {
  encode gzip
  reverse_proxy 127.0.0.1:8320
}
```

Bron: Kadaster.
