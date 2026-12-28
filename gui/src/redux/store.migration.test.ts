import { describe, expect, it } from "vitest";

import { migrations } from "./store";

describe("redux-persist v3 migration", () => {
  it("drops cached session histories but keeps UI reference state", () => {
    const v2State = {
      session: {
        activeSessionId: "sess-active",
        lastSessionId: "sess-prev",
        sessions: {
          "sess-active": {
            id: "sess-active",
            title: "Big chat",
            history: [{ message: { role: "user", content: "secret" } }],
          },
          "sess-prev": {
            id: "sess-prev",
            title: "Old chat",
            history: [{ message: { role: "user", content: "old" } }],
          },
        },
        allSessionMetadata: [{ sessionId: "sess-active" }],
      },
      tabs: { tabs: [{ id: "t1", isActive: true }] },
      _persist: { version: 2, rehydrated: true },
    };

    const migrated: any = (migrations as any)["3"](v2State);

    // UI references preserved
    expect(migrated.session.activeSessionId).toBe("sess-active");
    expect(migrated.session.lastSessionId).toBe("sess-prev");
    // Conversation bodies and metadata dropped (reloaded from disk)
    expect(migrated.session.sessions).toBeUndefined();
    expect(migrated.session.allSessionMetadata).toBeUndefined();
    // Other slices untouched
    expect(migrated.tabs.tabs).toHaveLength(1);
  });
});
