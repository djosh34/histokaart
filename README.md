# histokaart

## Private tile archive

`tijdreis.py` copies every [Topotijdreis](https://www.topotijdreis.nl/) tile for 1815 through 2026, levels 0 through 11, into a private Scaleway bucket in Amsterdam, `nl-ams`. Credit: Kadaster, Esri Nederland. The images stay private and unchanged.

Esri has 185 services for the 212 years. The copier asks for at most 1000 tiles per second and halves that when Esri throttles. After that it goes no faster than the last lower speed that worked, 600 and then 300. It exits for good when Esri refuses access. Nothing but lookup tables is written to this device. Several packs download and upload at the same time.

Three rules keep the number of requests down:

- Esri stores tiles in bundles of 128 by 128, and the `ETag` of a tile is that of its bundle. Services with the same `ETag` get one request. The copier keeps comparing a small sample of them.
- A tile is requested when the tile above it, or one of that tile's neighbours, holds a map. Up to level 9 a map in any year counts for all years. From there on, a map two levels up counts too. The others get code 1.
- Identical images in a pack are stored once. The two blank tiles are not stored at all.

### Storage

Every object has the storage class One Zone - Infrequent Access, `ONEZONE_IA`. It lies in one data centre. If that is lost, the maps have to come from the sources again. `bucket.py` names the class on every upload and stops when a listing shows another one. Scaleway stores an upload even if its checksum is wrong, so `bucket.py` compares the MD5 that Scaleway reports with its own. It sends a damaged object again. If a pack still arrives damaged after five times, the copier stops with "already exists with other content" and a person has to upload that pack again.

The copier stops at 460 GB in the bucket. That costs €4.97 for 31 days with VAT, at the price from 2027 on, €0.000012 per GB per hour without. The limit for all storage together is €6. The 116.5 GB in the former US bucket cost at most €1.01 of that.

`move.py` in commit `e106e5d` brought everything over from the US bucket, a Backblaze B2 bucket. It is done and no longer here. Each object was checked against its SHA-1 on arrival and by MD5 after the upload. Two objects of 1 byte are leftovers of a test, `tiles/v1/probe-that-cannot-succeed` and `tiles/v1/speedtest`.

### Format

An object `tiles/v1/{z}/{row >> 3}-{col >> 3}` holds 8 by 8 tiles for all services. `z`, `row` and `col` are Esri's numbers. The grid is RD New, EPSG:28992, origin x -30515500, y 31112400. Level 0 is 3251.206502413005 metres per pixel and each next level halves that. Numbers are little endian.

| Bytes | Content |
|---|---|
| 0 | `HKT1` |
| 4 | u32, number of services `S` |
| 8 | u32, number of images `N` |
| 12 | u16 `code[tile][service]`, `tile = (row & 7) * 8 + (col & 7)`, 64 × `S` values |
| next | u32 `offset`, `N + 1` values, from the start of the object |
| next | the original JPEG and PNG files |

Services are in year order. The years 1816 to 1819, 1823 to 1829, 1830 to 1835 and 1836 to 1849 share one each. Code 0 means that Esri has no tile, 1 that the tile was not requested, 2 a transparent tile and 3 a white one. Code 4 and up is image `code - 4`. A pack without images has no object.

`tiles/v1/sheets.json` is Kadaster's sheet index, most detailed series first. Take the first sheet whose `zoom`, `from` to `through` and `rings` contain the level, year and place. Its likely edition is the last of `editions` that is not after the year. Undated series have a `period` instead. `tiles/v1/sheets/{row >> 3}-{col >> 3}.json`, with the row and column of level 8, holds the sheets whose bounding box touches that square, in the same format and order. These files are stored with `gzip` as content encoding. A square without sheets has no file. `tiles/v1/complete.json` lists the finished levels. In those, a missing pack means that there is no map. `tiles/v1/manifest.json` counts the codes per level and service, and lists the sheets without an image at their middle.

### Run

On the upload host, from a directory with `archive.py`, `bucket.py` and `tijdreis.py`:

```sh
sudo systemd-run --collect --unit=histokaart-tijdreis --uid="$(id -un)" -p WorkingDirectory="$PWD" \
  -p LoadCredentialEncrypted=histokaart-scaleway-upload:/etc/credstore.encrypted/histokaart-scaleway-upload \
  -p LimitCORE=0 -p NoNewPrivileges=yes \
  -p Restart=on-failure -p RestartSec=300 -p RestartPreventExitStatus=2 \
  /usr/bin/python3 -B -u tijdreis.py
```

The same command resumes after a stop or a reboot. The service restarts by itself only when Esri or Scaleway does not answer, or when Esri replaces a bundle during the copy. Other stops, such as a refusal by Esri or the storage limit, need a person. Finished packs are in `~/.local/share/histokaart/tijdreis/progress.db`. Keep that file. Add `--check` when the copy is complete. It compares the bucket with the tables, checks the storage class of every object, compares sampled images with Esri, looks for maps among the tiles that were not requested, and stores the manifest.

## Private source archive

`archive.py` copies the [PDOK TOPRaster national ZIPs](https://service.pdok.nl/kadaster/brt-topraster/atom/index.xml) for 2023 through 2026. Credit: CC-BY Kadaster, publication year per package, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The GeoTIFFs are unchanged. These six scales do not establish native zoom coverage or local edition dates for the 1815–2026 timeline.

The PDOK copy is complete and is in Amsterdam too. `archive.py` wrote it to the US bucket, which gets no new maps. Do not run it with `--copy` again. The rest of this section describes how it worked. Run `python3 -B -m unittest` offline. The uploader uses Python 3.9+ on Linux, the existing private B2 archive, and the original TOP250 ZIPs and feed in `~/.local/share/histokaart/topotijdreis/`. It expects a single writer. On the upload host, run this preflight from the checkout:

```sh
sudo systemd-run --wait --pipe --uid="$(id -un)" -d \
  -p LoadCredentialEncrypted=histokaart-upload:/etc/credstore.encrypted/histokaart-upload \
  -p LimitCORE=0 -p RuntimeMaxSec=12h -p NoNewPrivileges=yes \
  /usr/bin/python3 -I archive.py
```

Preflight checks the private bucket, its versions, the initial manifest and the feeds. It reads back any initial files it has not verified yet. With `--copy` it transferred or resumed. After an interrupted upload, the next run checks B2 before writing again. A partial PDOK download restarts that ZIP. A completed download stays on disk until all its parts pass SHA-256 read-back.

Keep `~/.local/share/histokaart/pdok-2023-2026/` private and preserve `progress.json`. Allow 6 GB for one ZIP plus space for the checkpoint. The uploader reserves each ZIP and B2 read before requesting it. It stops at 60 GB of ZIP requests, 100 GB of B2 reads or 100 GB stored under `sources/`, including previous versions. It refuses duplicate versions and unfinished large files. At $6.95/TB per 30 days and $0.01/GB downloaded, those B2 limits cost at most $1.72 for 31 days before taxes, without free allowances. This is a batch limit, not a provider billing cap.

In both buckets, `sources/manifests/nl-topraster-2023-2026-v1.json` lists the ZIPs. Concatenate each package's `parts` in order, prefixing each hash with `sources/sha256/`. Check the package `sha256` before opening the ZIP. Each sheet entry identifies a GeoTIFF by its original member path, ZIP header offset and uncompressed SHA-256. TOP250 uses the sheet index in the linked initial manifest. Use the embedded georeferencing and sheet evidence, not the package year, for local lookups.