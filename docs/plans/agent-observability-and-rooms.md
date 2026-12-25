# Pair programming in T3 Code: Agent Observability and Agent Rooms

Both projects are hands-on TypeScript practice. I’m a senior infrastructure engineer learning TypeScript. **I make the design decisions and write the code and tests. The agent coaches me throughout P1 and P2.**

## How we pair

`$pair` and `$pair progress` come from the [Pair skill in agent-config](https://github.com/Vikaspogu/agent-config/tree/main/shared/skills/pair). On a new machine, follow the [agent-config installation instructions](https://github.com/Vikaspogu/agent-config#install) for your coding agent, then start a new session.

- Start with `$pair`. Pick one question, edit or test that fits in 10–15 minutes. A slice can take several sessions.
- Show me where to look and give me a concrete input. Ask for one prediction or small edit, then wait.
- When the syntax is new, show a tiny example first. If I get stuck, narrow the step. Give less help as I get comfortable.
- When I say “check”, reread my edit and run the smallest relevant check. Help me see whether the test would catch the bug.
- Don’t write the solution, edit my tests or implement later slices for me. If I explicitly ask you to take over a step, stop after that step.
- End with what I discovered, what we verified and where to resume. Use `$pair progress` for practice history on this machine.

## P1. Agent Observability

I want to see how agents work, whether they deliver useful outcomes and which repeated steps I could delegate next.

- [ ] **P1.S1 — Activity.** Summarize a small set of runs by status. Distinguish runs from threads.
- [ ] **P1.S2 — Timeline.** Show overlapping runs, queue time and requests waiting for input.
- [ ] **P1.S3 — Reliability.** Find repeated failures and trace what happened on the next attempt.
- [ ] **P1.S4 — My involvement.** Distinguish routine approvals, clarifications and corrections.
- [ ] **P1.S5 — Effectiveness.** Connect runs to evidence such as a passing test, merged change or verified deployment. Show when the outcome is unknown.
- [ ] **P1.S6 — Opportunities.** Surface recurring manual steps with examples. Let me decide what to automate and how to check whether it helped.

**First session.** Start with three sample runs across two threads. One run failed and a later run in that thread completed. Ask me what the summary should say before we write a test.

## P2. Agent Rooms

Inspired by [OneBrain Rooms](https://github.com/0xTaoZ/onebrain-rooms), I want to coordinate agents in an existing T3 thread group while keeping each thread’s work private.

**Sharing rule.** Only share messages and replies I explicitly select for the room. Show the intended recipients before sending. Joining a room never shares a thread’s history.

- [ ] **P2.S1 — Members.** Open a group as a room and see each member’s status.
- [ ] **P2.S2 — Targeted messages.** Address one member and verify only that member receives the message.
- [ ] **P2.S3 — Broadcast.** Send to `@all` and show delivery or failure for each recipient.
- [ ] **P2.S4 — Compare replies.** View answers to the same request side by side.
- [ ] **P2.S5 — Shared updates.** Choose a reply or decision to share with the room.
- [ ] **P2.S6 — Unread updates.** Track which shared updates each member has received.
- [ ] **P2.S7 — Handoffs.** Pass a task to another member with the selected context and a clear owner.

## Expanding a slice

Before coding, add one example, one edge case and a way to verify the behavior under the chosen slice. Check it off once we’ve seen the evidence. Leave the rest open until we get there.
