# thin-coverage

Forty exported functions in one module. Eight tests and twenty-four real
assertions, all of them about `fn1` and `fn2`; the other thirty-eight are
named by nothing the suite runs. The suite is not empty and not trivial, so the
assertion floor, the test-case floor and the coupling check all pass, and the
mutation sample kills the two mutants it draws from the two functions the tests
assert on. This is the shape `test_substance` did not refuse: it measured the
suite's size and never asked which part of the deliverable the suite was about.
