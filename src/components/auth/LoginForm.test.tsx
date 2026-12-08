import { describe, it, expect, vi, afterEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { DEFAULT_CONFIG } from "../../lib/config";
import { renderWithProviders } from "../../test-utils/render";
import { LoginForm } from "./LoginForm";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("LoginForm", () => {
  it("renders three required fields and a submit button", () => {
    renderWithProviders(<LoginForm />);
    expect(screen.getByLabelText(/server url/i)).toBeRequired();
    expect(screen.getByLabelText(/username/i)).toBeRequired();
    expect(screen.getByLabelText(/password/i)).toBeRequired();
    expect(screen.getByRole("button", { name: /sign in/i })).toBeInTheDocument();
  });

  it("pre-fills the server input from the runtime config when defaultUrl is set", () => {
    renderWithProviders(<LoginForm />, {
      config: {
        homeserver: { defaultUrl: "https://chat.agency.gov", pinned: false },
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
    expect(screen.getByLabelText(/server url/i)).toHaveValue("https://chat.agency.gov");
  });

  it("hides the server URL input when the homeserver is pinned", () => {
    renderWithProviders(<LoginForm />, {
      config: {
        homeserver: { defaultUrl: "https://chat.agency.gov", pinned: true },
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
    expect(screen.queryByLabelText(/server url/i)).toBeNull();
    expect(screen.getByText(/chat\.agency\.gov/)).toBeInTheDocument();
  });

  it("submits credentials to the data layer and signs in", async () => {
    const user = userEvent.setup();
    const dataLayer = new InMemoryDataLayer();
    renderWithProviders(<LoginForm />, { dataLayer });

    await user.clear(screen.getByLabelText(/server url/i));
    await user.type(screen.getByLabelText(/server url/i), "https://chat.agency.gov");
    await user.type(screen.getByLabelText(/username/i), "@alice:agency.gov");
    await user.type(screen.getByLabelText(/password/i), "secret");
    await user.click(screen.getByRole("button", { name: /sign in/i }));

    await waitFor(async () => {
      const session = await dataLayer.currentSession();
      expect(session?.userId).toBe("@alice:agency.gov");
    });
  });

  it("renders a friendly InvalidInput error when the data layer rejects empty fields", async () => {
    const user = userEvent.setup();
    renderWithProviders(<LoginForm />);

    // Bypass `required` validation by typing then clearing — exercises the
    // data layer's own InvalidInput branch rather than the browser's.
    await user.type(screen.getByLabelText(/username/i), "@alice");
    await user.clear(screen.getByLabelText(/username/i));
    await user.type(screen.getByLabelText(/password/i), "secret");
    // Submit by clicking; `required` blocks if empty, but the form gives us a
    // way around via dispatchEvent for the failure-path test:
    const form = screen.getByRole("button", { name: /sign in/i }).closest("form");
    form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/please fill in every field/i);
    });
  });

  it("disables the submit button while the mutation is pending", async () => {
    const user = userEvent.setup();
    const dataLayer = new InMemoryDataLayer();

    // Replace loginPassword with a promise we control so the mutation is
    // genuinely pending for the duration of the disabled-state assertion.
    let resolveLogin!: (session: SessionDTO) => void;
    const pendingLogin = new Promise<SessionDTO>((resolve) => {
      resolveLogin = resolve;
    });
    vi.spyOn(dataLayer, "loginPassword").mockReturnValue(pendingLogin);

    renderWithProviders(<LoginForm />, {
      dataLayer,
      config: {
        homeserver: { defaultUrl: "https://chat.agency.gov", pinned: false },
        branding: { appName: "Chat" },
        features: { allowPasswordLogin: true, allowSso: false },
        boards: DEFAULT_CONFIG.boards,
        boardServiceUserId: null,
        designServiceUserId: null,
        forgeOrigin: null,
        workspaceOrigin: null,
        workspaceServiceUserId: null,
      },
    });

    await user.type(screen.getByLabelText(/username/i), "@alice:agency.gov");
    await user.type(screen.getByLabelText(/password/i), "secret");
    await user.click(screen.getByRole("button", { name: /sign in/i }));

    // The button label flips to "Signing in…" and goes disabled.
    const pendingButton = await screen.findByRole("button", { name: /signing in/i });
    expect(pendingButton).toBeDisabled();

    // Resolve the login so the mutation finishes and React Testing Library
    // does not warn about pending state at teardown.
    resolveLogin(SESSION);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /sign in/i })).not.toBeDisabled();
    });
  });

  it("offers an SSO button when SSO is enabled and opens the SSO popup on click", async () => {
    const user = userEvent.setup();
    const popup = { closed: false, close: vi.fn(), focus: vi.fn() };
    const openSpy = vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    renderWithProviders(<LoginForm />, {
      config: {
        homeserver: { defaultUrl: "https://chat.agency.gov", pinned: true },
        branding: { appName: "Chat" },
        features: { allowPasswordLogin: true, allowSso: true },
        boards: DEFAULT_CONFIG.boards,
        boardServiceUserId: null,
        designServiceUserId: null,
        forgeOrigin: null,
        workspaceOrigin: null,
        workspaceServiceUserId: null,
      },
    });

    await user.click(screen.getByRole("button", { name: /sign in with sso/i }));

    await waitFor(() => {
      expect(openSpy).toHaveBeenCalled();
    });
    // The popup opens the authorize URL the data layer returned.
    expect(String(openSpy.mock.calls[0]?.[0])).toContain("authorize");
    openSpy.mockRestore();
  });

  it("renders only the SSO button (no password fields) when password login is off", () => {
    renderWithProviders(<LoginForm />, {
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
    expect(screen.getByRole("button", { name: /sign in with sso/i })).toBeInTheDocument();
    expect(screen.queryByLabelText(/^username$/i)).toBeNull();
    expect(screen.queryByLabelText(/^password$/i)).toBeNull();
    // The server field stays — SSO still needs a homeserver.
    expect(screen.getByLabelText(/server url/i)).toBeInTheDocument();
  });

  it("hides the SSO button when discovery says the server does NOT support SSO", async () => {
    const dataLayer = new InMemoryDataLayer({
      serverInfo: {
        url: "https://chat.agency.gov",
        supportsPassword: true,
        supportsSso: false,
        supportsSlidingSync: false,
        ssoIdentityProviders: [],
      },
    });
    renderWithProviders(<LoginForm />, {
      dataLayer,
      config: {
        homeserver: { defaultUrl: "https://chat.agency.gov", pinned: true },
        branding: { appName: "Chat" },
        features: { allowPasswordLogin: true, allowSso: true },
        boards: DEFAULT_CONFIG.boards,
        boardServiceUserId: null,
        designServiceUserId: null,
        forgeOrigin: null,
        workspaceOrigin: null,
        workspaceServiceUserId: null,
      },
    });
    // Discovery resolves → the config-allowed SSO button is gated off (the server can't serve it).
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /sign in with sso/i })).toBeNull();
    });
    // Password sign-in is untouched.
    expect(screen.getByRole("button", { name: /^sign in$/i })).toBeInTheDocument();
  });

  it("renders one button per discovered identity provider and targets it on click", async () => {
    const user = userEvent.setup();
    const popup = { closed: false, close: vi.fn(), focus: vi.fn() };
    const openSpy = vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    const dataLayer = new InMemoryDataLayer({
      serverInfo: {
        url: "https://chat.agency.gov",
        supportsPassword: true,
        supportsSso: true,
        supportsSlidingSync: false,
        ssoIdentityProviders: [
          { id: "oidc-keycloak", name: "Agency SSO" },
          { id: "oidc-okta", name: "Okta" },
        ],
      },
    });
    const startSpy = vi.spyOn(dataLayer, "loginSsoStart");
    renderWithProviders(<LoginForm />, {
      dataLayer,
      config: {
        homeserver: { defaultUrl: "https://chat.agency.gov", pinned: true },
        branding: { appName: "Chat" },
        features: { allowPasswordLogin: true, allowSso: true },
        boards: DEFAULT_CONFIG.boards,
        boardServiceUserId: null,
        designServiceUserId: null,
        forgeOrigin: null,
        workspaceOrigin: null,
        workspaceServiceUserId: null,
      },
    });
    // Discovery lists two IdPs → two provider buttons, no generic one.
    const keycloak = await screen.findByRole("button", { name: /continue with agency sso/i });
    expect(screen.getByRole("button", { name: /continue with okta/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /sign in with sso/i })).toBeNull();

    await user.click(keycloak);
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith("https://chat.agency.gov", "oidc-keycloak");
    });
    openSpy.mockRestore();
  });

  it("disables the password submit while an SSO sign-in is in flight (single-flight)", async () => {
    const user = userEvent.setup();
    const popup = { closed: false, close: vi.fn(), focus: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    renderWithProviders(<LoginForm />, {
      config: {
        homeserver: { defaultUrl: "https://chat.agency.gov", pinned: true },
        branding: { appName: "Chat" },
        features: { allowPasswordLogin: true, allowSso: true },
        boards: DEFAULT_CONFIG.boards,
        boardServiceUserId: null,
        designServiceUserId: null,
        forgeOrigin: null,
        workspaceOrigin: null,
        workspaceServiceUserId: null,
      },
    });

    // Start SSO; the popup stays open, so the SSO mutation stays pending.
    await user.click(screen.getByRole("button", { name: /sign in with sso/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^sign in$/i })).toBeDisabled();
    });

    // Cleanup: closing the popup settles the pending SSO mutation + its timers.
    popup.closed = true;
    await waitFor(
      () => {
        expect(screen.getByRole("button", { name: /sign in with sso/i })).not.toBeDisabled();
      },
      { timeout: 2000 },
    );
  });

  it("SSO-only: submitting the form starts SSO, not an empty password login", async () => {
    const popup = { closed: false, close: vi.fn(), focus: vi.fn() };
    const openSpy = vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    const dataLayer = new InMemoryDataLayer();
    const loginSpy = vi.spyOn(dataLayer, "loginPassword");
    renderWithProviders(<LoginForm />, {
      dataLayer,
      config: {
        homeserver: { defaultUrl: "https://chat.agency.gov", pinned: true },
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

    const form = screen.getByRole("button", { name: /sign in with sso/i }).closest("form");
    form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    await waitFor(() => {
      expect(openSpy).toHaveBeenCalled(); // SSO started
    });
    expect(loginSpy).not.toHaveBeenCalled(); // never a blind empty-credential login
    popup.closed = true;
  });
});

describe("LoginForm sign-up", () => {
  const fill = async (username: string, password: string, confirmation = password) => {
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Create an account" }));
    await user.type(screen.getByLabelText("Username"), username);
    await user.type(screen.getByLabelText("Password"), password);
    await user.type(screen.getByLabelText("Confirm password"), confirmation);
    await user.click(screen.getByRole("button", { name: "Create account" }));
  };

  it("creates the account and signs in", async () => {
    const dataLayer = new InMemoryDataLayer();
    const register = vi.spyOn(dataLayer, "registerAccount");
    renderWithProviders(<LoginForm />, { dataLayer });
    await fill("Alice", "long enough");
    await waitFor(async () => {
      expect((await dataLayer.currentSession())?.userId).toBe("@alice:localhost:8008");
    });
    expect(register).toHaveBeenCalledWith("http://localhost:8008", "alice", "long enough");
  });

  it.each([
    ["alice smith", "long enough", "long enough", /usernames can only use/i],
    ["alice", "long enough", "different one", /passwords don't match/i],
  ])("rejects %s / %s / %s before contacting the server", async (name, pw, again, message) => {
    const dataLayer = new InMemoryDataLayer();
    const register = vi.spyOn(dataLayer, "registerAccount");
    renderWithProviders(<LoginForm />, { dataLayer });
    await fill(name, pw, again);
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(register).not.toHaveBeenCalled();
  });

  it("says when the username is taken", async () => {
    const dataLayer = new InMemoryDataLayer();
    await dataLayer.registerAccount("http://localhost:8008", "alice", "long enough");
    renderWithProviders(<LoginForm />, { dataLayer });
    await fill("alice", "long enough");
    expect(await screen.findByRole("alert")).toHaveTextContent(/username is taken/i);
  });

  it("is hidden when the deployment turns sign-up off", () => {
    renderWithProviders(<LoginForm />, {
      config: {
        ...DEFAULT_CONFIG,
        features: { ...DEFAULT_CONFIG.features, allowSignUp: false },
      },
    });
    expect(screen.queryByRole("button", { name: "Create an account" })).toBeNull();
  });
});
