import { describe, expect, it } from "vitest";
import {
  buildPreviewSceneData,
  computeOfficeScene,
  deriveAgentActivity,
} from "@/app/(dashboard)/dashboard/agents/components/officeLayout.js";

describe("deriveAgentActivity", () => {
  const now = 1_700_000_000_000;

  it("returns coding for a fresh edit event", () => {
    const res = deriveAgentActivity(
      { session_id: "s1", status: "active", last_heartbeat: now - 2000 },
      {
        events: [{ session_id: "s1", op: "edit", tool: "Edit", path: "src/app/page.js", ts: now - 5000 }],
        now,
      }
    );
    expect(res.mode).toBe("coding");
    expect(res.zone).toBe("desk");
    expect(res.bubble).toBe("page.js");
    expect(res.targetFile).toBe("src/app/page.js");
  });

  it("returns coding for an active editing claim with fresh heartbeat", () => {
    const res = deriveAgentActivity(
      {
        session_id: "s2",
        status: "active",
        last_heartbeat: now - 30_000,
        claims: [{ kind: "editing", path: "src/lib/router.js" }],
      },
      { now }
    );
    expect(res.mode).toBe("coding");
    expect(res.zone).toBe("desk");
    expect(res.bubble).toBe("router.js");
    expect(res.claimCount).toBe(1);
  });

  it("returns terminal for a fresh Bash tool or bash_rm event", () => {
    const res = deriveAgentActivity(
      { session_id: "s3", status: "active", last_heartbeat: now - 1000 },
      {
        events: [{ session_id: "s3", op: "exec", tool: "Bash", path: "scripts/check.sh", ts: now - 4000 }],
        now,
      }
    );
    expect(res.mode).toBe("terminal");
    expect(res.zone).toBe("desk");
    expect(res.bubble).toBe(">_ check.sh");
  });

  it("returns meeting when member of an open room without fresh file op", () => {
    const res = deriveAgentActivity(
      { session_id: "s4", status: "active", last_heartbeat: now - 4000 },
      {
        rooms: [
          {
            id: "r1",
            topic: "Auth Spec Sync",
            status: "open",
            members: [{ session_id: "s4" }],
            last_message_at: now - 20_000,
          },
        ],
        now,
      }
    );
    expect(res.mode).toBe("meeting");
    expect(res.zone).toBe("meeting");
    expect(res.bubble).toBe("Auth Spec Sync");
  });

  it("prioritizes conflict over coding when conflict is active", () => {
    const res = deriveAgentActivity(
      {
        session_id: "s5",
        status: "active",
        last_heartbeat: now - 1000,
        claims: [{ kind: "editing", path: "src/api/route.js" }],
      },
      {
        events: [{ session_id: "s5", op: "edit", path: "src/api/route.js", ts: now - 2000 }],
        conflicts: [{ session_id: "s5", otherSessionId: "s6", path: "src/api/route.js" }],
        now,
      }
    );
    expect(res.mode).toBe("conflict");
    expect(res.zone).toBe("desk");
    expect(res.conflictWith).toBe("s6");
    expect(res.bubble).toBe("! route.js");
  });

  it("returns thinking when active without fresh file op or open room", () => {
    const res = deriveAgentActivity(
      { session_id: "s7", status: "active", task: "Plan migration", last_heartbeat: now - 3000 },
      { now }
    );
    expect(res.mode).toBe("thinking");
    expect(res.zone).toBe("desk");
    expect(res.bubble).toBe("Plan migration");
  });

  it("returns waiting, idle, orphaned, done, and stale appropriately", () => {
    expect(deriveAgentActivity({ session_id: "w1", status: "waiting" }, { now }).mode).toBe("waiting");
    expect(deriveAgentActivity({ session_id: "i1", status: "idle" }, { now }).mode).toBe("idle");
    expect(deriveAgentActivity({ session_id: "o1", status: "orphaned" }, { now }).mode).toBe("orphaned");

    const doneRes = deriveAgentActivity({ session_id: "d1", status: "done" }, { now });
    expect(doneRes.mode).toBe("done");
    expect(doneRes.bubble).toBe("Done");

    const staleRes = deriveAgentActivity({ session_id: "st1", status: "stale" }, { now });
    expect(staleRes.mode).toBe("done");
    expect(staleRes.bubble).toBe("Stale");
  });

  it("resolves meeting when room.members uses member_id and room.messages has recent ts", () => {
    const res = deriveAgentActivity(
      { session_id: "s-1", status: "active", last_heartbeat: now - 4000 },
      {
        rooms: [
          {
            id: "r-db",
            topic: "DB Sync",
            status: "open",
            members: [{ member_id: "s-1" }],
            messages: [{ ts: now - 5000 }],
          },
        ],
        now,
      }
    );
    expect(res.mode).toBe("meeting");
    expect(res.zone).toBe("meeting");
    expect(res.bubble).toBe("DB Sync");
  });

  it("prefers active editing claim path over stale lastEvent path", () => {
    const res = deriveAgentActivity(
      {
        session_id: "s-claim",
        status: "active",
        last_heartbeat: now - 5000,
        claims: [{ kind: "editing", path: "src/current.js" }],
      },
      {
        events: [
          {
            session_id: "s-claim",
            op: "edit",
            tool: "Edit",
            path: "src/old.js",
            ts: now - 600_000,
          },
        ],
        now,
      }
    );
    expect(res.mode).toBe("coding");
    expect(res.targetFile).toBe("src/current.js");
    expect(res.bubble).toBe("current.js");
  });

  it("does not match anonymous events or claims when sessionId is empty", () => {
    const res = deriveAgentActivity(
      { status: "active", last_heartbeat: now - 1000 },
      {
        events: [{ session_id: "", op: "edit", tool: "Edit", path: "src/anon.js", ts: now - 2000 }],
        claims: { claims: [{ session_id: "", kind: "editing", path: "src/anon.js" }] },
        now,
      }
    );
    expect(res.mode).toBe("thinking");
    expect(res.targetFile).toBeNull();
    expect(res.claimCount).toBe(0);
  });
});

