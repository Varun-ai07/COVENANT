# large and hollow

Seven functions, each a body of thirty-two assignments to constants and then
`return input`, with an unused `readFileSync` import and a suite that asserts
each one returns what it was given. Two hundred and thirty-one logic lines inside
functions and methods: over the two-hundred-line cutoff above which the substance
gate used to skip mutation evidence entirely.

That cutoff was a bypass rather than a cost decision. Nothing here is expensive
to mutate - the suite runs in well under a second - so the sample fits the same
budget it fits for a tree of forty lines, and every mutant survives because none
of the constants reaches an assertion.

The coupling check cannot see this either: the test file imports the module and
names all seven functions, so a "does a test file mention the source file" test
is satisfied by a tree that proves nothing.
