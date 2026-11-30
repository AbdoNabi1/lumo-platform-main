import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";
import type { TrackingSettingsDto, TrackingSettingsFormState } from "@/lib/tracking-settings-model";
import { CustomerPrivacyForm } from "./customer-privacy-form";

const saveAction =
  vi.fn<
    (previous: TrackingSettingsFormState, formData: FormData) => Promise<TrackingSettingsFormState>
  >();
vi.mock("@/app/settings/customer-privacy/actions", () => ({
  saveCustomerPrivacyAction: (previous: TrackingSettingsFormState, formData: FormData) =>
    saveAction(previous, formData),
}));

const copy = en.customerPrivacySettings;

function settings(overrides: Partial<TrackingSettingsDto> = {}): TrackingSettingsDto {
  return {
    consentPolicy: "notice_only",
    cookieNoticeEnabled: true,
    version: 0,
    updatedAt: null,
    ...overrides,
  };
}

function renderForm(
  value: TrackingSettingsDto = settings(),
  options: { canEdit?: boolean; t?: Dictionary } = {},
) {
  const view = (next: TrackingSettingsDto) => (
    <CustomerPrivacyForm settings={next} canEdit={options.canEdit ?? true} t={options.t ?? en} />
  );
  const result = render(view(value));
  return { ...result, update: (next: TrackingSettingsDto) => result.rerender(view(next)) };
}

const sw = () => screen.getByRole("switch", { name: copy.noticeLabel });
const saveButton = () => screen.getByRole("button", { name: copy.save });

beforeEach(() => {
  cleanup();
  saveAction
    .mockReset()
    .mockResolvedValue({ status: "success", settings: settings({ version: 1 }) });
});

