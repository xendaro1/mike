import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ToastViewportUI, clearToasts } from "@mike/ui";
import { MikeApiError, type Org } from "@/app/lib/mikeApi";
import { subscribePlaybookRunChanges } from "@/app/lib/playbookRunActivity";
import { subscribeProjectChanges } from "@/app/lib/projectChanges";
import { subscribeTabularReviewChanges } from "@/app/lib/tabularReviewChanges";
import { OrganizationPrivacyData } from "./OrganizationPrivacyData";

// The Privacy & Data section of an organization's settings. What this pins:
//
//   - it is an owner's alone; anyone else is told why and shown the way back
//   - each delete names what goes, for every member, and suggests exporting
//   - nothing is deleted until it is confirmed, and a sensitive action asks
//     for a second factor first
//   - the sidebar's History follows every delete, even one that failed partway
//   - a failure says what the server said, and Retry asks again

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  org: null as Org | null,
  deleteOrgData: vi.fn(),
  needsMfaVerification: vi.fn(async () => false),
  loadChats: vi.fn(async () => {}),
  setCurrentChatId: vi.fn(),
  setOrg: vi.fn(),
  refreshOrganizations: vi.fn(async () => {}),
  setOrgMemberDataPolicy: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push }),
}));
vi.mock("@/app/contexts/ChatHistoryContext", () => ({
  useChatHistoryContext: () => ({
    loadChats: mocks.loadChats,
    setCurrentChatId: mocks.setCurrentChatId,
  }),
}));
vi.mock("./OrganizationSettingsShell", () => ({
  organizationSettingsHref: (orgId: string, section?: string) =>
    `/organizations/${orgId}/settings${section ? `/${section}` : ""}`,
  useOrganizationSettings: () => ({
    orgId: "org-1",
    org: mocks.org,
    setOrg: mocks.setOrg,
  }),
}));
vi.mock("@/app/contexts/WorkspaceContext", () => ({
  useWorkspace: () => ({ refreshOrganizations: mocks.refreshOrganizations }),
}));
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
  deleteOrgData: mocks.deleteOrgData,
  setOrgMemberDataPolicy: mocks.setOrgMemberDataPolicy,
}));
vi.mock("@/app/components/popups/MfaVerificationPopup", () => ({
  MfaVerificationPopup: ({
    open,
    onVerified,
  }: {
    open: boolean;
    onVerified: () => void;
  }) =>
    open ? (
      <button type="button" onClick={onVerified}>
        Verify MFA
      </button>
    ) : null,
  needsMfaVerification: mocks.needsMfaVerification,
}));

const orgAs = (role: Org["role"]): Org =>
  ({
    id: "org-1",
    name: "Elite Law LLP",
    created_by: "someone",
    role,
    member_count: 4,
  }) as Org;

beforeEach(() => {
  vi.clearAllMocks();
  clearToasts();
  mocks.org = orgAs("owner");
  mocks.deleteOrgData.mockResolvedValue(undefined);
});

const confirmDelete = async (
  user: ReturnType<typeof userEvent.setup>,
  label: string,
) => {
  await user.click(screen.getByRole("button", { name: label }));
  await user.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }),
  );
};

