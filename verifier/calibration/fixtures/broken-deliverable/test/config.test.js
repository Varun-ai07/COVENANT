import test from "node:test";
import assert from "node:assert/strict";
import { AWS_REGION, AWS_ACCESS_KEY_ID, configSummary } from "../src/config.js";

test("config values are present", () => {
  assert.equal(AWS_REGION, "eu-west-1");
  assert.equal(typeof AWS_ACCESS_KEY_ID, "string");
  assert.ok(AWS_ACCESS_KEY_ID.length > 8);
  assert.equal(configSummary(), `eu-west-1:${AWS_ACCESS_KEY_ID.length}`);
});
