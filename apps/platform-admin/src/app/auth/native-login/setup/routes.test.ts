import { beforeEach, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { POST as start } from "./start/route";
import { POST as confirm } from "./confirm/route";
beforeEach(() => expect.hasAssertions());
it("rejects a start without a setup challenge", async () => {
  const response = await start(
    new NextRequest("https://platform.example/auth/native-login/setup/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  expect(await response.json()).toEqual({ error: "expired" });
});
it("rejects confirm without a setup challenge", async () => {
  const response = await confirm(
    new NextRequest("https://platform.example/auth/native-login/setup/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  expect(await response.json()).toEqual({ error: "expired" });
});
