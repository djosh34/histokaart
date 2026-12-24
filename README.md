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

A pack starts with tables that say which image each of its 64 tiles shows in every year. After that the app reads ranges of bytes, each with several images that lie close together. A pack keeps its name and its content, so the phone fetches it once. The exception is a repair of the archive, see [below](#run).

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

## Fill the archive

`tijdreis.py` fills the bucket with tiles. `archive.py` fetched the PDOK packages, which came over from the former US bucket. Both are Python without third-party packages, and the app does not use them. The images are private and never belong in this repository. Run the offline tests with `python3 -B -m unittest`.

### Tiles

`tijdreis.py` copies every [Topotijdreis](https://www.topotijdreis.nl/) tile for 1815 through 2026, levels 0 through 11, into a private Scaleway bucket in Amsterdam, `nl-ams`. Credit: Kadaster, Esri Nederland. The images stay private and unchanged.

Esri has 185 services for the 212 years. The copier asks for at most 1000 tiles per second and halves that when Esri throttles. After that it goes no faster than the last lower speed that worked, 600 and then 300. It exits for good when Esri refuses access. Nothing but lookup tables is written to this device. Several packs download and upload at the same time.

Three rules keep the number of requests down:

- Esri stores tiles in bundles of 128 by 128, and the `ETag` of a tile is that of its bundle. Services with the same `ETag` get one request. The copier keeps comparing a small sample of them.
- A tile is requested when the tile above it, or one of that tile's neighbours, holds a map. Up to level 9 a map in any year counts for all years. From there on, a map two levels up counts too. The others get code 1.
- Identical images in a pack are stored once. The two blank tiles are not stored at all.

Esri sometimes answers 404 for a tile it has. The copier asks twice before it records a tile as missing. The check below asks once more, later.

#### Storage

Every object has the storage class One Zone - Infrequent Access, `ONEZONE_IA`. It lies in one data centre. If that is lost, the maps have to come from the sources again. `bucket.py` names the class on every upload and stops when a listing shows another one. Scaleway stores an upload even if its checksum is wrong, so `bucket.py` compares the MD5 that Scaleway reports with its own. It sends a damaged object again. After five times the copier stops for good, and a person has to replace that object.

The copier stops at 460 GB in the bucket. That costs €4.97 for 31 days with VAT, at the price from 2027 on, €0.000012 per GB per hour without. The limit for all storage together is €6. The 116.5 GB in the former US bucket cost at most €1.01 of that.

`move.py` in commit `e106e5d` brought everything over from the US bucket, a Backblaze B2 bucket. It is done and no longer here. Each object was checked against its SHA-1 on arrival and by MD5 after the upload. Two objects of 1 byte are leftovers of a test, `tiles/v1/probe-that-cannot-succeed` and `tiles/v1/speedtest`.

#### Format

An object `tiles/v1/{z}/{row >> 3}-{col >> 3}` holds 8 by 8 tiles for all services. `z`, `row` and `col` are Esri's numbers. The grid is RD New, EPSG:28992, origin x -30515500, y 31112400. Level 0 is 3251.206502413005 metres per pixel and each next level halves that. Numbers are little endian.

| Bytes | Content                                                                        |
| ----- | ------------------------------------------------------------------------------ |
| 0     | `HKT1`                                                                         |
| 4     | u32, number of services `S`                                                    |
| 8     | u32, number of images `N`                                                      |
| 12    | u16 `code[tile][service]`, `tile = (row & 7) * 8 + (col & 7)`, 64 × `S` values |
| next  | u32 `offset`, `N + 1` values, from the start of the object                     |
| next  | the original JPEG and PNG files                                                |

Services are in year order. The years 1816 to 1819, 1823 to 1829, 1830 to 1835 and 1836 to 1849 share one each. Code 0 means that Esri has no tile, 1 that the tile was not requested, 2 a transparent tile and 3 a white one. Code 4 and up is image `code - 4`. A pack without images has no object.

`tiles/v1/sheets.json` is Kadaster's sheet index, most detailed series first. Take the first sheet whose `zoom`, `from` to `through` and `rings` contain the level, year and place. Its likely edition is the last of `editions` that is not after the year. Undated series have a `period` instead. `tiles/v1/sheets/{row >> 3}-{col >> 3}.json`, with the row and column of level 8, holds the sheets whose bounding box touches that square, in the same format and order. These files are stored with `gzip` as content encoding. A square without sheets has no file. `tiles/v1/complete.json` lists the finished levels. In those, a missing pack means that there is no map. `tiles/v1/manifest.json` counts the codes per level and service, and lists the sheets without an image at their middle.

#### Run

On the upload host, from a directory with `archive.py`, `bucket.py` and `tijdreis.py`:

```sh
sudo systemd-run --collect --unit=histokaart-tijdreis --uid="$(id -un)" -p WorkingDirectory="$PWD" \
  -p LoadCredentialEncrypted=histokaart-scaleway-upload:/etc/credstore.encrypted/histokaart-scaleway-upload \
  -p LimitCORE=0 -p NoNewPrivileges=yes \
  -p Restart=on-failure -p RestartSec=300 -p RestartPreventExitStatus=2 \
  /usr/bin/python3 -B -u tijdreis.py
```

The same command resumes after a stop or a reboot. The service restarts by itself only when Esri or Scaleway does not answer, or when Esri replaces a bundle during the copy. Other stops, such as a refusal by Esri or the storage limit, need a person. Finished packs are in `~/.local/share/histokaart/tijdreis/progress.db`. Keep that file. Reading it makes the copier wait, and after ten minutes stop, so read a copy instead. Add `--check` when the copy is complete. It compares the bucket with the tables, checks the storage class of every object, asks Esri again for every tile with code 0, compares sampled images with Esri, looks for maps among the tiles that were not requested, and stores the manifest. That takes about half an hour.

If Esri has maps that the archive lacks, the check fails and writes them to `missing.json` next to `progress.db`. Run `tijdreis.py --repair <that file>` in the same way. It asks Esri again, replaces only the packs concerned and prints the name of each. After a stop, run it again with the same file. Then run `--check` again.

Images keep their codes in a replaced pack, but every new image moves all of them by 4 bytes. A phone that kept the old table would cut the images wrong. So after the repair, not before, release the app with the replaced packs in `REPAIRED` in `src/store.ts`. Then phones fetch those packs again and keep everything else.

### PDOK packages

`archive.py` copies the [PDOK TOPRaster national ZIPs](https://service.pdok.nl/kadaster/brt-topraster/atom/index.xml) for 2023 through 2026. Credit: CC-BY Kadaster, publication year per package, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The GeoTIFFs are unchanged. These six scales do not establish native zoom coverage or local edition dates for the 1815–2026 timeline.

The PDOK copy is complete and is in Amsterdam too. `archive.py` wrote it to the US bucket, which gets no new maps. Do not run it with `--copy` again. The rest of this section describes how it worked. The uploader uses Python 3.9+ on Linux, the existing private B2 archive, and the original TOP250 ZIPs and feed in `~/.local/share/histokaart/topotijdreis/`. It expects a single writer. On the upload host, run this preflight from the checkout:

```sh
sudo systemd-run --wait --pipe --uid="$(id -un)" -d \
  -p LoadCredentialEncrypted=histokaart-upload:/etc/credstore.encrypted/histokaart-upload \
  -p LimitCORE=0 -p RuntimeMaxSec=12h -p NoNewPrivileges=yes \
  /usr/bin/python3 -I archive.py
```

Preflight checks the private bucket, its versions, the initial manifest and the feeds. It reads back any initial files it has not verified yet. With `--copy` it transferred or resumed. After an interrupted upload, the next run checks B2 before writing again. A partial PDOK download restarts that ZIP. A completed download stays on disk until all its parts pass SHA-256 read-back.

Keep `~/.local/share/histokaart/pdok-2023-2026/` private and preserve `progress.json`. Allow 6 GB for one ZIP plus space for the checkpoint. The uploader reserves each ZIP and B2 read before requesting it. It stops at 60 GB of ZIP requests, 100 GB of B2 reads or 100 GB stored under `sources/`, including previous versions. It refuses duplicate versions and unfinished large files. At $6.95/TB per 30 days and $0.01/GB downloaded, those B2 limits cost at most $1.72 for 31 days before taxes, without free allowances. This is a batch limit, not a provider billing cap.

In both buckets, `sources/manifests/nl-topraster-2023-2026-v1.json` lists the ZIPs. Concatenate each package's `parts` in order, prefixing each hash with `sources/sha256/`. Check the package `sha256` before opening the ZIP. Each sheet entry identifies a GeoTIFF by its original member path, ZIP header offset and uncompressed SHA-256. TOP250 uses the sheet index in the linked initial manifest. Use the embedded georeferencing and sheet evidence, not the package year, for local lookups.

Bron: Kadaster.
