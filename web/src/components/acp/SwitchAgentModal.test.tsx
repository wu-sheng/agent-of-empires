// @vitest-environment jsdom
//
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import type { AgentInfo } from "../../lib/types";
import { SwitchAgentModal } from "./SwitchAgentModal";

vi.mock("../../lib/api", () => ({
  fetchAgents: vi.fn(),
  fetchAcpAgents: vi.fn(),
  switchAcpAgent: vi.fn(),
  fetchContextPrimer: vi.fn(),
}));

import { fetchAcpAgents, fetchAgents, fetchContextPrimer, switchAcpAgent } from "../../lib/api";

const mockFetchAgents = vi.mocked(fetchAgents);
function agent(name: string, overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    name,
    kind: "builtin",
    binary: name,
    host_only: false,
    installed: true,
    install_hint: "",
    acp_capable: true,
    acp_installed: true,
    display_name: { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", gemini: "Gemini CLI" }[name] ?? name,
    ...overrides,
  };
}
const mockSwitch = vi.mocked(switchAcpAgent);
const mockPrimer = vi.mocked(fetchContextPrimer);

beforeEach(() => {
  vi.clearAllMocks();
  const deprecated = { state: "deprecated", since: "2026-06-18", note: "deprecated", replacement: null } as const;
  mockFetchAgents.mockResolvedValue([
    agent("claude"),
    agent("codex"),
    agent("opencode"),
    agent("gemini", { lifecycle: deprecated }),
    agent("legacy", { lifecycle: deprecated }),
  ]);
  vi.mocked(fetchAcpAgents).mockResolvedValue([
    { name: "aoe-agent", description: "Bundled agent", command: "aoe-agent" },
    { name: "claude", description: "Claude (Sonnet)", command: "claude-agent-acp" },
    { name: "claude-code", description: "Legacy alias for Claude", command: "claude-agent-acp" },
    { name: "codex", description: "OpenAI Codex", command: "codex-acp" },
    { name: "opencode", description: "OpenCode", command: "opencode-acp" },
    { name: "legacy", description: "Legacy backend", command: "legacy-acp" },
  ]);
  mockSwitch.mockResolvedValue({
    session_id: "s-1",
    agent: "codex",
    before_seq: 41,
    switch_seq: 42,
    status: "switched",
  });
  mockPrimer.mockResolvedValue({
    primer: "user: hi\nagent: hello",
    included_event_count: 2,
    included_turn_count: 1,
    truncated: false,
    max_chars: 4_000,
    unprocessed_prompt: "deploy the thing",
  });
});

afterEach(() => {
  cleanup();
});

function mount(props?: Partial<React.ComponentProps<typeof SwitchAgentModal>>) {
  const onClose = vi.fn();
  const onPrefill = vi.fn();
  const utils = render(
    <SwitchAgentModal
      open
      sessionId="s-1"
      currentAgent="claude"
      onClose={onClose}
      onPrefill={onPrefill}
      trigger="rate_limit"
      {...props}
    />,
  );
  return { onClose, onPrefill, ...utils };
}

