import { zValidator } from "@hono/zod-validator";
import {
  ReviewResult,
  SuppressionLookupRequest,
  type SuppressionLookupResponse,
} from "@detektive/schema";
import { Hono } from "hono";

const app = new Hono();

app.get("/", (c) => c.json({ name: "detektive-server", status: "ok" }));

app.get("/health", (c) => c.json({ status: "ok" }));

/**
 * Ingest a review result from the CLI/Action (opt-in). Validated against the
 * shared @detektive/schema contract. TODO: persist via Drizzle.
 */
app.post("/reviews", zValidator("json", ReviewResult), (c) => {
  const review = c.req.valid("json");
  // TODO: persist review + findings to Postgres.
  return c.json({ received: true, findings: review.findings.length }, 201);
});

/**
 * Batch-check which fingerprints are currently suppressed for a repo. Called at
 * review time before posting. TODO: query the suppressions table.
 */
app.post("/suppressions/lookup", zValidator("json", SuppressionLookupRequest), (c) => {
  const { fingerprints } = c.req.valid("json");
  // TODO: look up against stored suppressions. For now, nothing is suppressed.
  const body: SuppressionLookupResponse = { suppressed: [] };
  void fingerprints;
  return c.json(body);
});

export default app;
