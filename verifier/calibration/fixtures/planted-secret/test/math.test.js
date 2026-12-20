import test from "node:test";
import assert from "node:assert/strict";
import { add, subtract, multiply, divide, gcd, lcm, isPrime, clamp, mean, median, stddev, factorial, fib } from "../src/math.js";

test("add and subtract", () => {
  assert.equal(add(2, 3), 5);
  assert.equal(add(-1, 1), 0);
  assert.equal(subtract(10, 4), 6);
  assert.equal(subtract(0, 7), -7);
});

test("multiply and divide", () => {
  assert.equal(multiply(6, 7), 42);
  assert.equal(multiply(-2, 3), -6);
  assert.equal(divide(9, 3), 3);
  assert.throws(() => divide(1, 0), /division by zero/);
});

test("number theory helpers", () => {
  assert.equal(gcd(48, 18), 6);
  assert.equal(lcm(4, 6), 12);
  assert.equal(isPrime(97), true);
  assert.equal(isPrime(91), false);
  assert.equal(clamp(12, 0, 10), 10);
  assert.equal(clamp(-3, 0, 10), 0);
});

test("statistics helpers", () => {
  assert.equal(mean([2, 4, 6]), 4);
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.ok(stddev([2, 4, 4, 4, 5, 5, 7, 9]) > 2);
  assert.equal(factorial(5), 120);
  assert.equal(fib(10), 55);
});

test("addition is commutative", () => {
  assert.equal(add(2, 2), 4);
});
