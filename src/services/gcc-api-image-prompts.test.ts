import assert from "node:assert/strict";
import { test } from "node:test";
import { generateProject, repurposePage } from "@/services/gcc-api";

/**
 * Image prompts are off unless "Also write image prompts" is ticked (Jeff, 2026-11-04): each is an extra
 * model call per page and per piece, and they were written on every run and read by nobody. So the flag
 * is in the body only when it is true, and a body without it is what the server reads as off.
 */

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const PAGE_ID = "22222222-2222-4222-8222-222222222222";

/** Sends what `send` sends through a fetch that remembers the body it was given. */
async function bodySentBy(send: () => Promise<unknown>): Promise<Record<string, unknown>> {
  const original = globalThis.fetch;
  let sent: Record<string, unknown> | null = null;
  globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ jobId: "job", projectId: PROJECT_ID, status: "running" }), { status: 202 });
  };
  try {
    await send();
  } finally {
    globalThis.fetch = original;
  }
  assert.ok(sent, "no request was sent");
  return sent;
}

test("Generate sends no image-prompts flag unless it is ticked", async () => {
  const unticked = await bodySentBy(() =>
    generateProject(PROJECT_ID, { provider: "OpenAi", outputTypes: ["pillar"] }),
  );
  assert.equal("imagePrompts" in unticked, false);

  const explicitlyOff = await bodySentBy(() =>
    generateProject(PROJECT_ID, { provider: "OpenAi", outputTypes: ["pillar"], imagePrompts: false }),
  );
  assert.equal("imagePrompts" in explicitlyOff, false);

  const ticked = await bodySentBy(() =>
    generateProject(PROJECT_ID, { provider: "OpenAi", outputTypes: ["pillar"], imagePrompts: true }),
  );
  assert.equal(ticked.imagePrompts, true);
  // Nothing else about the run changes with it.
  assert.deepEqual(ticked.outputTypes, ["pillar"]);
  assert.equal(ticked.provider, "OpenAi");
});

test("Repurpose sends no image-prompts flag unless it is ticked", async () => {
  const unticked = await bodySentBy(() =>
    repurposePage(PROJECT_ID, PAGE_ID, { provider: "OpenAi", outputTypes: ["social"] }),
  );
  assert.deepEqual(unticked, { provider: "OpenAi", outputTypes: ["social"] });

  const ticked = await bodySentBy(() =>
    repurposePage(PROJECT_ID, PAGE_ID, { provider: "OpenAi", outputTypes: ["social"], imagePrompts: true }),
  );
  assert.deepEqual(ticked, { provider: "OpenAi", outputTypes: ["social"], imagePrompts: true });
});
