# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

delegated: static HTML, CSS and a little JavaScript in `site/`, published by GitHub Actions to GitHub Pages. Nothing to build, and any host can serve it.

## Users

Primary (confirmed by the owner): open-source contributors. Systems and security-minded developers who might read, test, break or extend the project.
Secondary: developers who run Claude Code with subagents for long sessions and want limits that hold.

## Product Purpose

lattice-anchor is a local broker between Claude Code and its tools. A policy file states what a session may use. Every subagent gets the same or less. It exists because limits written in a prompt can be forgotten or talked away. Success is a contributor who understands the mechanism, tries it, and tries to break it.

## Positioning

Permissions are tied to the agent's life: starting a subagent, compaction and stopping each change what the agent holds. No operation an agent can reach makes its permissions larger.

## Operating Context

Visitors arrive from GitHub or a shared link, usually at a desk, and judge the project by its code, tests and stated limits.

## Capabilities and Constraints

- Version 0.1, early. Linux and WSL only. Node 24 or later, Claude Code 2.1.295 or later. Built from source; not on npm.
- Governs files, Postgres, GitHub and custom MCP servers.
- Shell commands are off by default. `shell: allow-unsafe` removes the protection.
- Terms: policy, scope, handle, epoch, compaction, receipt, broker.
- Say "tamper-evident", never "tamper-proof".

## Brand Commitments

Name: lattice-anchor. Command: `lattice`. Line: "Permissions for coding agents that can only shrink." Plain, exact voice that states limits openly. No logo exists.

## Evidence on Hand

- README.md, docs/threat-model.md, docs/m0-findings.md, examples/.
- Live scenarios with real Claude Code and a scripted model: 20 of 20 runs each. 94 unit, contract and attack tests; 25 property tests, including 30,000 random cases for each of the two central rules.
- Not available, never to be invented: users, testimonials, stars, a real-model usability result, a live GitHub test.

## Product Principles

1. Permissions only shrink. Only the person can add.
2. When unsure, refuse.
3. State what is not protected as plainly as what is.
4. Show evidence, not adjectives.

## Accessibility & Inclusion

No standard set by the owner. Target WCAG 2.2 AA, full keyboard use and reduced motion.
