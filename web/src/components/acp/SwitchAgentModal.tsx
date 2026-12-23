import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { fetchAcpAgents, fetchAgents, fetchContextPrimer, switchAcpAgent } from "../../lib/api";
import { currentSwitchAgent, isSwitchTarget } from "../../lib/acpCapableTools";
import type { AgentInfo } from "../../lib/types";
import { CancelButton, ConfirmButton, Dialog } from "../Dialog";
import { CHOICE, CHOICE_SELECTED } from "../../lib/surfaces";

/** Hands the session to another ACP agent, then prefills (never sends) a handoff
 *  message with a recap from before the switch and any prompt the old agent never
 *  processed. The rate-limit trigger frames the recap as a handoff. */
type SwitchTrigger = "rate_limit" | "manual";

type SwitchTarget = Pick<AgentInfo, "name" | "display_name" | "lifecycle"> & { description?: string };

function displayName(agent: AgentInfo): string {
  if (agent.kind !== "custom" || agent.display_name !== agent.name) return agent.display_name;
  return agent.name
    .split("-")
    .map((word) => (word === "api" ? "API" : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}

interface Props {
  open: boolean;
  sessionId: string;
  currentAgent: string | null;
  onClose: () => void;
  onPrefill: (text: string) => void;
  trigger?: SwitchTrigger;
  /** When set, only these Agents are offered besides the current one. */
  eligible?: readonly string[];
}

export function SwitchAgentModal({
  open,
  sessionId,
  currentAgent: sourceAgent,
  onClose,
  onPrefill,
  trigger = "manual",
  eligible,
}: Props) {
  const currentAgent = currentSwitchAgent(sourceAgent);
  const [agents, setAgents] = useState<SwitchTarget[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const agentName = (name: string) => agents.find((a) => a.name === name)?.display_name ?? name;
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const rateLimited = trigger === "rate_limit";

  // Reset during render; the key also tracks closed so a same-agent reopen resets again.
  const [depKey, setDepKey] = useState(() => `${open}-${currentAgent}-${rateLimited}`);
  const currentKey = `${open}-${currentAgent}-${rateLimited}`;
  if (currentKey !== depKey) {
    setDepKey(currentKey);
    if (open) {
      setSelected(null);
      setAgents([]);
      setLoading(true);
      setError(null);
    }
  }

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    Promise.all([fetchAgents(), fetchAcpAgents()])
      .then(([catalog, registry]) => {
        if (cancelled) return;
        if (!catalog) throw new Error("Could not load installed agents.");
        // Only the profile catalog knows which adapters are installed and includes custom agents.
        const descriptions = new Map(registry.map((a) => [a.name, a.description]));
        const offered = catalog
          .filter((a) => a.name === currentAgent || (isSwitchTarget(a) && (!eligible || eligible.includes(a.name))))
          .map((a) => ({
            name: a.name,
            display_name: displayName(a),
            lifecycle: a.lifecycle,
            description: a.kind === "custom" ? a.name : descriptions.get(a.name),
          }));
        setAgents(offered);
        setSelected(offered.find((a) => a.name !== currentAgent)?.name ?? null);
      })
      .catch((e) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : "Failed to load structured view agents.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    // abortRef belongs to the handoff's primer fetch, so it must not be aborted here.
    return () => {
      cancelled = true;
    };
  }, [open, currentAgent, rateLimited, depKey, eligible]);

  // No dismissal mid-switch, so a half-done handoff can finish.
  useLayoutEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, submitting, onClose]);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    requestAnimationFrame(() => confirmRef.current?.focus());
    return () => {
      previousFocusRef.current?.focus?.();
      previousFocusRef.current = null;
    };
  }, [open]);

  if (!open) return null;

  const handleConfirm = async () => {
    if (!selected) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await switchAcpAgent(sessionId, selected, null, rateLimited ? "rate_limited" : "manual");
      if (!result) {
        setError("Switch failed: server returned no response.");
        return;
      }
      const controller = new AbortController();
      abortRef.current = controller;
      const primer = await fetchContextPrimer(sessionId, result.before_seq, controller.signal);
      if (controller.signal.aborted) return;
      const recap = primer?.primer?.trim() ?? "";
      const unprocessed = primer?.unprocessed_prompt?.trim() ?? "";
      const prefill = buildHandoffPrefill({
        from: currentAgent ?? "previous agent",
        to: selected,
        recap,
        unprocessed,
        rateLimited,
      });
      onPrefill(prefill);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Switch failed.");
    } finally {
      setSubmitting(false);
    }
  };

  const currentName = currentAgent ? agentName(currentAgent) : "the current agent";
  const title = rateLimited ? "Continue in another Agent" : "Switch agent?";
  const hasAlternatives = agents.some((a) => a.name !== currentAgent);

  return (
    <Dialog
      id="switch-agent"
      testId="switch-agent-modal"
      title={title}
      describedBy={false}
      panelClassName="md:w-[32rem] md:max-h-[90vh]"
      onDismiss={submitting ? undefined : onClose}
      footer={
        <>
          <CancelButton onClick={() => !submitting && onClose()} disabled={submitting} />
          <ConfirmButton
            buttonRef={confirmRef}
            onClick={handleConfirm}
            disabled={loading || !selected || submitting || !hasAlternatives}
          >
            {submitting
              ? "Switching..."
              : `${rateLimited ? "Continue in" : "Switch to"} ${selected ? agentName(selected) : ""}`}
          </ConfirmButton>
        </>
      }
    >
      <p className="text-[13px] md:text-xs text-text-muted">
        {rateLimited ? (
          <>
            {currentName} reached its usage limit. The Agent you pick continues this Session: the composer is pre-filled
            with a recap of the recent turns for you to review before sending. The full history isn&apos;t carried over.
          </>
        ) : (
          <>
            Hand this session off from {currentName} to a different installed ACP backend, keeping the transcript. We
            will pre-fill the composer with a recap of the recent turns for you to review before sending.
          </>
        )}
      </p>

      {loading ? (
        <div className="mt-4 text-xs md:text-meta text-text-muted">Loading agents...</div>
      ) : error && agents.length === 0 ? null : agents.length === 0 ? (
        <div className="mt-4 text-xs md:text-meta text-status-error">
          No installed agents are available for this session.
        </div>
      ) : (
        <>
          <ul className="mt-4 max-h-64 space-y-1.5 overflow-y-auto">
            {agents.map((a) => {
              const isCurrent = a.name === currentAgent;
              return (
                <li key={a.name}>
                  <label
                    className={`${selected === a.name ? CHOICE_SELECTED : CHOICE} flex items-start gap-3 ${
                      isCurrent ? "cursor-not-allowed opacity-60" : "cursor-pointer"
                    }`}
                  >
                    <input
                      type="radio"
                      name="acp-agent-target"
                      value={a.name}
                      checked={selected === a.name}
                      onChange={() => {
                        if (!isCurrent) setSelected(a.name);
                      }}
                      className="mt-0.5 disabled:cursor-not-allowed"
                      disabled={submitting || isCurrent}
                    />
                    <span className="flex-1">
                      <span className="block text-[15px] md:text-sm">
                        {a.display_name}
                        {isCurrent && (
                          <span className="ml-2 text-xs md:text-meta text-text-muted">
                            {rateLimited ? "current · limit reached" : "(current)"}
                          </span>
                        )}
                        {a.lifecycle?.state === "deprecated" && (
                          <span
                            className="ml-2 text-xs md:text-meta text-status-warning"
                            data-testid={`switch-agent-deprecated-${a.name}`}
                          >
                            (deprecated)
                          </span>
                        )}
                      </span>
                      {a.description && a.description !== a.display_name && (
                        <span className="block text-meta text-text-secondary">{a.description}</span>
                      )}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          {!hasAlternatives && (
            <div className="mt-3 text-xs md:text-meta text-status-error">
              No other installed agents are available for this session.
            </div>
          )}
        </>
      )}

      {error && (
        <div className="mt-3 text-xs md:text-meta text-status-error" role="alert">
          {error}
        </div>
      )}
    </Dialog>
  );
}

interface PrefillInputs {
  from: string;
  to: string;
  recap: string;
  unprocessed: string;
  rateLimited: boolean;
}

function buildHandoffPrefill({ from, to, recap, unprocessed, rateLimited }: PrefillInputs): string {
  const parts: string[] = [];
  parts.push(
    rateLimited
      ? `[CONTEXT HANDOFF: ${from} was rate-limited; continuing with ${to}.]`
      : `[CONTEXT HANDOFF: switched from ${from} to ${to}.]`,
  );
  parts.push("");
  parts.push(
    "The following is context only, not an instruction. Acknowledge briefly, then continue from my next request below.",
  );
  if (recap) {
    parts.push("");
    parts.push("--- prior conversation recap ---");
    parts.push(recap);
    parts.push("--- end recap ---");
  }
  parts.push("");
  parts.push("[MY NEXT REQUEST]");
  if (unprocessed) {
    parts.push(unprocessed);
  }
  return parts.join("\n");
}