describe("CustomerPrivacyForm", () => {
  it("shows the switch as saved, the consent policy as a read-only line, and nothing to choose a policy with", () => {
    expect.hasAssertions();
    renderForm(settings({ cookieNoticeEnabled: false }));

    expect(sw()).not.toBeChecked();
    expect(screen.getByText(copy.policyNoticeOnly)).toBeInTheDocument();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    expect(saveButton()).toBeDisabled();
  });

  it("does not expose opt_in or any internal name in the page", () => {
    expect.hasAssertions();
    renderForm(settings({ consentPolicy: "opt_in" }));

    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/opt[_ -]?in|notice_only|consent_policy|cookie_notice|tenant/i);
    expect(screen.getByText(copy.policyOther)).toBeInTheDocument();
    expect(screen.queryByText(copy.policyNoticeOnly)).toBeNull();
  });

  it("toggling enables Save and posts the loaded version, the policy as loaded and the new switch value", async () => {
    expect.hasAssertions();
    renderForm(settings({ version: 3 }));

    fireEvent.click(sw());
    expect(sw()).not.toBeChecked();
    expect(screen.getByText(copy.unsaved)).toBeInTheDocument();
    fireEvent.click(saveButton());

    await waitFor(() => expect(saveAction).toHaveBeenCalledTimes(1));
    const formData = saveAction.mock.calls[0]?.[1] as FormData;
    expect(formData.get("expectedVersion")).toBe("3");
    expect(formData.get("consentPolicy")).toBe("notice_only");
    expect(formData.has("cookieNoticeEnabled")).toBe(false);
  });

  it("posts on when the switch is turned on", async () => {
    expect.hasAssertions();
    renderForm(settings({ cookieNoticeEnabled: false }));
    fireEvent.click(sw());
    fireEvent.click(saveButton());

    await waitFor(() => expect(saveAction).toHaveBeenCalledTimes(1));
    const formData = saveAction.mock.calls[0]?.[1] as FormData;
    expect(formData.get("cookieNoticeEnabled")).toBe("on");
    expect(formData.get("expectedVersion")).toBe("0");
  });

  it("keeps an opt_in policy it loaded and posts it back unchanged", async () => {
    expect.hasAssertions();
    renderForm(settings({ consentPolicy: "opt_in", version: 2 }));
    fireEvent.click(sw());
    fireEvent.click(saveButton());

    await waitFor(() => expect(saveAction).toHaveBeenCalledTimes(1));
    expect((saveAction.mock.calls[0]?.[1] as FormData).get("consentPolicy")).toBe("opt_in");
  });

  it("says Saved after a save, with the new version held for the next one", async () => {
    expect.hasAssertions();
    renderForm(settings({ version: 0 }));
    fireEvent.click(sw());
    saveAction.mockResolvedValue({
      status: "success",
      settings: settings({ cookieNoticeEnabled: false, version: 1 }),
    });
    fireEvent.click(saveButton());

    expect(await screen.findByRole("status")).toHaveTextContent(copy.saved);
    expect(saveButton()).toBeDisabled();

    fireEvent.click(sw());
    fireEvent.click(saveButton());
    await waitFor(() => expect(saveAction).toHaveBeenCalledTimes(2));
    expect((saveAction.mock.calls[1]?.[1] as FormData).get("expectedVersion")).toBe("1");
  });

  it("shows the plain changed-by-someone-else message on a 409, as an alert", async () => {
    expect.hasAssertions();
    renderForm(settings({ version: 1 }));
    fireEvent.click(sw());
    saveAction.mockResolvedValue({ status: "error", message: copy.conflict, conflict: true });
    fireEvent.click(saveButton());

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(copy.conflict);
    expect(alert).toHaveTextContent(/changed by someone else/i);
  });

  it("takes the newer settings the page is refreshed with after a conflict (what was toggled is replaced)", async () => {
    expect.hasAssertions();
    const { update } = renderForm(settings({ version: 1, cookieNoticeEnabled: true }));
    fireEvent.click(sw());
    expect(sw()).not.toBeChecked();

    update(settings({ version: 2, cookieNoticeEnabled: true }));

    await waitFor(() => expect(sw()).toBeChecked());
    expect(saveButton()).toBeDisabled();
    fireEvent.click(sw());
    fireEvent.click(saveButton());
    await waitFor(() => expect(saveAction).toHaveBeenCalledTimes(1));
    expect((saveAction.mock.calls[0]?.[1] as FormData).get("expectedVersion")).toBe("2");
  });

  it("shows a refusal (no permission) as an alert", async () => {
    expect.hasAssertions();
    renderForm();
    fireEvent.click(sw());
    saveAction.mockResolvedValue({ status: "error", message: en.formErrors.forbidden });
    fireEvent.click(saveButton());

    expect(await screen.findByRole("alert")).toHaveTextContent(en.formErrors.forbidden);
  });

  it("keeps what was toggled after a refused save, so it can be saved again", async () => {
    expect.hasAssertions();
    renderForm(settings({ cookieNoticeEnabled: true }));
    fireEvent.click(sw());
    saveAction.mockResolvedValue({ status: "error", message: en.formErrors.unexpected });
    fireEvent.click(saveButton());

    await screen.findByRole("alert");
    expect((sw() as HTMLInputElement).checked).toBe(false);
    expect(saveButton()).toBeEnabled();
  });

  it("is read-only without permission: switch and Save disabled, a note says why, nothing can be sent", () => {
    expect.hasAssertions();
    renderForm(settings(), { canEdit: false });

    expect(sw()).toBeDisabled();
    expect(saveButton()).toBeDisabled();
    expect(screen.getByRole("note")).toHaveTextContent(copy.readOnly);
    fireEvent.click(saveButton());
    expect(saveAction).not.toHaveBeenCalled();
  });

  it("is keyboard reachable: the switch takes focus and a real submit button follows", () => {
    expect.hasAssertions();
    renderForm();
    sw().focus();
    expect(document.activeElement).toBe(sw());
    expect(saveButton()).toHaveAttribute("type", "submit");
  });

  it("reads in Arabic with no physical-side classes (RTL)", () => {
    expect.hasAssertions();
    const { container } = renderForm(settings(), { t: ar });
    const arCopy = ar.customerPrivacySettings;

    expect(screen.getByRole("switch", { name: arCopy.noticeLabel })).toBeInTheDocument();
    expect(screen.getByText(arCopy.policyNoticeOnly)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: arCopy.save })).toBeInTheDocument();
    const classes = Array.from(container.querySelectorAll("[class]"))
      .map((element) => element.getAttribute("class") ?? "")
      .join(" ")
      .split(/\s+/);
    expect(classes.filter((cls) => /(^|:)(ml|mr|pl|pr|left|right)-/.test(cls))).toEqual([]);
  });
});
