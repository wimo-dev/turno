"use client";

import { AGENT_OF, ARROW_OF } from "./data";
import { useLanding } from "./state";

/*
 * The identity of the dial and the agent of the demo, as text, for the drawings of the server
 * sections below the hero (the agent's cursor label, the live view's chips).
 */

export function AgentName() {
  const { identity } = useLanding();
  return <>{AGENT_OF[identity]}</>;
}

/** The agent's name as its arrow carries it in the page (the short one). */
export function ArrowName() {
  const { identity } = useLanding();
  return <>{ARROW_OF[identity]}</>;
}

export function IdentityName() {
  const { identity } = useLanding();
  return <>{identity}</>;
}
