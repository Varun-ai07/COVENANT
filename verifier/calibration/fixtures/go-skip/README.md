# go-skip

A real Go module with two packages and seven passing tests, plus one test that
calls `t.Skip`. The suite passes; the skipped test is not counted as executed.
The mutation sample refused it when it landed on the skipped package's only
function.