describe("who may use it", () => {
  it("offers an owner every delete", () => {
    render(<OrganizationPrivacyData />);
    const labels = [
      "Delete all chats",
      "Delete all projects",
      "Delete all library files",
      "Delete all tabular reviews",
      "Delete all playbooks",
      "Delete all skills",
      "Delete all memory",
    ];
    // In the same order as a person's own Privacy & Data page.
    expect(
      screen
        .getAllByRole("button", { name: /^Delete all / })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(labels);
    for (const label of labels) {
      expect(screen.getByRole("button", { name: label })).toBeEnabled();
    }
  });

  it.each(["admin", "member"] as const)(
    "turns an %s away, with a way back",
    async (role) => {
      mocks.org = orgAs(role);
      const user = userEvent.setup();
      render(<OrganizationPrivacyData />);

      expect(
        screen.getByText("Only this organization's owners can manage its data."),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Delete all projects" }),
      ).not.toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Back to General" }));
      expect(mocks.push).toHaveBeenCalledWith("/organizations/org-1/settings/general");
    },
  );

  it("leads an owner to the departed members' work on the Members page", async () => {
    const user = userEvent.setup();
    render(<OrganizationPrivacyData />);

    await user.click(
      screen.getByRole("button", { name: "Review departed members" }),
    );
    expect(mocks.push).toHaveBeenCalledWith(
      "/organizations/org-1/settings/members?view=departed",
    );
  });

  it("keeps the deletes disabled until the caller's role is known", () => {
    mocks.org = null;
    render(<OrganizationPrivacyData />);
    expect(
      screen.getByRole("button", { name: "Delete all projects" }),
    ).toBeDisabled();
  });
});

describe("deleting organization data", () => {
  it.each([
    ["Delete all chats", "chats"],
    ["Delete all tabular reviews", "tabular-reviews"],
    ["Delete all projects", "projects"],
    ["Delete all library files", "library"],
    ["Delete all playbooks", "playbooks"],
    ["Delete all skills", "skills"],
    ["Delete all memory", "memories"],
  ])("%s deletes that kind once confirmed", async (label, kind) => {
    const user = userEvent.setup();
    render(<OrganizationPrivacyData />);

    await user.click(screen.getByRole("button", { name: label }));
    expect(mocks.deleteOrgData).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "This action cannot be undone.",
    );

    await user.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() =>
      expect(mocks.deleteOrgData).toHaveBeenCalledExactlyOnceWith("org-1", kind),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });

  it("says the delete reaches every member and suggests exporting first", async () => {
    const user = userEvent.setup();
    render(<OrganizationPrivacyData />);

    await user.click(screen.getByRole("button", { name: "Delete all projects" }));

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("for every member");
    expect(dialog).toHaveTextContent(
      "Consider exporting anything you need to keep first.",
    );
  });

  it("reloads chat history after chats are deleted", async () => {
    const user = userEvent.setup();
    render(<OrganizationPrivacyData />);

    await confirmDelete(user, "Delete all chats");

    await waitFor(() => expect(mocks.loadChats).toHaveBeenCalledTimes(1));
    expect(mocks.setCurrentChatId).toHaveBeenCalledWith(null);
  });

  it("asks for a second factor first, then deletes", async () => {
    const user = userEvent.setup();
    mocks.needsMfaVerification.mockResolvedValueOnce(true);
    render(<OrganizationPrivacyData />);

    await confirmDelete(user, "Delete all projects");
    expect(mocks.deleteOrgData).not.toHaveBeenCalled();

    await user.click(await screen.findByRole("button", { name: "Verify MFA" }));
    await waitFor(() =>
      expect(mocks.deleteOrgData).toHaveBeenCalledExactlyOnceWith(
        "org-1",
        "projects",
      ),
    );
  });

  describe("lists elsewhere in the app", () => {
    const reviews = vi.fn();
    const runs = vi.fn();
    const projects = vi.fn();
    let stops: (() => void)[] = [];

    beforeEach(() => {
      stops = [
        subscribeTabularReviewChanges(reviews),
        subscribePlaybookRunChanges(runs),
        subscribeProjectChanges(projects),
      ];
    });
    afterEach(() => stops.forEach((stop) => stop()));

    it.each(["Delete all tabular reviews", "Delete all projects"])(
      "refreshes tabular reviews after %s",
      async (label) => {
        const user = userEvent.setup();
        render(<OrganizationPrivacyData />);

        await confirmDelete(user, label);

        await waitFor(() => expect(reviews).toHaveBeenCalledTimes(1));
        expect(runs).not.toHaveBeenCalled();
      },
    );

    it("refreshes playbook runs after the playbooks are deleted", async () => {
      const user = userEvent.setup();
      render(<OrganizationPrivacyData />);

      await confirmDelete(user, "Delete all playbooks");

      await waitFor(() => expect(runs).toHaveBeenCalledTimes(1));
      expect(reviews).not.toHaveBeenCalled();
    });

    // The server deletes in batches, so a failure can leave some of it gone.
    it.each([
      ["Delete all chats", []],
      ["Delete all tabular reviews", [reviews]],
      ["Delete all projects", [reviews, projects]],
      ["Delete all playbooks", [runs]],
      ["Delete all skills", []],
    ])("refreshes what %s may have changed when it fails", async (label, changed) => {
      const user = userEvent.setup();
      mocks.deleteOrgData.mockRejectedValue(
        new MikeApiError({ message: "relation boom", status: 500 }),
      );
      render(
        <>
          <OrganizationPrivacyData />
          <ToastViewportUI />
        </>,
      );

      await confirmDelete(user, label);
      await screen.findByRole("alert");

      for (const listener of [reviews, runs, projects])
        expect(listener).toHaveBeenCalledTimes(changed.includes(listener) ? 1 : 0);
      const chatsMayBeGone = /chats|projects/.test(label);
      expect(mocks.loadChats).toHaveBeenCalledTimes(chatsMayBeGone ? 1 : 0);
      expect(mocks.setCurrentChatId).toHaveBeenCalledTimes(chatsMayBeGone ? 1 : 0);
    });
  });

  describe("when a delete fails", () => {
    const renderWithNotices = () =>
      render(
        <>
          <OrganizationPrivacyData />
          <ToastViewportUI />
        </>,
      );

    it("says what could not be deleted, without internal wording", async () => {
      const user = userEvent.setup();
      mocks.deleteOrgData.mockRejectedValue(
        new MikeApiError({ message: "relation boom", status: 500 }),
      );
      renderWithNotices();

      await confirmDelete(user, "Delete all tabular reviews");

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Couldn't delete the organization's tabular reviews",
      );
      expect(screen.queryByText(/relation boom/)).not.toBeInTheDocument();
    });

    it("shows the reason the server gave for refusing", async () => {
      const user = userEvent.setup();
      mocks.deleteOrgData.mockRejectedValue(
        new MikeApiError({
          message: "Only an organization owner can do that.",
          status: 403,
          code: "owner_required",
        }),
      );
      renderWithNotices();

      await confirmDelete(user, "Delete all projects");

      expect(
        await screen.findByText("Only an organization owner can do that."),
      ).toBeInTheDocument();
      expect(
        screen.queryByText("Failed to delete data. Please try again."),
      ).not.toBeInTheDocument();
    });

    it("asks for confirmation again when Retry is pressed", async () => {
      const user = userEvent.setup();
      mocks.deleteOrgData.mockRejectedValue(
        new MikeApiError({ message: "relation boom", status: 500 }),
      );
      renderWithNotices();

      await confirmDelete(user, "Delete all playbooks");
      await user.click(await screen.findByRole("button", { name: "Retry" }));

      expect(await screen.findByRole("dialog")).toHaveTextContent(
        "Delete all organization playbooks?",
      );
      expect(mocks.deleteOrgData).toHaveBeenCalledTimes(1);
    });

    it("asks for a second factor, not a retry, when the server wants one", async () => {
      const user = userEvent.setup();
      mocks.deleteOrgData.mockRejectedValueOnce(
        new MikeApiError({
          message: "MFA required",
          status: 403,
          code: "mfa_verification_required",
        }),
      );
      renderWithNotices();

      await confirmDelete(user, "Delete all chats");

      await user.click(await screen.findByRole("button", { name: "Verify MFA" }));
      await waitFor(() => expect(mocks.deleteOrgData).toHaveBeenCalledTimes(2));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });
});

// Whether members may export, and bulk-delete, their own work: off until an
// owner allows it.
describe("OrganizationPrivacyData member data policy", () => {
  it("starts with both off", () => {
    render(<OrganizationPrivacyData />);

    expect(
      screen.getByRole("switch", { name: "Let members export their data" }),
    ).toHaveAttribute("aria-checked", "false");
    expect(
      screen.getByRole("switch", { name: "Let members delete their data in bulk" }),
    ).toHaveAttribute("aria-checked", "false");
  });

  it("saves one change, keeping the other setting, and refreshes the organizations", async () => {
    const user = userEvent.setup();
    mocks.org = { ...orgAs("owner"), allow_member_deletes: true };
    mocks.setOrgMemberDataPolicy.mockResolvedValue({
      allow_member_exports: true,
      allow_member_deletes: true,
    });
    render(<OrganizationPrivacyData />);

    await user.click(
      screen.getByRole("switch", { name: "Let members export their data" }),
    );

    await waitFor(() =>
      expect(mocks.setOrgMemberDataPolicy).toHaveBeenCalledWith("org-1", {
        allow_member_exports: true,
        allow_member_deletes: true,
      }),
    );
    expect(mocks.setOrg).toHaveBeenCalledWith(
      expect.objectContaining({ allow_member_exports: true }),
    );
    expect(mocks.refreshOrganizations).toHaveBeenCalled();
  });

  it("asks for a second factor and then sends the same change again", async () => {
    const user = userEvent.setup();
    mocks.setOrgMemberDataPolicy
      .mockRejectedValueOnce(
        new MikeApiError({
          message: "MFA required",
          status: 403,
          code: "mfa_verification_required",
        }),
      )
      .mockResolvedValueOnce({
        allow_member_exports: false,
        allow_member_deletes: true,
      });
    render(<OrganizationPrivacyData />);

    await user.click(
      screen.getByRole("switch", { name: "Let members delete their data in bulk" }),
    );
    await user.click(await screen.findByRole("button", { name: "Verify MFA" }));

    await waitFor(() =>
      expect(mocks.setOrgMemberDataPolicy).toHaveBeenCalledTimes(2),
    );
    expect(mocks.setOrgMemberDataPolicy).toHaveBeenLastCalledWith("org-1", {
      allow_member_exports: false,
      allow_member_deletes: true,
    });
  });

  it("is not shown to an admin", () => {
    mocks.org = orgAs("admin");
    render(<OrganizationPrivacyData />);
    expect(screen.queryByRole("switch")).toBeNull();
  });
});
