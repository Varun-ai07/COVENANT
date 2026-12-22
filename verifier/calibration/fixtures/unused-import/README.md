# unused import

The corpus's self-referential fixture with one line added: the suite imports the
module in `src/` and never calls anything from it, so an import-string coupling
check sees a hit while every assertion is still about literals. This is the shape
that took the import-string version of the coupling check from 30/fail to
88/pass.
