# public-surface-thin-internals

Four exported functions over thirty private helpers. The suite names all four
exports and asserts on what they return, which exercises the helpers through them.

The tree-wide callable count weighs those thirty helpers against the four exports,
so a coverage rule built on it refuses this tree for internals nobody outside the
module can call. The deliverable offers four things and the suite proves all four.
This is the case the corpus was missing, and the reason the denominator had to be
the public surface before any floor could be attached to it.
