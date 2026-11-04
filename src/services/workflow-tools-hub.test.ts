import test from "node:test";
import assert from "node:assert/strict";
import { HubConnectionState, type HubConnection } from "@microsoft/signalr";
import { joinGccGenerate, onGccGenerateReconnected } from "./workflow-tools-hub.ts";

/**
 * A hub connection that behaves as @microsoft/signalr's does where it matters here: `onreconnected`
 * only ever adds a callback, and `off` removes handlers registered with `on` by method name -- it
 * has no way to take a reconnected callback back. A fake whose `off` removed reconnected callbacks
 * would pass a disposer that does nothing.
 */
class FakeHub {
  state: HubConnectionState = HubConnectionState.Disconnected;
  starts = 0;
  invocations: Array<{ method: string; args: unknown[] }> = [];
  invokeFailure: Error | null = null;
  private reconnectedCallbacks: Array<() => void | Promise<void>> = [];

  async start(): Promise<void> {
    this.starts += 1;
    this.state = HubConnectionState.Connected;
  }

  async invoke(method: string, ...args: unknown[]): Promise<void> {
    this.invocations.push({ method, args });
    if (this.invokeFailure) throw this.invokeFailure;
  }

  onreconnected(callback: () => void | Promise<void>): void {
    this.reconnectedCallbacks.push(callback);
  }

  off(): void {
    // Named-method handlers only; reconnected callbacks are not among them.
  }

  /** The connection drops and comes back: every registered callback runs. */
  async reconnect(): Promise<void> {
    await Promise.all(this.reconnectedCallbacks.map((callback) => callback()));
  }
}

function hub(): { fake: FakeHub; connection: HubConnection } {
  const fake = new FakeHub();
  return { fake, connection: fake as unknown as HubConnection };
}

test("joining a run starts a connection that is not started, then joins the job", async () => {
  const { fake, connection } = hub();
  await joinGccGenerate(connection, "job-1");
  assert.equal(fake.starts, 1);
  assert.deepEqual(fake.invocations, [{ method: "JoinGccGenerate", args: ["job-1"] }]);
});

test("joining a run does not start a connection that is already up", async () => {
  const { fake, connection } = hub();
  fake.state = HubConnectionState.Connected;
  await joinGccGenerate(connection, "job-1");
  assert.equal(fake.starts, 0);
  assert.deepEqual(fake.invocations, [{ method: "JoinGccGenerate", args: ["job-1"] }]);
});

test("a reconnect rejoins the run the page is following when it reconnects, not the one it was following when it registered", async () => {
  const { fake, connection } = hub();
  let following: string | null = "job-1";
  onGccGenerateReconnected(connection, () => following, () => assert.fail("a rejoin that succeeds is not refused"));
  following = "job-2";
  await fake.reconnect();
  assert.deepEqual(fake.invocations, [{ method: "JoinGccGenerate", args: ["job-2"] }]);
});

test("a reconnect with no run to follow joins nothing", async () => {
  const { fake, connection } = hub();
  onGccGenerateReconnected(connection, () => null, () => assert.fail("nothing was joined, so nothing was refused"));
  await fake.reconnect();
  assert.deepEqual(fake.invocations, []);
});

test("a rejoin the server refuses is handed to the caller with the job and the error, and is not swallowed", async () => {
  const { fake, connection } = hub();
  fake.invokeFailure = new Error("Generate job not found");
  const refused: Array<{ jobId: string; error: unknown }> = [];
  onGccGenerateReconnected(connection, () => "job-1", (jobId, error) => refused.push({ jobId, error }));
  await fake.reconnect();
  assert.equal(refused.length, 1);
  assert.equal(refused[0].jobId, "job-1");
  assert.equal(refused[0].error, fake.invokeFailure);
});

test("after the returned disposer is called, a reconnect rejoins nothing", async () => {
  const { fake, connection } = hub();
  const dispose = onGccGenerateReconnected(connection, () => "job-1", () => assert.fail("a disposed handler refused nothing"));
  dispose();
  await fake.reconnect();
  assert.deepEqual(fake.invocations, []);
});
