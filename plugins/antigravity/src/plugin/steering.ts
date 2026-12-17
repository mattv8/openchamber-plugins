export interface SteeringInput {
  readonly sessionID: string;
  readonly messageID: string;
  readonly text: string;
}

export type SteeringHandler = (input: SteeringInput, commit: () => Promise<boolean>) => Promise<void>;
export type SteeringRegister = (handler: SteeringHandler) => () => void;

interface Dependencies {
  readonly sessionID: string;
  readonly register: SteeringRegister;
  readonly owned: () => boolean;
  readonly pending: () => Promise<readonly string[]>;
  readonly handover: (messageID: string) => Promise<unknown>;
  readonly fail: (error: Error) => void;
}

export function createSteering(dependencies: Dependencies) {
  let tail = Promise.resolve();
  let failure: Error | undefined;
  let budget: number | undefined;
  let committed = false;
  return {
    get committed() { return committed; },
    offer(send: (text: string) => boolean, eligible: () => boolean, verify: () => Promise<boolean>, record: (id: string, text: string) => Promise<void>, remaining: number) {
      budget ??= remaining;
      let open = true;
      const unregister = dependencies.register((input, commit) => {
        const work = tail.then(async () => {
          const cost = Buffer.byteLength(JSON.stringify([{ kind: "text", text: input.text }]));
          if (!open || failure || !dependencies.owned() || !eligible() || input.sessionID !== dependencies.sessionID ||
              !input.messageID || !input.text || cost > budget!) return;
          let pending: readonly string[];
          try {
            pending = await dependencies.pending();
            if (!await verify()) return;
          } catch { return; }
          if (!pending.includes(input.messageID) || !open || !dependencies.owned() || !eligible()) return;
          let promoted: boolean;
          try { promoted = await commit(); } catch {
            committed = true;
            throw new Error("Antigravity could not confirm steering delivery. Start a new session.");
          }
          if (promoted === false) return;
          committed = true;
          let dispatched = false;
          try {
            if (promoted === true && open && dependencies.owned() && eligible()) dispatched = send(input.text);
          } catch {
            // The host has committed; the outbox entry must still be retired.
          }
          try {
            await dependencies.handover(input.messageID);
            if (!dispatched) throw new Error("Steering transport closed");
            await record(input.messageID, input.text);
          } catch {
            throw new Error("Antigravity could not confirm steering delivery. Start a new session.");
          }
          budget! -= cost;
        });
        tail = work.catch((error: unknown) => {
          failure = error instanceof Error ? error : new Error("Antigravity could not confirm steering delivery. Start a new session.");
          dependencies.fail(failure);
        });
        return work;
      });
      return () => { open = false; unregister(); };
    },
    async drain() {
      await tail;
      if (failure) throw failure;
    },
  };
}
