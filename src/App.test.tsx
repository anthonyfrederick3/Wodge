import { describe, it, expect } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { App } from "./App";
import { InMemoryDataLayer } from "./data/in-memory-data-layer";
import { DEFAULT_CONFIG } from "./lib/config";
import { renderWithProviders } from "./test-utils/render";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

describe("App", () => {
  it("renders the page title from the runtime config", () => {
    renderWithProviders(<App />, {
      config: {
        homeserver: { pinned: false },
        branding: { appName: "Agency Chat" },
        features: { allowPasswordLogin: true, allowSso: false },
        boards: DEFAULT_CONFIG.boards,
        boardServiceUserId: null,
        designServiceUserId: null,
        forgeOrigin: null,
        workspaceOrigin: null,
        workspaceServiceUserId: null,
      },
    });
    expect(screen.getByRole("heading", { level: 1, name: /agency chat/i })).toBeInTheDocument();
  });

  it("falls back to the default app name when no config override is given", () => {
    renderWithProviders(<App />);
    expect(screen.getByRole("heading", { level: 1, name: /^astronote$/i })).toBeInTheDocument();
  });

  it("renders inside a main landmark for accessibility", () => {
    renderWithProviders(<App />);
    expect(screen.getByRole("main")).toBeInTheDocument();
  });

  it("shows the LoginForm when no session is active", async () => {
    renderWithProviders(<App />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 2, name: /sign in/i })).toBeInTheDocument();
    });
  });

  it("shows the signed-in panel + conversation views when a session is active", async () => {
    const dataLayer = new InMemoryDataLayer({ session: SESSION });
    renderWithProviders(<App />, { dataLayer });
    await waitFor(() => {
      // The account chip shows the display name as its h2.
      expect(
        screen.getByRole("heading", { level: 2, name: SESSION.displayName }),
      ).toBeInTheDocument();
    });
    // The user id displays below the display name.
    expect(screen.getByText(SESSION.userId)).toBeInTheDocument();
    // And the rail shows the Direct messages + Channels sections together.
    expect(screen.getByRole("heading", { name: /direct messages/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Channels" })).toBeInTheDocument();
  });

  it("hides the LoginForm and shows a fallback when no sign-in methods are enabled", async () => {
    renderWithProviders(<App />, {
      config: {
        homeserver: { pinned: false },
        branding: { appName: "Chat" },
        features: { allowPasswordLogin: false, allowSso: false },
        boards: DEFAULT_CONFIG.boards,
        boardServiceUserId: null,
        designServiceUserId: null,
        forgeOrigin: null,
        workspaceOrigin: null,
        workspaceServiceUserId: null,
      },
    });
    await waitFor(() => {
      expect(
        screen.getByRole("heading", { level: 2, name: /no sign-in methods/i }),
      ).toBeInTheDocument();
    });
    expect(screen.queryByLabelText(/server url/i)).toBeNull();
    expect(screen.queryByLabelText(/password/i)).toBeNull();
  });

  it("shows the SSO button (and no password fields) when only SSO is enabled", async () => {
    renderWithProviders(<App />, {
      config: {
        homeserver: { pinned: false },
        branding: { appName: "Chat" },
        features: { allowPasswordLogin: false, allowSso: true },
        boards: DEFAULT_CONFIG.boards,
        boardServiceUserId: null,
        designServiceUserId: null,
        forgeOrigin: null,
        workspaceOrigin: null,
        workspaceServiceUserId: null,
      },
    });
    // SSO-only: the SSO button is offered, the password fields are not.
    expect(await screen.findByRole("button", { name: /sign in with sso/i })).toBeInTheDocument();
    expect(screen.queryByLabelText(/^password$/i)).toBeNull();
    expect(screen.queryByLabelText(/^username$/i)).toBeNull();
    expect(screen.queryByRole("heading", { level: 2, name: /no sign-in methods/i })).toBeNull();
  });

  it("flips back to the LoginForm when the user signs out", async () => {
    const user = userEvent.setup();
    const dataLayer = new InMemoryDataLayer({ session: SESSION });
    renderWithProviders(<App />, { dataLayer });

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { level: 2, name: SESSION.displayName }),
      ).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /account menu/i }));
    await user.click(await screen.findByRole("menuitem", { name: /sign out/i }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 2, name: /sign in/i })).toBeInTheDocument();
    });
    await expect(dataLayer.currentSession()).resolves.toBeNull();
  });
});