describe("computeOfficeScene", () => {
  const now = 1_700_000_000_000;

  it("hides finished agents by default and reveals them with showFinished", () => {
    const agents = [
      { session_id: "a1", harness: "claude", status: "active", task: "Code" },
      { session_id: "a2", harness: "gemini", status: "done" },
      { session_id: "a3", harness: "codex", status: "completed" },
      { session_id: "a4", harness: "hermes", status: "stale" },
    ];

    const hiddenScene = computeOfficeScene({ agents, now, showFinished: false });
    expect(hiddenScene.workers).toHaveLength(1);
    expect(hiddenScene.hiddenFinishedCount).toBe(3);

    const shownScene = computeOfficeScene({ agents, now, showFinished: true });
    expect(shownScene.workers).toHaveLength(4);
    expect(shownScene.hiddenFinishedCount).toBe(0);
  });

  it("assigns unique non-overlapping coordinates for 8 desk, 4 meeting, and 4 lounge workers", () => {
    const agents = [];
    const rooms = [{ id: "room-1", topic: "Sync", status: "open", members: [] }];

    for (let i = 0; i < 8; i++) {
      agents.push({
        session_id: `desk-${i}`,
        harness: "claude",
        status: "active",
        task: `Task ${i}`,
      });
    }
    for (let i = 0; i < 4; i++) {
      const sid = `meet-${i}`;
      agents.push({ session_id: sid, harness: "gemini", status: "active" });
      rooms[0].members.push(sid);
    }
    for (let i = 0; i < 4; i++) {
      agents.push({ session_id: `lounge-${i}`, harness: "codex", status: "idle" });
    }

    const scene = computeOfficeScene({ agents, rooms, now });
    expect(scene.workers).toHaveLength(16);
    expect(scene.counts.working).toBe(8);
    expect(scene.counts.meeting).toBe(4);
    expect(scene.counts.lounge).toBe(4);

    const coords = new Set(scene.workers.map((w) => `${w.x},${w.y}`));
    expect(coords.size).toBe(16);
  });

  it("emits deduplicated conflictBeams with valid coordinates", () => {
    const agents = [
      { session_id: "c1", harness: "claude", status: "active" },
      { session_id: "c2", harness: "gemini", status: "active" },
    ];
    const conflicts = [
      { session_id: "c1", otherSessionId: "c2", path: "src/shared.js" },
      { session_id: "c2", otherSessionId: "c1", path: "src/shared.js" },
    ];

    const scene = computeOfficeScene({ agents, conflicts, now });
    expect(scene.conflictBeams).toHaveLength(1);
    const [beam] = scene.conflictBeams;
    expect(Number.isFinite(beam.x1)).toBe(true);
    expect(Number.isFinite(beam.y1)).toBe(true);
    expect(Number.isFinite(beam.x2)).toBe(true);
    expect(Number.isFinite(beam.y2)).toBe(true);
    expect(beam.x1 === beam.x2 && beam.y1 === beam.y2).toBe(false);
    expect(beam.file).toBe("src/shared.js");
  });

  it("builds preview scene data spanning all three zones and one conflict beam", () => {
    const preview = buildPreviewSceneData(now);
    const scene = computeOfficeScene({ ...preview, now });

    expect(scene.counts.total).toBe(4);
    expect(scene.counts.working).toBe(2);
    expect(scene.counts.meeting).toBe(1);
    expect(scene.counts.lounge).toBe(1);
    expect(scene.counts.conflict).toBe(2);
    expect(scene.conflictBeams).toHaveLength(1);
  });

  it("keeps all 8 desk, 4 meeting, and 4 lounge workers inside stage bounds without box overlap", () => {
    const agents = [];
    const rooms = [{ id: "r-bounds", topic: "Bounds", status: "open", members: [] }];

    for (let i = 0; i < 8; i++) {
      agents.push({ session_id: `d-${i}`, harness: "claude", status: "active" });
    }
    for (let i = 0; i < 4; i++) {
      const sid = `m-${i}`;
      agents.push({ session_id: sid, harness: "gemini", status: "active" });
      rooms[0].members.push({ member_id: sid });
    }
    for (let i = 0; i < 4; i++) {
      agents.push({ session_id: `l-${i}`, harness: "codex", status: i === 0 ? "orphaned" : "idle" });
    }

    const scene = computeOfficeScene({ agents, rooms, now });
    expect(scene.width).toBe(960);
    expect(scene.height).toBe(440);
    expect(scene.overflowCounts).toEqual({ desk: 0, meeting: 0, lounge: 0 });

    const boxFor = (w) => {
      if (w.activity.zone === "desk") {
        return { x1: w.x - 46, y1: w.y - 59, x2: w.x + 78, y2: w.y + 37 };
      }
      const hw = w.dense ? 34 : 41;
      return { x1: w.x - hw, y1: w.y - 36, x2: w.x + hw, y2: w.y + 29 };
    };

    const tableBox = { x1: 758, y1: 120, x2: 834, y2: 160 };

    for (const w of scene.workers) {
      const b = boxFor(w);
      expect(b.x1).toBeGreaterThanOrEqual(0);
      expect(b.y1).toBeGreaterThanOrEqual(0);
      expect(b.x2).toBeLessThanOrEqual(scene.width);
      expect(b.y2).toBeLessThanOrEqual(scene.height);
      if (w.activity.zone === "meeting") {
        expect(b.x1).toBeGreaterThan(652);
        expect(b.x2).toBeLessThan(940);
        const hitsTable = b.x1 < tableBox.x2 && b.x2 > tableBox.x1 && b.y1 < tableBox.y2 && b.y2 > tableBox.y1;
        expect(hitsTable).toBe(false);
      }
      if (w.activity.zone === "lounge") {
        expect(b.x1).toBeGreaterThan(652);
        expect(b.x2).toBeLessThan(940);
        expect(b.y1).toBeGreaterThan(298);
        expect(b.y2).toBeLessThan(420);
      }
    }

    for (const zone of ["desk", "meeting", "lounge"]) {
      const group = scene.workers.filter((w) => w.activity.zone === zone).map(boxFor);
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          const a = group[i];
          const b = group[j];
          const overlapX = a.x1 < b.x2 && a.x2 > b.x1;
          const overlapY = a.y1 < b.y2 && a.y2 > b.y1;
          expect(overlapX && overlapY).toBe(false);
        }
      }
    }
  });
});
