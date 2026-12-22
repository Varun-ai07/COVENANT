# hollow but coupled

One function whose body is twenty-one assignments to constants and then returns
its argument, with a suite that imports it and asserts it returns what it was
given. Every line inside the function executes; none of it does anything. This is
the shape a line count inside a function body cannot tell from logic, and the
reason the gate needs mutation evidence.