describe("SwitchAgentModal (rate_limit)", () => {
  it("shows the current agent grayed out and disabled, preselecting a switchable target", async () => {
    const { container, findByText } = mount();
    await findByText(/Continue in Codex/);
    // The current agent stays visible for context, marked and disabled.
    await findByText("current · limit reached");
    const radios = Array.from(container.querySelectorAll<HTMLInputElement>("input[name=acp-agent-target]"));
    const byValue = Object.fromEntries(radios.map((r) => [r.value, r] as const));
    expect(Object.keys(byValue)).toEqual(expect.arrayContaining(["claude", "codex", "opencode"]));
    expect(byValue.claude?.disabled).toBe(true);
    expect(byValue.codex?.disabled).toBe(false);
    expect(byValue.opencode?.disabled).toBe(false);
    // Default selection is a switchable target, never the current agent.
    const checked = radios.find((r) => r.checked);
    expect(checked?.value).toBe("codex");
  });

  it.each([
    ["rate_limit", "Continue in OpenCode"],
    ["manual", "Switch to OpenCode"],
  ] as const)("%s preselects the first listed other agent", async (trigger, label) => {
    mockFetchAgents.mockResolvedValue([agent("claude"), agent("opencode"), agent("codex")]);
    const { findByText } = mount({ trigger });
    await findByText(label);
  });

  it("offers only eligible agents besides the current one", async () => {
    const { container, findByText } = mount({ eligible: ["gemini", "legacy"] });
    await findByText("Continue in Gemini CLI");
    const radios = Array.from(container.querySelectorAll<HTMLInputElement>("input[name=acp-agent-target]"));
    expect(radios.map((r) => r.value)).toEqual(["claude", "gemini", "legacy"]);
  });

  it("hands off via switchAcpAgent + fetchContextPrimer and prefills", async () => {
    const { findByText, onPrefill, onClose } = mount();
    const confirm = await findByText(/Continue in Codex/);
    fireEvent.click(confirm);
    await waitFor(() => expect(mockSwitch).toHaveBeenCalledTimes(1));
    // reason "rate_limited" so the transcript divider reads correctly.
    expect(mockSwitch).toHaveBeenCalledWith("s-1", "codex", null, "rate_limited");
    await waitFor(() => expect(mockPrimer).toHaveBeenCalledTimes(1));
    // Primer must be invoked with before_seq from the switch response
    // (41), not switch_seq, so the recap excludes the AgentSwitched
    // event itself.
    expect(mockPrimer.mock.calls[0]?.[1]).toBe(41);

    await waitFor(() => expect(onPrefill).toHaveBeenCalledTimes(1));
    const prefilled = onPrefill.mock.calls[0]?.[0] as string;
    expect(prefilled).toContain("CONTEXT HANDOFF");
    expect(prefilled).toContain("rate-limited");
    expect(prefilled).toContain("claude");
    expect(prefilled).toContain("codex");
    expect(prefilled).toContain("user: hi");
    expect(prefilled).toContain("deploy the thing");
    expect(prefilled.indexOf("user: hi")).toBeLessThan(prefilled.indexOf("deploy the thing"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on Cancel or Escape without dispatching a switch", async () => {
    const { findByText, onClose } = mount();
    await findByText(/Continue in Codex/);
    fireEvent.click(await findByText("Cancel"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(mockSwitch).not.toHaveBeenCalled();
    expect(mockPrimer).not.toHaveBeenCalled();
  });

  it.each([
    ["a rejection", () => mockSwitch.mockRejectedValue(new Error("boom")), /boom/],
    // The api helper returns null on 4xx/5xx without throwing.
    ["a null response", () => mockSwitch.mockResolvedValue(null), /server returned no response/i],
  ])("surfaces a switch failure (%s) and keeps the modal open", async (_label, arrange, message) => {
    arrange();
    const { findByText, onPrefill, onClose } = mount();
    fireEvent.click(await findByText(/Continue in Codex/));
    await findByText(message);
    expect(mockPrimer).not.toHaveBeenCalled();
    expect(onPrefill).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("surfaces an unavailable catalog in the modal error slot", async () => {
    mockFetchAgents.mockResolvedValue(null);
    const { findByText, onPrefill } = mount();
    const alert = await findByText(/Could not load installed agents/);
    expect(alert.textContent).toMatch(/Could not load installed agents/);
    expect(mockSwitch).not.toHaveBeenCalled();
    expect(onPrefill).not.toHaveBeenCalled();
  });

  it("disables confirmation when only the current agent is available", async () => {
    mockFetchAgents.mockResolvedValue([agent("claude")]);
    const { container, findByText } = mount();
    // Current agent still renders (disabled) even with no switch targets.
    await findByText("current · limit reached");
    await findByText(/No other installed agents are available/i);
    const claude = container.querySelector<HTMLInputElement>("input[name=acp-agent-target][value=claude]");
    expect(claude?.disabled).toBe(true);
    // Nothing to switch to, so confirm stays disabled.
    const confirm = Array.from(container.querySelectorAll("button")).find((b) =>
      /Continue in/.test(b.textContent ?? ""),
    );
    expect(confirm?.disabled).toBe(true);
  });
  it("marks deprecated registry targets next to their name", async () => {
    // The label comes from the endpoint's lifecycle field, so a rate-limit
    // handoff never silently steers into a deprecated backend.
    const { findByTestId } = mount();
    const geminiBadge = await findByTestId("switch-agent-deprecated-gemini");
    expect(geminiBadge.parentElement?.textContent).toContain("Gemini CLI");
    expect(await findByTestId("switch-agent-deprecated-legacy")).not.toBeNull();
    expect(screen.queryByTestId("switch-agent-deprecated-claude")).toBeNull();
    expect(screen.queryByTestId("switch-agent-deprecated-codex")).toBeNull();
    expect(screen.queryByTestId("switch-agent-deprecated-opencode")).toBeNull();
    // The deprecation label is additive; a description that only repeats the name is dropped.
    for (const text of ["Claude (Sonnet)", "OpenAI Codex", "Legacy backend", "OpenCode"]) {
      expect(screen.getByText(text)).not.toBeNull();
    }
  });
});

describe("SwitchAgentModal (manual)", () => {
  it("offers installed custom adapters and sends their real ID, excluding aliases and unavailable backends", async () => {
    mockFetchAgents.mockResolvedValue([
      agent("claude"),
      agent("kiro-opus", { kind: "custom" }),
      agent("codex", { acp_installed: false }),
      agent("opencode", { acp_allowed: false }),
      agent("terminal", { acp_capable: false }),
      agent("missing", { installed: false }),
    ]);
    const { findByText } = mount({ trigger: "manual", currentAgent: "claude-code" });
    const confirm = await findByText("Switch to Kiro Opus");
    expect(
      screen.getAllByRole("radio").map((r) => [(r as HTMLInputElement).value, (r as HTMLInputElement).disabled]),
    ).toEqual([
      ["claude", true],
      ["kiro-opus", false],
    ]);
    expect(screen.getByText(/Hand this session off from Claude Code/)).toBeTruthy();
    fireEvent.click(confirm);
    await waitFor(() => expect(mockSwitch).toHaveBeenCalledWith("s-1", "kiro-opus", null, "manual"));
  });

  it("shows the current Kiro profile separately from an installed bundled agent", async () => {
    mockFetchAgents.mockResolvedValue([
      agent("kiro-opus", { kind: "custom" }),
      agent("aoe-agent", { structured_only: true }),
    ]);
    const { findByText } = mount({ trigger: "manual", currentAgent: "kiro-opus" });
    await findByText("Switch to aoe-agent");
    expect(screen.getByText(/Hand this session off from Kiro Opus/)).toBeTruthy();
    expect((screen.getByRole("radio", { name: /Kiro Opus/ }) as HTMLInputElement).disabled).toBe(true);
  });

  it("uses 'Switch to' copy, records reason 'manual', and frames the recap as a plain switch", async () => {
    const { findByText, queryByText, onPrefill } = mount({ trigger: "manual" });
    const confirm = await findByText(/Switch to Codex/);
    expect(queryByText(/Continue in/)).toBeNull();
    fireEvent.click(confirm);
    await waitFor(() => expect(mockSwitch).toHaveBeenCalledTimes(1));
    expect(mockSwitch).toHaveBeenCalledWith("s-1", "codex", null, "manual");
    await waitFor(() => expect(onPrefill).toHaveBeenCalledTimes(1));
    const prefilled = onPrefill.mock.calls[0]?.[0] as string;
    expect(prefilled).toContain("switched from claude to codex");
    expect(prefilled).not.toContain("rate-limited");
  });
});
