---
name: lattice-anchor
description: A bold yellow order diagram where every line leads to less.
colors:
  cover-yellow: "#ffcf1f"
  ink: "#2a1038"
  paper: "#ffffff"
  permission-src: "#f0502d"
  permission-docs: "#ffffff"
  permission-orders: "#1f8f7a"
typography:
  display:
    fontFamily: "Familjen Grotesk, Segoe UI, sans-serif"
    fontSize: "clamp(2.6rem, 5.1vw, 4.9rem)"
    fontWeight: 700
    lineHeight: 0.98
    letterSpacing: "-0.035em"
  headline:
    fontFamily: "Familjen Grotesk, Segoe UI, sans-serif"
    fontSize: "clamp(2.1rem, 4.4vw, 3.9rem)"
    fontWeight: 700
    lineHeight: 1.02
    letterSpacing: "-0.035em"
  title:
    fontFamily: "Familjen Grotesk, Segoe UI, sans-serif"
    fontSize: "1.375rem"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "-0.015em"
  body:
    fontFamily: "Familjen Grotesk, Segoe UI, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 400
    lineHeight: 1.55
  code:
    fontFamily: "JetBrains Mono, ui-monospace, monospace"
    fontSize: "0.9em"
spacing:
  gutter: "clamp(1.25rem, 4vw, 3.5rem)"
  section: "clamp(4.5rem, 9vw, 8.5rem)"
components:
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.cover-yellow}"
    padding: "0.85rem 1.5rem"
  command-block:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.cover-yellow}"
    padding: "1.25rem 1.5rem"
---

# Design System: lattice-anchor

## Overview

**Creative North Star: "The Lattice Diagram"**

The page is one order diagram from a boldly covered mathematics textbook. Discs are sets of permissions. Lines lead from more to less. The diagram explains the product, so it is large, exact and usable, and nothing decorative competes with it.

**Key Characteristics:**
- Full-width bands of yellow, white and ink
- Large, plain grotesque type
- Discs in thirds, joined by ruled lines
- Flat: no shadows, gradients or rounded boxes

## Colors

Three grounds, and three colours that mean something.

### Primary
- **Cover Yellow** (#ffcf1f): the main ground, and text on ink.

### Neutral
- **Ink** (#2a1038): all text, lines, buttons and command blocks. Also the ground for the code section and footer.
- **Paper** (#ffffff): the alternate ground, and the ground for policy samples.

### Tertiary
- **Permission: src** (#f0502d), **docs** (#ffffff), **orders** (#1f8f7a): the thirds of a disc.

**The Meaning Rule.** Vermilion and green appear only inside discs. They never decorate and never signal success or failure.

## Typography

**Display and body:** Familjen Grotesk, self-hosted. **Code:** JetBrains Mono, self-hosted.

### Hierarchy
- **Display** (700, 0.98): the page headline only.
- **Headline** (700, 1.02): one for each section.
- **Title** (700, 1.375rem): items inside a section.
- **Body** (400, 1.125rem, up to 66ch). Introductions use 1.3rem.
- **Code**: commands, file paths, policy text and names from a policy. Never used for style.

## Layout

A 90rem container with a fluid gutter. Sections are full-width bands separated by fluid space. Content sits in two columns, and in one below 48rem. The diagram is positioned by percentage, so its lines always meet its discs. Between 48rem and 64rem it sits below the introduction.

## Elevation & Depth

None. Bands of colour separate things. There are no shadows.

## Shapes

Circles are permission sets. Everything else is a square-cornered rectangle. Lines are 2.5px and straight.

## Components

- **Disc:** three fixed thirds, starting at the top: src, docs, orders. A missing permission is an empty third. Thirds grow and shrink from the centre over 0.5s.
- **Diagram node:** a button holding a disc and its label. Chosen: an outer ring. Out of reach: no colour, thin outline, label struck through.
- **Primary button:** ink block with yellow text. Hover lightens the ink to #4a2460.
- **Text link:** 2px underline, 4px on hover.
- **Command block:** ink block with a Copy button that confirms in place.
- **Focus:** 3px outline in the text colour, 4px away.

**The Downward Rule.** A line always leads from a larger set to a smaller one.

## Do's and Don'ts

### Do:
- **Do** keep each permission in the same third of every disc, so colour is never the only cue.
- **Do** make every diagram match what the software does.
- **Do** state limits at the same size and weight as claims.

### Don't:
- **Don't** use vermilion or green outside a disc.
- **Don't** add shadows, gradients, rounded cards or decorative icons.
- **Don't** put a small label above a heading.
