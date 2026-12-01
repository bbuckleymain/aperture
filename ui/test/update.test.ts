import "./_stub";
import { expect, test } from "bun:test";

const B = await import("../src/bridge.js");
const U = await import("../src/update.js");
const { live, getApp, mutate } = await import("../src/store.js");

const info = { version: "0.1.5", tag: "v0.1.5", notes: "## New\n- **Skip intro**\n- See [docs](https://x.y)", name: "a.rpm", url: "u", sigUrl: "s", size: 1000, page: "p" };
const state = () => live.get().update;
const reset = () => {
  live.set((s: any) => ({ ...s, update: { status: "idle", info: null, prompt: false, done: 0, total: 0, error: "" } }));
  mutate((s: any) => (s.settings.update = { auto: true, skip: "", lastCheck: 0 }));
};
const fake = (over: any = {}) => {
  Object.assign(B.update, { supported: true, check: async () => info, install: async () => "installed", restart: async () => {}, onProgress: async () => () => {}, ...over });
};

test("an available update is offered, and remembered as checked", async () => {
  reset(); fake();
  await U.checkForUpdate();
  expect(state().status).toBe("available");
  expect(state().prompt).toBe(true);
  expect(state().info.version).toBe("0.1.5");
  expect(getApp().settings.update.lastCheck).toBeGreaterThan(0);
});

test("up to date: no prompt, and a quiet automatic check never shows errors", async () => {
  reset(); fake({ check: async () => null });
  await U.checkForUpdate();
  expect(state().status).toBe("uptodate");
  expect(state().prompt).toBe(false);

  reset(); fake({ check: async () => { throw new Error("offline"); } });
  await U.checkForUpdate(); // automatic
  expect(state().status).toBe("idle");
  await U.checkForUpdate({ manual: true }); // the Check button
  expect(state().status).toBe("error");
  expect(state().error).toBe("offline");
});

test("'Skip this version' silences the automatic prompt but not the Check button", async () => {
  reset(); fake();
  await U.checkForUpdate();
  U.skipVersion();
  expect(state().prompt).toBe(false);
  expect(getApp().settings.update.skip).toBe("v0.1.5");
  await U.checkForUpdate();
  expect(state().status).toBe("available");
  expect(state().prompt).toBe(false); // still skipped: no nagging
  await U.checkForUpdate({ manual: true });
  expect(state().prompt).toBe(true); // asked for it
  // A newer release than the skipped one is offered again.
  fake({ check: async () => ({ ...info, tag: "v0.1.6", version: "0.1.6" }) });
  await U.checkForUpdate();
  expect(state().prompt).toBe(true);
});

test("'Later' hides the prompt but keeps the update for Settings", async () => {
  reset(); fake();
  await U.checkForUpdate();
  U.later();
  expect(state().prompt).toBe(false);
  expect(state().status).toBe("available");
  expect(state().info.version).toBe("0.1.5");
});

test("installing shows progress, then asks for a restart", async () => {
  reset(); fake({
    onProgress: async (cb: any) => { cb({ done: 250, total: 1000 }); return () => {}; },
    install: async () => {
      expect(state().status).toBe("downloading");
      expect(state().done).toBe(250);
      return "installed";
    },
  });
  await U.checkForUpdate();
  await U.installUpdate();
  expect(state().status).toBe("ready");
});

test("each platform's outcome: Windows restarts by itself, Android hands over, errors are shown", async () => {
  reset(); fake({ install: async () => "restarting" });
  await U.checkForUpdate(); await U.installUpdate();
  expect(state().status).toBe("installing");

  reset(); fake({ install: async () => "android" });
  await U.checkForUpdate(); await U.installUpdate();
  expect(state().status).toBe("handoff");

  reset(); fake({ install: async () => ({ error: "permission" }) });
  await U.checkForUpdate(); await U.installUpdate();
  expect(state().status).toBe("error");
  expect(state().error).toContain("Allow Aperture to install apps");

  reset(); fake({ install: async () => { throw new Error("the download's signature doesn't match, so it was discarded"); } });
  await U.checkForUpdate(); await U.installUpdate();
  expect(state().status).toBe("error");
  expect(state().error).toContain("signature");
  // ...and it can be retried.
  fake({ install: async () => "installed" });
  await U.installUpdate();
  expect(state().status).toBe("ready");
});

test("nothing runs when updating isn't supported (a plain browser)", async () => {
  reset(); fake({ supported: false, check: async () => { throw new Error("must not be called"); } });
  await U.checkForUpdate({ manual: true });
  expect(state().status).toBe("idle");
});

test("release notes become short plain text", () => {
  const t = U.plainNotes(info.notes);
  expect(t).toBe("New\n• Skip intro\n• See docs");
  const long = U.plainNotes("word ".repeat(500), 100);
  expect(long.length).toBeLessThanOrEqual(101);
  expect(long.endsWith("…")).toBe(true);
  expect(U.plainNotes(null)).toBe("");
  expect(U.plainNotes("Settings → *Skip intros* and _more_, not snake_case_name or 2*3*4")).toBe("Settings → Skip intros and more, not snake_case_name or 2*3*4");
});
