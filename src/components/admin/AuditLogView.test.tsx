import { describe, it, expect } from "vitest";
import { screen } from "@testing-library/react";
import type { AuditEntryDTO } from "@chat/contracts/audit";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { AuditLogView } from "./AuditLogView";

const SESSION: SessionDTO = {
  userId: "@admin:agency.gov",
  displayName: "Admin",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function entry(over: Partial<AuditEntryDTO> & Pick<AuditEntryDTO, "action">): AuditEntryDTO {
  return {
    ts: "2026-06-25T00:00:00.000Z",
    version: 1,
    requestId: "r1",
    actor: { userId: "@admin:agency.gov", deviceId: "DEV1" },
    result: "success",
    sessionId: "s1",
    prevHash: "sha256:0",
    ...over,
  };
}

function layerWith(auditLog: AuditEntryDTO[]): InMemoryDataLayer {
  const layer = new InMemoryDataLayer({ session: SESSION });
  layer.seed({ auditLog });
  return layer;
}

describe("AuditLogView", () => {
  it("renders an entry's action, actor, target, and reason", async () => {
    const { container } = renderWithProviders(<AuditLogView roomId={null} />, {
      dataLayer: layerWith([
        entry({
          action: "ban_member",
          target: { roomId: "!r:agency.gov", userId: "@bob:agency.gov" },
          context: { reason: "spam" },
        }),
      ]),
    });

    expect(await screen.findByText(/Banned a member/)).toBeInTheDocument();
    expect(container.textContent).toContain("bob"); // target localpart
    expect(container.textContent).toContain("by admin"); // actor localpart
    expect(container.textContent).toContain("spam"); // reason
  });

  it("flags a non-success result", async () => {
    renderWithProviders(<AuditLogView roomId={null} />, {
      dataLayer: layerWith([
        entry({ action: "redact_event", result: "denied", target: { roomId: "!r:agency.gov" } }),
      ]),
    });
    expect(await screen.findByText("denied")).toBeInTheDocument();
  });

  it("shows an empty state when there are no entries", async () => {
    renderWithProviders(<AuditLogView roomId={null} />, { dataLayer: layerWith([]) });
    expect(await screen.findByText(/no audited actions/i)).toBeInTheDocument();
  });

  it("does not fetch while disabled", () => {
    const layer = layerWith([entry({ action: "ban_member" })]);
    renderWithProviders(<AuditLogView roomId={null} enabled={false} />, { dataLayer: layer });
    // Disabled query → never resolves to content; the empty/loading frame stays.
    expect(screen.queryByText(/Banned a member/)).toBeNull();
  });
});
