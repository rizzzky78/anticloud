import { afterAll, beforeAll, beforeEach } from "vitest";
import { resetState } from "../helpers/reset";
import { resetRequest } from "../helpers/request-context";

// Every integration file starts from an empty database, Redis and bucket.
beforeAll(async () => {
  await resetState();
});

// Every test starts anonymous; call `actAs(user)` to sign in.
beforeEach(() => {
  resetRequest();
});

afterAll(async () => {
  const [{ db }, { redis }] = await Promise.all([import("@/lib/db"), import("@/lib/redis")]);
  await Promise.allSettled([db.$disconnect(), redis.quit()]);
});
