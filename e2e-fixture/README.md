# covenant-e2e-fixture

A small, dependency-free JavaScript library used to exercise the COVENANT
verification path end to end: build, tests, assertions, and a tree a verifier can
hash.

## Modules

- `src/math.js` - `add`, `mul`, `clamp`, `mean`, `median`
- `src/text.js` - `slugify`, `truncate`, `wordCount`

## Usage

```js
import { clamp, slugify } from "./src/index.js";

clamp(5, 0, 10);
slugify("Hello, World!");
```

## Build and test

```sh
npm run build
npm test
```

No dependencies. Node 18 or newer.
