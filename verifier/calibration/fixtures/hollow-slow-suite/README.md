# hollow, coupled, and slow

The hollow identity module from `hollow-coupled`, with the same suite, except one
test sleeps eleven seconds. The suite imports the module and asserts it returns
what it was given, and the module computes nothing.

This is the shape that made a timeout look like a kill. A mutant was given ten
seconds; the suite takes eleven even when nothing is wrong, so every mutant was
killed by the clock rather than by the suite, and this tree passed the substance
gate with 6/6 "kills". Timing the unmutated suite first is what tells the two
apart: the baseline is eleven seconds, a mutant gets three times that, and the
mutants then survive because nothing in the suite depends on the constants.

The suite is slow on purpose, so the calibration run spends about a minute and a
half on this case. That cost is the reason the case exists.
