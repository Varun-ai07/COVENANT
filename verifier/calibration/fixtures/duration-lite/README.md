# duration-lite

One job: turn `"1h30m"` into milliseconds and back again. A scoped deliverable
in the shape a worker's task actually takes - one small module that does a
single thing completely, with a suite that proves it.

## Usage

```js
import { parseDuration, formatDuration, addDurations } from "duration-lite";

parseDuration("1h30m");   // 5400000
parseDuration("2.5m");    // 150000
formatDuration(5400000);  // "1h30m"
addDurations("1h", "30m"); // 5400000
```

## What it guarantees

- Units `ms`, `s`, `m`, `h` and `d`, in any order, with or without spaces.
- Fractional amounts (`2.5m`), rounded to whole milliseconds.
- `TypeError` for a non-string or empty input, `SyntaxError` for text that holds
  no duration, `RangeError` for a negative or non-finite number to format.
- `formatDuration` emits the shortest compound string that parses back to the
  same millisecond value.

## Tests

```sh
npm test
```
