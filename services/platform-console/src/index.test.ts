import { describe, expect, it } from "vitest";
import {
  emptyPlatformKpis,
  PlatformConsoleController,
  PlatformKpisProjection,
  wirePlatformConsole,
} from "./index";

describe("platform-console public API", () => {
  it("emptyPlatformKpis returns the zero-state snapshot, fresh on every call", () => {
    const first = emptyPlatformKpis();
    expect(first).toMatchObject({ tenantCount: 0, mrr: 0, arr: 0, merchantHealthScore: 100 });
    expect(emptyPlatformKpis()).toEqual(first);
    expect(emptyPlatformKpis()).not.toBe(first);
  });

  it("PlatformKpisProjection starts at the zero state and applies events", () => {
    const projection = new PlatformKpisProjection();
    expect(projection.current()).toEqual(emptyPlatformKpis());
    projection.apply("tenancy.tenant.created", {});
    expect(projection.current()).toMatchObject({ tenantCount: 1 });
  });

  it("PlatformConsoleController serves the projection it is built over", async () => {
    const projection = new PlatformKpisProjection();
    const controller = new PlatformConsoleController(projection);
    const response = await controller.getKpis();
    expect(response.status).toBe(200);
    expect(response.body).toEqual(emptyPlatformKpis());
  });

  it("wirePlatformConsole returns a PlatformConsoleController", async () => {
    const app = wirePlatformConsole();
    expect(app.platformConsole).toBeInstanceOf(PlatformConsoleController);
    const response = await app.platformConsole.getKpis();
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ tenantCount: 0, mrr: 0 });
  });
});
