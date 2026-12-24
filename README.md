# Histokaart

The Netherlands on historical maps, for every year from 1815 through 2026. It is a web app for the phone that you can add to the home screen.

## How it works

```text
phone:  canvas map + timeline  ->  maps kept on the phone
                                        |  what it does not have yet, with a read-only key
private bucket, Amsterdam:     one pack per 8 x 8 tiles, all years
```

The app is a folder of static files. There is no server. The page reads the bucket itself and signs its own requests.

| File                                           | Job                                                                        |
| ---------------------------------------------- | -------------------------------------------------------------------------- |
| `src/main.ts`                                  | Holds the year and the view, saves them and connects the parts             |
| `src/input.ts`                                 | All fingers, on the map and on the timeline, and the glide after a release |
| `src/map.ts`                                   | Draws the map and the grid, and says which tiles are needed now and later  |
| `src/timeline.ts`                              | The year tape                                                              |
| `src/tiles.ts`                                 | Decides what to fetch and keeps it in memory                               |
| `src/archive.ts`                               | Packs, images and sheets, from the phone or from the bucket                |
| `src/pack.ts`, `src/bucket.ts`, `src/store.ts` | The format of a pack, signed requests, and what stays on the phone         |
| `src/catalog.ts`                               | The tile grid, the map series and the sheets                               |
| `src/update.ts`, `src/sw/sw.ts`                | The offline copy of the app and the update notice                          |

A pack starts with tables that say which image each of its 64 tiles shows in every year. After that the app reads ranges of bytes, each with several images that lie close together. Nothing changes under its name, so the phone fetches it once.

The screen shows one map at a time: one year at one level. The next one waits until it covers the screen, and then they fade. What is missing shows the grid, never another map.

The app loads in stages. First the screen, and where it is moving to. Then two tiles around it and three levels to zoom out, ready to draw, or as much of that as fits in memory on a wide screen. When those are there too and the map is at rest, it preloads to the phone: four tiles around, the next level in, one level out, and twelve nearby years.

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

The tests run against a stand-in for the bucket with coloured tiles. No map images belong in this repository.

## Install it

`deploy/hostplan <hostplan folder>` builds the app and puts it at `/kaart/` on the private hostplan site. The maps are in a private Scaleway Object Storage bucket in Amsterdam. Any S3 service works, because the app only asks for ranges of objects.

The deploy needs a key that can only read, stored once as the systemd credential `histokaart-scaleway-read`: JSON with `endpoint`, `region`, `bucket`, `keyID` and `applicationKey`. It tries to finish an upload that does not exist and to delete an object that does not exist, and stops unless the bucket refuses both. The bucket needs a CORS rule that lets the site read it with the header `range`.

The key is part of the page it serves. Anyone who can open the site can read the bucket, so install it only where that is fine. The key never belongs in this repository. A build without it works, but loads no maps.

Bron: Kadaster.
