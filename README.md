# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/aaa12138000-design/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/aaa12138000-design/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder that squeezes 1280×720 RGBA screenshots into the smallest
PNG it can. One program, `main.ts`, answers a whole set of 8 in one run.

## How it works

1. **Decode** each input PNG to RGBA (any colour type, any filter).
2. **Census** the pixels in one pass: opaque? grey? how many distinct colours?
3. **Try the lossless forms** that can hold it: a palette (colour type 3, ≤256
   colours, in count, luminance and brightness orders, transparent entries first
   so tRNS stays short), grey (type 0) or grey+alpha (type 4), RGB (type 2) or
   RGBA (type 6), and a single fully-transparent value keyed by tRNS instead of
   an alpha channel when the image allows it.
4. **Filter search**: every row is filtered five ways at once; eight candidates
   are screened with zlib level 6 — the five fixed filters, the minimum-sum
   row, the fewest-distinct-pairs row, and the brute-force row (the filter whose
   zlib stream, compressed after the 32 KiB already written, is smallest).
   Every fixed filter is screened: on a transparent capture, filter 0 (None)
   wins by a wide margin while its signed sum is the worst of the five.
5. **Final pass**: the winner is re-compressed at zlib level 9 under a few
   strategies and the smallest stream is kept. One IDAT, no other chunks but
   IHDR, PLTE, tRNS, IEND.

Everything is deterministic — no clock, no randomness, no network — so two
executions write byte-identical outputs. Node 22, standard library only.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Practice score

`node cli/makefun.mjs grade-local --kit . --bot . --driver process` on the
kit's practice set: **703,457** (house baseline fixed-paeth: 420,399).
Per instance: i001 718, i002 700, i003 668, i004 692, i005 742, i006 690,
i007 702, i008 714. All 8 answered, about 11 s a set — well inside the 60 s wall.
