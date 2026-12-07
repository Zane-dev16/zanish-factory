# Planning Principles

Used for architecture-sized changes, migrations, rewrites, or ambiguous multi-module work. Skip entirely for small, clear tasks.

## 1. Explore Facts First, Grill Only Decisions
- Never ask the user facts you can inspect in the repo. Read relevant modules first and cite `path:line`.
- Walk down the decision tree **one crisp question at a time**, always offering your recommended option.
- Stop asking once the architecture is clear; state explicit assumptions for low-risk details.

## 2. Design Deep Modules & Real Seams
- Define the **module interfaces**, **data shapes**, and **seam placement** before listing tasks.
- Explicitly name **non-goals / out of scope**, **what stays**, **what gets deleted**, and **the riskiest unknown**.
- Keep domain terminology consistent (note glossary deltas or short inline ADRs for irreversible decisions).

## 3. Tracer-Bullet Sequencing
Break execution into thin, independently verifiable slices with explicit blocking edges:
1. **Slice 1 = thin end-to-end tracer bullet** proving the core path works live.
2. **Subsequent slices = edges, hardening, and cleanup**, each ending in a green check.
3. For each slice, state: files/modules touched, acceptance criteria, and the exact command that proves it.

## 4. Uniform Spec Outline
Keep written plans easy to scan without over-constraining architecture:
1. **Context & Facts** — verified repo references (`path:line`).
2. **Non-Goals / Out of Scope & Assumptions** — explicit boundaries and low-risk defaults.
3. **Interfaces, Shapes & Seams** — module contracts, what stays, what gets deleted, riskiest unknown, glossary deltas / inline ADRs.
4. **Tracer-Bullet Slices** — ordered slices with blocking edges, files/modules touched, acceptance criteria, and exact proof command.
